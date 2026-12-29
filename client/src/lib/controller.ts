import { parseServerMessage, type Conflict } from '@ofs/core';
import type { ChangeChannel } from './channel.ts';
import type { LocalStore } from './local-store.ts';
import { SyncHttpError, type SyncEngine } from './sync-engine.ts';

/** `locked`: the space is private and the server refused this device's key (or it has none). */
export type SyncState = 'offline' | 'idle' | 'syncing' | 'error' | 'locked';

export interface SyncStatus {
  readonly state: SyncState;
  /** Browser reports a network connection. */
  readonly networkOnline: boolean;
  /** The user switched the app to work offline. */
  readonly forcedOffline: boolean;
  /** The WebSocket to the server is open (live updates). */
  readonly live: boolean;
  readonly pending: number;
  readonly lastSyncAt: number | null;
  readonly lastError: string | null;
  readonly nextRetryAt: number | null;
}

/** The subset of the WebSocket API the controller uses. */
export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  close(): void;
}

export interface ControllerOptions {
  readonly store: LocalStore;
  readonly engine: SyncEngine;
  readonly channel: ChangeChannel;
  /** Unique per tab, to ignore our own channel messages. */
  readonly source: string;
  /** e.g. `wss://host/ws?space=x`; omit to disable live updates. */
  readonly socketUrl?: string;
  readonly createSocket?: (url: string, protocols: string[]) => SocketLike;
  /** Subprotocols to offer: how the socket presents this device's key. */
  readonly socketProtocols?: () => string[];
  readonly isNetworkOnline?: () => boolean;
  /** Ask the service worker to sync when connectivity returns, even if the tab closes. */
  readonly registerBackgroundSync?: () => Promise<void>;
  readonly onConflicts?: (conflicts: readonly Conflict[]) => void;
  readonly forcedOffline?: boolean;
  readonly debounceMs?: number;
  readonly periodicMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly random?: () => number;
}

/**
 * Decides *when* to sync: after local writes (debounced), when the network
 * comes back, when the server pokes over the WebSocket, when the tab becomes
 * visible, periodically as a safety net, and with exponential backoff and
 * jitter after failures. The engine decides *how*.
 */
export class SyncController {
  private status: SyncStatus;
  private readonly listeners = new Set<(s: SyncStatus) => void>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private socketTimer: ReturnType<typeof setTimeout> | null = null;
  private socket: SocketLike | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private failures = 0;
  private socketFailures = 0;
  private started = false;
  private readonly cleanups: (() => void)[] = [];
  private readonly isNetworkOnline: () => boolean;
  private readonly random: () => number;

  constructor(private readonly opts: ControllerOptions) {
    this.isNetworkOnline = opts.isNetworkOnline ?? (() => globalThis.navigator?.onLine ?? true);
    this.random = opts.random ?? Math.random;
    const forcedOffline = opts.forcedOffline ?? false;
    const networkOnline = this.isNetworkOnline();
    this.status = {
      state: forcedOffline || !networkOnline ? 'offline' : 'idle',
      networkOnline,
      forcedOffline,
      live: false,
      pending: 0,
      lastSyncAt: null,
      lastError: null,
      nextRetryAt: null,
    };
  }

  get current(): SyncStatus {
    return this.status;
  }

  subscribe(listener: (s: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof window !== 'undefined') {
      const online = () => this.setNetworkOnline(true);
      const offline = () => this.setNetworkOnline(false);
      const visible = () => document.visibilityState === 'visible' && this.requestSync();
      window.addEventListener('online', online);
      window.addEventListener('offline', offline);
      document.addEventListener('visibilitychange', visible);
      this.cleanups.push(() => {
        window.removeEventListener('online', online);
        window.removeEventListener('offline', offline);
        document.removeEventListener('visibilitychange', visible);
      });
    }
    this.cleanups.push(
      this.opts.channel.subscribe((msg) => {
        if (msg.source !== this.opts.source) void this.refreshPending();
      }),
    );
    if (this.opts.periodicMs !== 0) {
      this.periodicTimer = setInterval(() => this.requestSync(), this.opts.periodicMs ?? 60_000);
    }
    void this.refreshPending();
    this.connectSocket();
    this.requestSync(0);
  }

  stop(): void {
    this.started = false;
    for (const c of this.cleanups.splice(0)) c();
    for (const t of [this.debounceTimer, this.retryTimer, this.socketTimer]) if (t) clearTimeout(t);
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.debounceTimer = this.retryTimer = this.socketTimer = this.periodicTimer = null;
    this.closeSocket();
  }

  /** Call after every local write. */
  async notifyLocalWrite(): Promise<void> {
    this.opts.channel.post({ type: 'changed', source: this.opts.source });
    await this.refreshPending();
    if (this.canSync()) this.requestSync();
    else await this.opts.registerBackgroundSync?.().catch(() => undefined);
  }

  setForcedOffline(forced: boolean): void {
    if (forced === this.status.forcedOffline) return;
    this.update({ forcedOffline: forced });
    if (forced) {
      this.closeSocket();
      this.clearRetry();
    } else {
      this.failures = 0;
      this.connectSocket();
      this.requestSync(0);
    }
  }

  /** This device's key changed: reconnect and sync with the new one. */
  keyChanged(): void {
    if (!this.started || !this.canSync()) return;
    this.failures = 0;
    this.socketFailures = 0;
    this.closeSocket();
    this.clearRetry();
    if (this.status.state === 'locked') this.update({ state: 'idle', lastError: null });
    this.connectSocket();
    this.requestSync(0);
  }

