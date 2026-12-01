import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';

import TabGps, { type GpsFix } from '../../modules/tab-gps';
import { createJourney, deleteJourney, finishJourney, getLastJourney, getShareSession, insertSample, reopenJourney, setEndReason, setShareStatus, type Journey, type ShareSession } from '../db/database';
import { computeStats, isAccurate, recordedSeconds, TrackFilter, type GpsSample, type JourneyStats } from '../geo/stats';
import { closeAndRecord, closeLeftoverShareSessions, ensureShareSession, inOrder, pauseSession, putSession, type CloseReason } from '../share/api';
import { ShareClient, type ShareState } from '../share/ShareClient';
import { uploadPendingSamples } from '../share/upload';
import { processJourneyGaps } from './gapProcessing';

const MAX_LOG_ENTRIES = 500;
const GPS_INTERVAL_MS = 1000;
// Stored with every journey so recordings made with different settings can be told apart.
export const LOCATION_SOURCE = `fused high-accuracy ${GPS_INTERVAL_MS}ms`;
// With at least this many satellites in the fix we call it a GNSS fix; otherwise it is Wi-Fi/cell.
const MIN_SATELLITES_FOR_GNSS = 4;

/** Where a fused fix most likely came from, judged by the satellites used at that moment. */
export function fixSource(satellitesUsed: number | null): 'gnss' | 'net' {
  return (satellitesUsed ?? 0) >= MIN_SATELLITES_FOR_GNSS ? 'gnss' : 'net';
}
// Only update the map bearing when moving fast enough for the GPS course to be meaningful.
const MIN_SPEED_FOR_BEARING_MPS = 1;
// How long stopping or pausing a shared trip waits for the last samples to upload.
const SHARE_DRAIN_MS = 3_000;

export type LogEntry = {
  key: number;
  timestampUtc: string;
  latitude: number;
  longitude: number;
  speedMps: number | null;
  accuracyMeters: number | null;
  provider: string;
  source: 'gnss' | 'net';
  satellitesUsed: number;
  satellitesInView: number;
  accepted: boolean;
  // Sequence number in the current journey, or null when not recording.
  sequence: number | null;
};

/** 'paused' is a pause since the app was opened; a trip paused before that is the last trip, see lastTrip. */
export type RecordingPhase = 'idle' | 'recording' | 'paused';

type PermissionState = 'unknown' | 'granted' | 'denied';

/** Where to show the user on the map: filtered, and held still while standing still. */
export type DisplayPosition = { latitude: number; longitude: number; accuracyMeters: number | null };

type RecordingContextValue = {
  permission: PermissionState;
  requestPermission: () => Promise<void>;
  gpsEnabled: boolean;
  lastFix: GpsFix | null;
  /** Position for the map arrow and camera (see DisplayPosition). */
  position: DisplayPosition | null;
  /** Direction of travel in degrees, kept while standing still. */
  bearing: number;
  satellites: { used: number; inView: number };
  phase: RecordingPhase;
  isRecording: boolean;
  /** The trip being recorded or paused. */
  journeyId: number | null;
  /** Recorded before the current part started (pauses left out), in seconds. */
  elapsedBefore: number;
  /** When the current part started; null while paused. */
  partStartedAtMs: number | null;
  /** The newest finished trip, which can be resumed while not recording. */
  lastTrip: Journey | null;
  refreshLastTrip: () => Promise<void>;
  samples: GpsSample[];
  liveStats: JourneyStats;
  log: LogEntry[];
  clearLog: () => void;
  start: () => Promise<void>;
  /** Stops recording for a while. The pause counts neither as time nor as distance. */
  pause: () => Promise<void>;
  /** Goes on with the paused trip, or with the last one: same trip, same share link. */
  resume: () => Promise<void>;
  /** Stops recording; resolves to the saved journey id, or null if nothing was recorded. */
  stop: () => Promise<number | null>;
  /** Live sharing of the current recording, or null when not shared. */
  share: ShareState | null;
  /** Opens the share link of the current recording and starts uploading its samples. */
  startSharing: () => Promise<void>;
  /** Stops sharing; the link stops working. Recording continues. */
  stopSharing: () => Promise<void>;
};

const RecordingContext = createContext<RecordingContextValue | null>(null);

