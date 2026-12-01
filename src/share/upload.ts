import { getJourney, getSamples, listPendingUploads, setShareAckedSequence, setUploadPending, type ShareSession } from '../db/database';
import type { GpsSample } from '../geo/stats';
import { ensureShareSession, HttpError, inOrder, postSamples, putSession } from './api';

// The server accepts at most this many samples per request (TabOptions.MaxBatchSize).
const BATCH_SIZE = 500;
// The server's TAB_RETENTION_DAYS: it drops samples older than this.
const RETENTION_DAYS = 60;

export type UploadSummary = { total: number; inserted: number; rejected: number };

async function uploadSamples(
  session: ShareSession,
  samples: GpsSample[],
  onProgress?: (sent: number, total: number) => void,
): Promise<UploadSummary> {
  const summary: UploadSummary = { total: samples.length, inserted: 0, rejected: 0 };
  for (let i = 0; i < samples.length; i += BATCH_SIZE) {
    const batch = samples.slice(i, i + BATCH_SIZE);
    const result = await postSamples(session, batch);
    summary.inserted += result.inserted;
    summary.rejected += result.rejected;
    onProgress?.(i + batch.length, samples.length);
  }
  if (samples.length > 0) await setShareAckedSequence(session.sessionId, samples[samples.length - 1].sequence);
  await setUploadPending(session.sessionId, false);
  return summary;
}

/**
 * Uploads a finished trip completely; samples the server already has are skipped there. A trip that
 * was never shared becomes visible in the admin dashboard only: its link is not opened.
 */
export async function uploadTrip(journeyId: number, onProgress: (sent: number, total: number) => void): Promise<UploadSummary> {
  const [journey, samples] = await Promise.all([getJourney(journeyId), getSamples(journeyId)]);
  if (!journey || samples.length === 0) throw new Error('This trip has no samples.');
  if (!journey.endedAtUtc) throw new Error('This trip is still being recorded.');
  if (Date.parse(samples[samples.length - 1].timestampUtc) < Date.now() - RETENTION_DAYS * 86_400_000) {
    throw new Error(`This trip is older than ${RETENTION_DAYS} days. The server does not keep trips that old.`);
  }
  const session = await ensureShareSession(journeyId);
  return inOrder(session.sessionId, async () => {
    await putSession(session, false);
    return uploadSamples(session, samples, onProgress);
  });
}

let running: Promise<void> = Promise.resolve();

/**
 * Uploads what was still unsent when shared trips ended. Runs after a trip ends, at startup and when
 * the app comes back to the front; what fails is tried again the next time.
 */
export function uploadPendingSamples(): Promise<void> {
  // One run after another: a trip that ends during a run is found by the next one.
  running = running.then(run, run);
  return running;
}

async function run(): Promise<void> {
  for (const session of await listPendingUploads()) {
    try {
      await inOrder(session.sessionId, async () => {
        // Resumed meanwhile: the live connection sends the rest.
        if (!(await getJourney(session.journeyId))?.endedAtUtc) return;
        await putSession(session, false);
        const missing = (await getSamples(session.journeyId)).filter((s) => s.sequence > session.lastAckedSequence);
        await uploadSamples(session, missing);
      });
    } catch (e) {
      console.warn('Uploading the rest of a trip failed; will retry', e);
      // Refused, so trying again would not help; "Upload to server" shows the error.
      if (e instanceof HttpError && (e.status === 400 || e.status === 409)) await setUploadPending(session.sessionId, false);
    }
  }
}
