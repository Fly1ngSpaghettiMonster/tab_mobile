import * as Crypto from 'expo-crypto';

import { getJourney, getShareSession, getShareStatus, listUnclosedShareSessions, markShareClosed, markUnsentSamples, saveShareSession, setShareStatus, updateShareProgress, type Journey, type ShareSession } from '../db/database';
import type { GpsSample } from '../geo/stats';
import { TAB_API_KEY, TAB_API_URL } from './config';

export type CloseReason = 'ended' | 'revoked';

const REQUEST_TIMEOUT_MS = 10_000;

/** The server answered, but refused. Anything else thrown here is a connection problem. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`${what} (HTTP ${status}).`);
  }
}

async function request(what: string, path: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${TAB_API_URL}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init.headers },
      signal: controller.signal,
    });
    if (!res.ok) throw new HttpError(res.status, what);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

// Requests that change a session's state run one after another, so e.g. closing a share and sharing
// the trip again right after always reach the server in that order.
const queues = new Map<string, Promise<unknown>>();

export function inOrder<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
  const result = (queues.get(sessionId) ?? Promise.resolve()).then(action);
  const settled = result.catch(() => undefined).finally(() => {
    if (queues.get(sessionId) === settled) queues.delete(sessionId);
  });
  queues.set(sessionId, settled);
  return result;
}

const newToken = () =>
  btoa(String.fromCharCode(...Crypto.getRandomBytes(32)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** The journey's session, made up on the phone the first time it is needed. Not on the server yet. */
export async function ensureShareSession(journeyId: number): Promise<ShareSession> {
  const known = await getShareSession(journeyId);
  if (known) return known;
  const session: ShareSession = {
    sessionId: Crypto.randomUUID(),
    journeyId,
    ownerToken: newToken(),
    viewerUrl: `#${newToken()}`, // the server adds the address in front of it
    lastAckedSequence: -1,
    status: 'closed',
    createdAtUtc: new Date().toISOString(),
  };
  await saveShareSession(session);
  return session;
}

/**
 * Creates the session on the server unless it exists, and with `open` makes it live again. Updates
 * `session` (and the database) with the link and with how far the server got. The local status is
 * up to the caller, who sets it before asking: a share stopped meanwhile must stay stopped.
 */
export async function putSession(session: ShareSession, open: boolean): Promise<void> {
  if (!TAB_API_KEY) throw new Error('EXPO_PUBLIC_TAB_API_KEY is not set, so sharing is unavailable.');
  const journey = await getJourney(session.journeyId);
  const res = await request(open ? 'Could not start sharing' : 'Could not prepare the upload', `/api/sessions/${session.sessionId}`, {
    method: 'PUT',
    headers: { 'X-Api-Key': TAB_API_KEY },
    body: JSON.stringify({
      ownerToken: session.ownerToken,
      viewerToken: session.viewerUrl.slice(session.viewerUrl.indexOf('#') + 1),
      clientTripId: String(session.journeyId),
      startedAtUtc: journey?.startedAtUtc,
      locationSource: journey?.locationSource,
      open,
    }),
  });
  const { viewerUrl, lastSequence } = (await res.json()) as { viewerUrl: string; lastSequence: number };
  session.viewerUrl = viewerUrl;
  session.lastAckedSequence = lastSequence;
  await updateShareProgress(session.sessionId, viewerUrl, lastSequence);
}

export type UploadResult = { received: number; inserted: number; rejected: number; lastSequence: number };

/** Uploads samples outside the live connection; also works for closed sessions. */
export async function postSamples(session: ShareSession, samples: GpsSample[]): Promise<UploadResult> {
  const res = await request('Upload failed', `/api/sessions/${session.sessionId}/samples`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.ownerToken}` },
    body: JSON.stringify(samples.map(toDto)),
  });
  return res.json();
}

/** Tells the server (and so the viewers) that the trip is paused. Best effort. */
export function pauseSession(session: ShareSession): Promise<void> {
  return request('Pause failed', `/api/sessions/${session.sessionId}/pause`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.ownerToken}` },
  }).then(
    () => undefined,
    (e) => console.warn('Telling the server about the pause failed', e),
  );
}

/** Closes a session on the backend: the share link stops working and viewers are disconnected. */
export async function closeSession(session: ShareSession, reason: CloseReason): Promise<void> {
  try {
    await request('Close failed', `/api/sessions/${session.sessionId}/close`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.ownerToken}` },
      body: JSON.stringify({ reason }),
    });
  } catch (e) {
    // 401: the server no longer knows this session (e.g. deleted after retention), so it is closed anyway.
    if (!(e instanceof HttpError && e.status === 401)) throw e;
  }
}

/** Closes a session on the server and records the outcome locally; failures are retried on next start. */
export async function closeAndRecord(session: ShareSession, reason: CloseReason): Promise<void> {
  await setShareStatus(session.sessionId, 'closing');
  // A trip that ended is uploaded completely, even after the link is closed. After "Stop sharing"
  // nothing more is sent.
  if (reason === 'ended') await markUnsentSamples(session.sessionId);
  await inOrder(session.sessionId, async () => {
    // Shared again in the meantime?
    if ((await getShareStatus(session.sessionId)) === 'open') return;
    try {
      await closeSession(session, reason);
      await markShareClosed(session.sessionId);
    } catch (e) {
      console.warn('Closing share session failed; will retry on next start', e);
    }
  });
}

/** A trip that can go on later, so its link must keep working. */
const isResumable = (j: Journey) => j.endedAtUtc == null || j.endReason === 'paused' || j.endReason === 'interrupted';

/**
 * Closes sessions that are no longer needed: left open by a failed request, or belonging to a paused
 * or interrupted trip that was not resumed. `keepJourneyId` is the trip that can still be resumed.
 */
export async function closeLeftoverShareSessions(keepJourneyId: number | null): Promise<void> {
  for (const s of await listUnclosedShareSessions()) {
    const journey = s.journeyId === keepJourneyId ? await getJourney(s.journeyId) : null;
    if (s.status === 'open' && journey && isResumable(journey)) {
      if (journey.endReason === 'interrupted') await inOrder(s.sessionId, () => pauseIfOpen(s));
      continue;
    }
    await closeAndRecord(s, s.status === 'open' ? 'ended' : 'revoked');
  }
}

/** Not if the trip was resumed while waiting. */
async function pauseIfOpen(session: ShareSession): Promise<void> {
  const journey = await getJourney(session.journeyId);
  if (journey?.endedAtUtc != null) await pauseSession(session);
}

/** The wire format expected by the backend (SampleDto); raw values, no journey id. */
export function toDto(s: GpsSample) {
  return {
    sequence: s.sequence,
    segment: s.segment,
    timestampUtc: s.timestampUtc,
    latitude: s.latitude,
    longitude: s.longitude,
    speedMps: s.speedMps,
    accuracyMeters: s.accuracyMeters,
    altitudeMeters: s.altitudeMeters,
    heading: s.heading,
    provider: s.provider,
    satellitesUsed: s.satellitesUsed,
    satellitesInView: s.satellitesInView,
    speedAccuracyMps: s.speedAccuracyMps,
    bearingAccuracyDeg: s.bearingAccuracyDeg,
  };
}