export function RecordingProvider({ children }: { children: ReactNode }) {
  const [permission, setPermission] = useState<PermissionState>('unknown');
  const [gpsEnabled, setGpsEnabled] = useState(() => TabGps.isLocationEnabled());
  const [lastFix, setLastFix] = useState<GpsFix | null>(null);
  const [position, setPosition] = useState<DisplayPosition | null>(null);
  const [bearing, setBearing] = useState(0);
  const [satellites, setSatellites] = useState({ used: 0, inView: 0 });
  const [journeyId, setJourneyId] = useState<number | null>(null);
  const [phase, setPhase] = useState<RecordingPhase>('idle');
  const [elapsedBefore, setElapsedBefore] = useState(0);
  const [partStartedAtMs, setPartStartedAtMs] = useState<number | null>(null);
  const [lastTrip, setLastTrip] = useState<Journey | null>(null);
  const [samples, setSamples] = useState<GpsSample[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [share, setShare] = useState<ShareState | null>(null);

  // Refs so the native event handlers always see the current recording state.
  // journeyIdRef is the trip samples are stored for, so it is null while paused.
  const journeyIdRef = useRef<number | null>(null);
  const pausedIdRef = useRef<number | null>(null);
  const sequenceRef = useRef(0);
  const segmentRef = useRef(0);
  const samplesRef = useRef<GpsSample[]>([]);
  const logKeyRef = useRef(0);
  // While paused there is a session but no client.
  const shareRef = useRef<{ client: ShareClient | null; session: ShareSession } | null>(null);
  // Filters every fix (recording or not) for the map arrow, with the same filter as the route.
  const displayFilterRef = useRef(new TrackFilter());

  const requestPermission = useCallback(async () => {
    const res = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
    setPermission(res === PermissionsAndroid.RESULTS.GRANTED ? 'granted' : 'denied');
  }, []);

  useEffect(() => {
    requestPermission();
  }, [requestPermission]);

  const handleFix = useCallback((fix: GpsFix) => {
    setLastFix(fix);
    // A fix means location is on, whatever was read before.
    setGpsEnabled(true);
    if (fix.bearing != null && (fix.speed ?? 0) >= MIN_SPEED_FOR_BEARING_MPS) setBearing(fix.bearing);

    const jid = journeyIdRef.current;
    const sample: GpsSample = {
      journeyId: jid ?? 0,
      sequence: jid != null ? sequenceRef.current++ : 0,
      segment: segmentRef.current,
      timestampUtc: new Date(fix.timestamp).toISOString(),
      latitude: fix.latitude,
      longitude: fix.longitude,
      speedMps: fix.speed,
      accuracyMeters: fix.accuracy,
      altitudeMeters: fix.altitude,
      heading: fix.bearing,
      provider: fix.provider,
      satellitesUsed: fix.satellitesUsed,
      satellitesInView: fix.satellitesInView,
      speedAccuracyMps: fix.speedAccuracy,
      bearingAccuracyDeg: fix.bearingAccuracy,
    };

    // Accurate fixes go through the filter, so the arrow holds still while standing still;
    // coarse (Wi-Fi/cell) fixes are shown as they are, with their large accuracy circle.
    const filtered = displayFilterRef.current.push(sample);
    if (filtered) {
      // While standing still, keep the same object: no re-render and no camera move at all.
      setPosition((prev) =>
        filtered.stationary && prev
          ? prev
          : { latitude: filtered.latitude, longitude: filtered.longitude, accuracyMeters: sample.accuracyMeters },
      );
    } else {
      setPosition({ latitude: sample.latitude, longitude: sample.longitude, accuracyMeters: sample.accuracyMeters });
    }

    const entry: LogEntry = {
      key: logKeyRef.current++,
      timestampUtc: sample.timestampUtc,
      latitude: sample.latitude,
      longitude: sample.longitude,
      speedMps: sample.speedMps,
      accuracyMeters: sample.accuracyMeters,
      provider: fix.provider,
      source: fixSource(fix.satellitesUsed),
      satellitesUsed: fix.satellitesUsed,
      satellitesInView: fix.satellitesInView,
      accepted: isAccurate(sample),
      sequence: jid != null ? sample.sequence : null,
    };
    setLog((prev) => [entry, ...prev].slice(0, MAX_LOG_ENTRIES));

    if (jid != null) {
      // Every raw sample is persisted immediately; filtering happens when stats are computed.
      samplesRef.current = [...samplesRef.current, sample];
      setSamples(samplesRef.current);
      insertSample(sample).catch((e) => console.warn('Failed to save sample', e));
      shareRef.current?.client?.notify();
    }
  }, []);

  useEffect(() => {
    const subs = [
      TabGps.addListener('onLocation', handleFix),
      TabGps.addListener('onGnssStatus', (s) =>
        // Skip re-rendering when nothing changed; this fires about once a second.
        setSatellites((prev) =>
          prev.used === s.satellitesUsed && prev.inView === s.satellitesInView
            ? prev
            : { used: s.satellitesUsed, inView: s.satellitesInView },
        ),
      ),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [handleFix]);

  // GPS runs while the app is visible, so the map shows the position even when not
  // recording. In the background it only keeps running during a recording, when the
  // foreground service keeps the process alive.
  useEffect(() => {
    if (permission !== 'granted') return;
    TabGps.ensureLocationSettings(GPS_INTERVAL_MS).catch((e) => console.warn('Location settings check failed', e));
    TabGps.startUpdates(GPS_INTERVAL_MS).catch((e) => console.warn('Failed to start GPS', e));
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setGpsEnabled(TabGps.isLocationEnabled());
        shareRef.current?.client?.notify();
        uploadPendingSamples().catch((e) => console.warn('Uploading leftover samples failed', e));
        TabGps.startUpdates(GPS_INTERVAL_MS).catch((e) => console.warn('Failed to start GPS', e));
      } else if (state === 'background' && journeyIdRef.current == null) {
        TabGps.stopUpdates();
      }
    });
    return () => {
      sub.remove();
      TabGps.stopUpdates();
    };
  }, [permission]);

  const refreshLastTrip = useCallback(
    () => getLastJourney().then(setLastTrip, (e) => console.warn('Failed to load the last trip', e)),
    [],
  );

  /** Starts storing samples for a trip, as its first or a further part. */
  const record = useCallback(async (id: number, recorded: GpsSample[]) => {
    const last = recorded[recorded.length - 1];
    sequenceRef.current = last ? last.sequence + 1 : 0;
    segmentRef.current = last ? last.segment + 1 : 0;
    samplesRef.current = recorded;
    pausedIdRef.current = null;
    journeyIdRef.current = id;
    setJourneyId(id);
    setPhase('recording');
    setElapsedBefore(recordedSeconds(recorded));
    setPartStartedAtMs(Date.now());
    setSamples(recorded);
    await TabGps.startForegroundService('TAB is recording your trip', 'Tap to open the app.');
  }, []);

  const requestNotifications = async () => {
    // Android 13+ hides the recording notification unless this is granted; recording still works without it.
    if (Platform.OS === 'android' && Platform.Version >= 33) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    }
  };

  const start = useCallback(async () => {
    if (journeyIdRef.current != null || pausedIdRef.current != null) return;
    await requestNotifications();
    const id = await createJourney(new Date().toISOString(), LOCATION_SOURCE);
    await record(id, []);
    // An older paused or interrupted trip will not be resumed any more.
    closeLeftoverShareSessions(id)
      .then(uploadPendingSamples)
      .catch((e) => console.warn('Closing leftover shares failed', e));
  }, [record]);

  /** Streams the current recording to its session, which must be marked open locally. */
  const connectShare = useCallback((session: ShareSession, opened: boolean) => {
    const client = new ShareClient({
      session,
      opened,
      // Everything recorded so far is uploaded too, so viewers see the whole trip.
      getSamples: () => samplesRef.current,
      onState: (state) => {
        if (shareRef.current?.client === client) setShare(state);
      },
      onClosedByServer: () => {
        if (shareRef.current?.client !== client) return;
        shareRef.current = null;
        setShare(null);
        setShareStatus(session.sessionId, 'closed').catch(() => undefined);
      },
    });
    shareRef.current = { client, session };
    client.start();
  }, []);

  /** Resolves when nothing more is sent live; `closed` when the server has been told (or not reached). */
  const endShare = useCallback(async (reason: CloseReason): Promise<{ closed: Promise<void> }> => {
    const current = shareRef.current;
    if (!current) return { closed: Promise.resolve() };
    shareRef.current = null;
    setShare(null);
    // When the trip ends, give the last samples a moment to reach the viewers.
    if (reason === 'ended') await current.client?.drain(SHARE_DRAIN_MS);
    current.client?.stop();
    // The server request runs in the background, so stopping never waits on the network.
    const closed = closeAndRecord(current.session, reason).catch((e) => console.warn('Ending the share failed', e));
    return { closed };
  }, []);

  const startSharing = useCallback(async () => {
    const id = journeyIdRef.current;
    if (id == null || shareRef.current) return;
    const session = await ensureShareSession(id);
    await setShareStatus(session.sessionId, 'open');
    try {
      await inOrder(session.sessionId, () => putSession(session, true));
    } catch (e) {
      await setShareStatus(session.sessionId, 'closing');
      throw e;
    }
    // Paused or stopped while the request was in flight; or already connected by a resume.
    if (journeyIdRef.current !== id) await closeAndRecord(session, 'ended');
    else if (!shareRef.current) connectShare(session, true);
  }, [connectShare]);

  const stopSharing = useCallback(async () => {
    await endShare('revoked');
  }, [endShare]);

  const pause = useCallback(async () => {
    const id = journeyIdRef.current;
    if (id == null) return;
    journeyIdRef.current = null;
    pausedIdRef.current = id;
    setPhase('paused');
    const recorded = samplesRef.current;
    setElapsedBefore(recordedSeconds(recorded));
    setPartStartedAtMs(null);

    const current = shareRef.current;
    if (current) {
      const { client, session } = current;
      shareRef.current = { client: null, session };
      setShare({ status: 'paused', viewerUrl: session.viewerUrl, pending: 0 });
      // In the background; resuming waits for it, as it opens the session in the same queue.
      inOrder(session.sessionId, async () => {
        await client?.drain(SHARE_DRAIN_MS);
        client?.stop();
        await pauseSession(session);
      }).catch((e) => console.warn('Pausing the share failed', e));
    }

    // Saved as a finished trip, so nothing is lost if the app is closed or the battery dies.
    const endedAt = recorded.length > 0 ? recorded[recorded.length - 1].timestampUtc : new Date().toISOString();
    await finishJourney(id, endedAt, computeStats(recorded), 'paused');
    await TabGps.stopForegroundService();
  }, []);

  const resume = useCallback(async () => {
    if (journeyIdRef.current != null) return;
    const id = pausedIdRef.current ?? (await getLastJourney())?.id;
    if (id == null) return;
    await requestNotifications();
    await record(id, await reopenJourney(id));
    const session = await getShareSession(id);
    // Shared when it was paused or cut off: go on under the same link, also if it expired meanwhile.
    if (session?.status === 'open' && journeyIdRef.current === id) connectShare(session, false);
  }, [record, connectShare]);

  const stop = useCallback(async () => {
    const id = journeyIdRef.current ?? pausedIdRef.current;
    if (id == null) return null;
    const wasPaused = journeyIdRef.current == null;
    // While sharing ends, samples are still recorded.
    const { closed } = await endShare('ended');
    journeyIdRef.current = null;
    pausedIdRef.current = null;
    if (!wasPaused) await TabGps.stopForegroundService();

    const now = Date.now();
    let saved: number | null = id;
    const recorded = samplesRef.current;
    if (recorded.length === 0) {
      await deleteJourney(id);
      saved = null;
    } else {
      // A paused trip is already saved, and ended when it was paused.
      if (wasPaused) await setEndReason(id, 'stopped');
      else await finishJourney(id, new Date(now).toISOString(), computeStats(recorded, now), 'stopped');
      // Fill GPS gaps along roads in the background; the trip screen picks up the result.
      processJourneyGaps(id).catch((e) => console.warn('Gap processing failed', e));
      closed.then(uploadPendingSamples).catch((e) => console.warn('Uploading leftover samples failed', e));
    }

    setJourneyId(null);
    setPhase('idle');
    setPartStartedAtMs(null);
    setElapsedBefore(0);
    samplesRef.current = [];
    setSamples([]);
    await refreshLastTrip();
    return saved;
  }, [endShare, refreshLastTrip]);

  // While paused, up to the last sample.
  const liveStats = useMemo(() => computeStats(samples, phase === 'recording' ? Date.now() : undefined), [samples, phase]);

  const value = useMemo<RecordingContextValue>(
    () => ({
      permission,
      requestPermission,
      gpsEnabled,
      lastFix,
      position,
      bearing,
      satellites,
      phase,
      isRecording: phase === 'recording',
      journeyId,
      elapsedBefore,
      partStartedAtMs,
      lastTrip,
      refreshLastTrip,
      samples,
      liveStats,
      log,
      clearLog: () => setLog([]),
      start,
      pause,
      resume,
      stop,
      share,
      startSharing,
      stopSharing,
    }),
    [
      permission,
      requestPermission,
      gpsEnabled,
      lastFix,
      position,
      bearing,
      satellites,
      phase,
      journeyId,
      elapsedBefore,
      partStartedAtMs,
      lastTrip,
      refreshLastTrip,
      samples,
      liveStats,
      log,
      start,
      pause,
      resume,
      stop,
      share,
      startSharing,
      stopSharing,
    ],
  );

  return <RecordingContext.Provider value={value}>{children}</RecordingContext.Provider>;
}

export function useRecording(): RecordingContextValue {
  const ctx = useContext(RecordingContext);
  if (!ctx) throw new Error('useRecording must be used inside RecordingProvider');
  return ctx;
}
