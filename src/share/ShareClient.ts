import { HttpTransportType, HubConnectionBuilder, LogLevel, type HubConnection } from '@microsoft/signalr';

import { setShareAckedSequence, type ShareSession } from '../db/database';
import type { GpsSample } from '../geo/stats';
import { HttpError, inOrder, putSession, toDto } from './api';
import { TAB_API_URL } from './config';

export type ShareStatus = 'connecting' | 'live' | 'reconnecting' | 'paused' | 'closed';

export type ShareState = {
  status: ShareStatus;
  viewerUrl: string;
  /** Recorded samples the server has not confirmed yet. */
  pending: number;
};

type Options = {
  session: ShareSession;
  /** Whether the server already knows the session is open (it was just opened). */
  opened: boolean;
  /** All samples of the current journey, in sequence order (the in-memory recording buffer). */
  getSamples: () => GpsSample[];
  onState: (state: ShareState) => void;
  /** The server refused the session for good. */
  onClosedByServer: () => void;
};

const BATCH_SIZE = 200;
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
// A step (connecting, resuming, one batch) unanswered for this long means the connection is dead.
const STEP_TIMEOUT_MS = 20_000;
const TICK_MS = 2_000;

/**
 * Streams the raw samples of one journey to the backend over SignalR.
 * The server acknowledges the highest stored sequence; anything after it is (re)sent. After a
 * reconnect, Resume asks the server how far it got, so a network drop simply catches up later.
 * The server ignores duplicates, so re-sending is always safe.
 *
 * Reconnecting does not rely on timers, so SignalR's own automatic reconnect is not used: React
 * Native stops all JavaScript timers while the screen is locked or the app is in the background.
 * Instead every GPS fix (notify) checks the connection, comparing times. A timer does the same in
 * the foreground, where fixes may be missing.
 */
export class ShareClient {
  private conn: HubConnection | null = null;
  private acked: number;
  private opened: boolean;
  /** Connected and resumed: samples can be sent. */
  private ready = false;
  private flushing = false;
  private stopped = false;
  private status: ShareStatus = 'connecting';
  private failures = 0;
  private nextAttemptAt = 0;
  /** When the step in progress began, or null when nothing is waiting for the server. */
  private stepSince: number | null = null;
  /** Changes with every connection, so answers from an abandoned one are ignored. */
  private attempt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: Options) {
    this.acked = opts.session.lastAckedSequence;
    this.opened = opts.opened;
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.setStatus('connecting');
    this.tick();
  }

  /** Call whenever a new sample has been recorded, and when the app comes back to the front. */
  notify(): void {
    if (this.stopped) return;
    this.emit();
    this.tick();
  }

  /** Waits briefly for the backlog to upload (used when a trip ends), then gives up. */
  async drain(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && this.ready && this.pendingCount() > 0) {
      this.tick();
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.abandon();
    this.setStatus('closed');
  }

  private tick(): void {
    if (this.stopped) return;
    const now = Date.now();
    if (this.stepSince != null && now - this.stepSince > STEP_TIMEOUT_MS) {
      this.lost('no answer from the server');
      return;
    }
    if (!this.conn) {
      if (now >= this.nextAttemptAt) void this.connect();
    } else if (this.ready) {
      void this.flush();
    }
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;
    const isCurrent = () => attempt === this.attempt && !this.stopped;
    const conn = new HubConnectionBuilder()
      .withUrl(`${TAB_API_URL}/hubs/trip`, { transport: HttpTransportType.WebSockets, skipNegotiation: true })
      .configureLogging(LogLevel.Warning)
      .build();
    conn.onclose(() => isCurrent() && this.lost('connection closed'));
    this.conn = conn;
    this.stepSince = Date.now();
    const { session } = this.opts;
    try {
      if (!this.opened) {
        await inOrder(session.sessionId, async () => {
          if (isCurrent()) await putSession(session, true);
        });
        if (!isCurrent()) return;
        this.opened = true;
        this.stepSince = Date.now();
      }
      await conn.start();
      if (!isCurrent()) {
        conn.stop().catch(() => undefined);
        return;
      }
      this.stepSince = Date.now();
      // The server is the source of truth for what it has stored.
      const acked = await conn.invoke<number>('Resume', session.sessionId, session.ownerToken);
      if (!isCurrent()) return;
      this.acked = acked;
      this.stepSince = null;
      this.failures = 0;
      this.ready = true;
      this.setStatus('live');
      await this.flush();
    } catch (e) {
      if (isCurrent()) this.handleError(e);
    }
  }

  private async flush(): Promise<void> {
    if (this.flushing || !this.ready || !this.conn) return;
    const attempt = this.attempt;
    const conn = this.conn;
    const { sessionId, ownerToken } = this.opts.session;
    this.flushing = true;
    try {
      for (;;) {
        const pending = this.opts.getSamples().filter((s) => s.sequence > this.acked);
        if (pending.length === 0) break;
        this.stepSince = Date.now();
        const acked = await conn.invoke<number>('PublishSamples', sessionId, ownerToken, pending.slice(0, BATCH_SIZE).map(toDto));
        if (attempt !== this.attempt) return;
        this.stepSince = null;
        this.acked = acked;
        setShareAckedSequence(sessionId, acked).catch(() => undefined);
        this.emit();
      }
    } catch (e) {
      if (attempt === this.attempt) this.handleError(e);
    } finally {
      if (attempt === this.attempt) this.flushing = false;
    }
  }

  private handleError(e: unknown): void {
    if (this.stopped) return;
    const message = String((e as Error)?.message ?? e);
    if (e instanceof HttpError && (e.status === 400 || e.status === 401 || e.status === 409)) {
      this.stop();
      this.opts.onClosedByServer();
      return;
    }
    // HubException messages from TripHub. Only this phone closes its session on purpose, so it
    // expired (no uploads for hours) or was deleted: open it again, under the same link.
    if (message.includes('session-closed') || message.includes('unauthorized')) this.opened = false;
    this.lost(message);
  }

  /** Gives up the current connection; the next tick after a pause makes a new one. */
  private lost(reason: string): void {
    console.warn('Share connection lost:', reason);
    this.abandon();
    this.failures++;
    this.nextAttemptAt = Date.now() + Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** Math.min(this.failures - 1, 5));
    this.setStatus('reconnecting');
  }

  private abandon(): void {
    this.attempt++;
    this.ready = false;
    this.flushing = false;
    this.stepSince = null;
    const conn = this.conn;
    this.conn = null;
    conn?.stop().catch(() => undefined);
  }

  private pendingCount(): number {
    const samples = this.opts.getSamples();
    const last = samples.length > 0 ? samples[samples.length - 1].sequence : -1;
    return Math.max(0, last - this.acked);
  }

  private setStatus(status: ShareStatus): void {
    this.status = status;
    this.emit();
  }

  private emit(): void {
    this.opts.onState({ status: this.status, viewerUrl: this.opts.session.viewerUrl, pending: this.pendingCount() });
  }
}