  /** Schedule a sync soon (coalesces bursts of triggers). */
  requestSync(delay = this.opts.debounceMs ?? 25): void {
    // While locked, only a new key (or the user pressing Sync now) is worth another try.
    if (!this.started || !this.canSync() || this.status.state === 'locked') return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, delay);
  }

  /** Sync now; if a sync is already running, run once more after it. */
  async syncNow(): Promise<void> {
    if (!this.canSync()) {
      this.update({ state: 'offline' });
      return;
    }
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.runLoop().finally(() => (this.running = null));
    return this.running;
  }

  private async runLoop(): Promise<void> {
    do {
      this.again = false;
      this.clearRetry();
      this.update({ state: 'syncing' });
      try {
        const summary = await this.opts.engine.sync();
        this.failures = 0;
        this.connectSocket(); // closed while locked; otherwise a no-op
        if (summary.changed || summary.pushed > 0 || summary.rejected > 0) {
          this.opts.channel.post({ type: 'changed', source: this.opts.source });
        }
        if (summary.conflicts.length > 0) this.opts.onConflicts?.(summary.conflicts);
        const pending = await this.opts.store.pendingCount();
        this.update({
          state: this.canSync() ? 'idle' : 'offline',
          lastSyncAt: Date.now(),
          lastError: null,
          pending,
        });
      } catch (err) {
        this.failures++;
        const message = err instanceof Error ? err.message : String(err);
        const pending = await this.opts.store.pendingCount().catch(() => this.status.pending);
        if (!this.canSync()) {
          this.update({ state: 'offline', pending });
          return;
        }
        if (err instanceof SyncHttpError && err.status === 401) {
          // Retrying cannot help. Edits stay in the outbox until the device gets a key.
          this.failures = 0;
          this.closeSocket();
          this.update({ state: 'locked', lastError: message, pending });
          continue; // unless a key arrived while this sync was running
        }
        const permanent = err instanceof SyncHttpError && err.permanent;
        const delay = this.backoff(this.failures);
        this.update({ state: 'error', lastError: message, pending, nextRetryAt: Date.now() + delay });
        this.retryTimer = setTimeout(
          () => {
            this.retryTimer = null;
            if (this.started) void this.syncNow();
          },
          permanent ? Math.max(delay, 30_000) : delay,
        );
        await this.opts.registerBackgroundSync?.().catch(() => undefined);
        return;
      }
    } while (this.again && this.canSync());
  }

  backoff(failures: number): number {
    const base = this.opts.backoffBaseMs ?? 1000;
    const max = this.opts.backoffMaxMs ?? 30_000;
    const exp = Math.min(max, base * 2 ** Math.min(failures - 1, 16));
    // "Equal jitter": half fixed, half random, so retries from many clients spread out.
    return Math.round(exp / 2 + (this.random() * exp) / 2);
  }

  private canSync(): boolean {
    return !this.status.forcedOffline && this.status.networkOnline;
  }

  private setNetworkOnline(online: boolean): void {
    this.update({ networkOnline: online });
    if (online) {
      this.failures = 0;
      this.connectSocket();
      this.requestSync(0);
    } else {
      this.closeSocket();
      this.clearRetry();
    }
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.status.nextRetryAt !== null) this.update({ nextRetryAt: null });
  }

  private async refreshPending(): Promise<void> {
    const pending = await this.opts.store.pendingCount();
    if (pending !== this.status.pending) this.update({ pending });
  }

  private connectSocket(): void {
    const { socketUrl, createSocket } = this.opts;
    if (!socketUrl || !this.started || !this.canSync() || this.socket || this.socketTimer) return;
    if (this.status.state === 'locked') return;
    const make =
      createSocket ?? ((url: string, protocols: string[]) => new WebSocket(url, protocols) as unknown as SocketLike);
    let socket: SocketLike;
    try {
      socket = make(socketUrl, this.opts.socketProtocols?.() ?? []);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.socketFailures = 0;
      this.update({ live: true });
    };
    socket.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let message;
      try {
        message = parseServerMessage(JSON.parse(ev.data));
      } catch {
        return;
      }
      if (!message) return;
      const { head } = message;
      void this.opts.store.meta().then((meta) => {
        if (head > meta.cursor) this.requestSync();
      });
    };
    socket.onerror = () => undefined;
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.update({ live: false });
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (!this.started || !this.canSync() || this.socketTimer) return;
    this.socketFailures++;
    this.socketTimer = setTimeout(() => {
      this.socketTimer = null;
      this.connectSocket();
      // Updates may have been missed while disconnected.
      this.requestSync();
    }, this.backoff(this.socketFailures));
  }

  private closeSocket(): void {
    if (this.socketTimer) clearTimeout(this.socketTimer);
    this.socketTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null;
      socket.close();
    }
    if (this.status.live) this.update({ live: false });
  }

  private update(patch: Partial<SyncStatus>): void {
    const next = { ...this.status, ...patch };
    if (!next.forcedOffline && next.networkOnline && next.state === 'offline') next.state = 'idle';
    if ((next.forcedOffline || !next.networkOnline) && next.state !== 'syncing') next.state = 'offline';
    this.status = next;
    for (const l of this.listeners) l(next);
  }
}
