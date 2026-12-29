import { MAX_OPS_PER_REQUEST, PROTOCOL_VERSION, type Conflict, type SyncRequest, type SyncResponse } from '@ofs/core';
import type { LocalStore } from './local-store.ts';

export interface Transport {
  /** `key` opens a private space. */
  sync(req: SyncRequest, signal?: AbortSignal, key?: string): Promise<SyncResponse>;
}

export class SyncHttpError extends Error {
  override name = 'SyncHttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  /** 4xx (except 408/429) means retrying the same request will not help. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

/** POST /api/sync over fetch. Works in pages, workers and the service worker. */
export function httpTransport(baseUrl = ''): Transport {
  return {
    async sync(req, signal, key) {
      const res = await fetch(`${baseUrl}/api/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(req),
        signal: signal ?? null,
        cache: 'no-store',
      });
      if (!res.ok) {
        let message = `${res.status} ${res.statusText}`;
        try {
          message = ((await res.json()) as { error?: string }).error ?? message;
        } catch {
          // not JSON
        }
        throw new SyncHttpError(res.status, message);
      }
      return (await res.json()) as SyncResponse;
    },
  };
}

export interface SyncSummary {
  readonly pushed: number;
  readonly pulled: number;
  readonly conflicts: readonly Conflict[];
  readonly rejected: number;
  readonly changed: boolean;
  readonly rounds: number;
}

export interface SyncEngineOptions {
  readonly space: string;
  /** Run `fn` while holding a lock shared by every tab and the service worker. */
  readonly withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly batchSize?: number;
  readonly maxRounds?: number;
  readonly now?: () => number;
}

/** Web Locks when available, so only one context syncs a space at a time. */
export function webLock(name: string): (<T>(fn: () => Promise<T>) => Promise<T>) | undefined {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return undefined;
  return (fn) => locks.request(name, fn) as Promise<Awaited<ReturnType<typeof fn>>>;
}

/**
 * One sync round trip loop: push the outbox in batches and pull until the
 * device has caught up with the server log. Safe to run from any tab or the
 * service worker; the lock just avoids duplicate work (pushing is idempotent).
 */
export class SyncEngine {
  private readonly batchSize: number;
  private readonly maxRounds: number;
  private readonly now: () => number;

  constructor(
    private readonly store: LocalStore,
    private readonly transport: Transport,
    private readonly opts: SyncEngineOptions,
  ) {
    this.batchSize = Math.min(opts.batchSize ?? 200, MAX_OPS_PER_REQUEST);
    this.maxRounds = opts.maxRounds ?? 50;
    this.now = opts.now ?? Date.now;
  }

  sync(signal?: AbortSignal): Promise<SyncSummary> {
    return this.opts.withLock ? this.opts.withLock(() => this.run(signal)) : this.run(signal);
  }

  private async run(signal?: AbortSignal): Promise<SyncSummary> {
    let pushed = 0;
    let pulled = 0;
    let rejected = 0;
    let changed = false;
    const conflicts: Conflict[] = [];
    let rounds = 0;

    while (rounds < this.maxRounds) {
      signal?.throwIfAborted();
      rounds++;
      const meta = await this.store.meta();
      // With a view-only key, edits made before stay in the outbox and only pulls are sent.
      const ops = meta.access === 'viewer' ? [] : await this.store.pending(this.batchSize);
      const request = this.transport.sync(
        {
          protocol: PROTOCOL_VERSION,
          space: this.opts.space,
          replica: meta.replica,
          cursor: meta.cursor,
          ops,
          ...(meta.snapshot ? { snapshot: meta.snapshot } : {}),
        },
        signal,
        meta.key,
      );
      let res: SyncResponse;
      try {
        res = await request;
      } catch (err) {
        if (!(err instanceof SyncHttpError && err.status === 403 && ops.length > 0)) throw err;
        await this.store.setViewOnly();
        changed = true;
        continue;
      }
      const summary = await this.store.applyResponse(res, this.now());
      pushed += summary.acked;
      rejected += summary.refused;
      pulled += summary.applied;
      changed ||= summary.changed;
      conflicts.push(...summary.conflicts);

      const more = res.cursor < res.head;
      const stuck = ops.length > 0 && summary.acked + summary.refused === 0;
      if (stuck) throw new Error(`server accepted none of ${ops.length} pending operations`);
      if (!more && (res.access === 'viewer' || (await this.store.pendingCount()) === 0)) break;
    }
    return { pushed, pulled, conflicts, rejected, changed, rounds };
  }
}
