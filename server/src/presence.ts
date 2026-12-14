import type { OpStore, PresenceUpdate } from './store-types.ts';

/**
 * Remembers each device's latest sync in memory and writes them to the store
 * in one batched transaction per flush, instead of a durable write on every
 * sync request (a busy device pulling page after page would otherwise pay an
 * fsync per page just to say "still here").
 *
 * Losing the last few seconds of presence on a crash is harmless: it is a
 * status display, and the device's next sync records it again.
 */
export class PresenceTracker {
  private pending = new Map<string, PresenceUpdate>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly store: OpStore,
    private readonly onError: (err: unknown) => void = (err) => console.error('presence flush failed', err),
  ) {}

  /** Note a sync by `replica` that delivered it up to `cursor`. */
  record(space: string, replica: string, cursor: number, at: number): void {
    const key = `${space}\u0000${replica}`;
    const prev = this.pending.get(key);
    this.pending.set(key, {
      space,
      replica,
      at: Math.max(at, prev?.at ?? 0),
      cursor: Math.max(cursor, prev?.cursor ?? 0),
    });
  }

  /** Updates not yet written to the store. */
  get size(): number {
    return this.pending.size;
  }

  /** Write everything recorded so far. On failure the updates are kept for the next flush. */
  flush(): number {
    if (this.pending.size === 0) return 0;
    const batch = this.pending;
    this.pending = new Map();
    try {
      this.store.recordPresence([...batch.values()]);
      return batch.size;
    } catch (err) {
      // Keep them, merged with anything recorded meanwhile (none: flush is synchronous).
      for (const [key, u] of batch) if (!this.pending.has(key)) this.pending.set(key, u);
      throw err;
    }
  }

  /** Flush every `intervalMs`; 0 means callers flush themselves (tests, or a write per request). */
  start(intervalMs: number): void {
    if (intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.flush();
      } catch (err) {
        this.onError(err);
      }
    }, intervalMs);
    this.timer.unref();
  }

  /** Stop the timer and write what is left. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.flush();
    } catch (err) {
      this.onError(err);
    }
  }
}
