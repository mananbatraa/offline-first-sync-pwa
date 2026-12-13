import type { CompactResult, OpStore } from './store-types.ts';

export interface CompactionPolicy {
  /** Newest operations per space that stay in the log, for cheap incremental pulls. */
  readonly retainOps: number;
  /** Skip a space until at least this many operations can be folded. */
  readonly minOps: number;
}

/**
 * Fold the old part of every space's log into its snapshot, keeping the newest
 * `retainOps` operations. Clients that pulled recently keep getting small
 * deltas; a device that was away for longer (or a new one) bootstraps from the
 * snapshot instead of replaying the whole history.
 */
export function compactSpaces(store: OpStore, policy: CompactionPolicy): CompactResult[] {
  const results: CompactResult[] = [];
  for (const info of store.spaces()) {
    if (info.ops - policy.retainOps < policy.minOps) continue;
    const upTo = store.positionBefore(info.space, policy.retainOps);
    if (upTo === null) continue;
    const result = store.compact(info.space, upTo);
    if (result.folded > 0) results.push(result);
  }
  return results;
}

/** Runs `compactSpaces` on a timer. Failures are logged and retried next tick. */
export class Compactor {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly store: OpStore,
    private readonly policy: CompactionPolicy,
    private readonly onResult: (results: CompactResult[], error?: unknown) => void,
  ) {}

  start(intervalMs: number): void {
    if (intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => this.runOnce(), intervalMs);
    this.timer.unref();
  }

  runOnce(): CompactResult[] {
    try {
      const results = compactSpaces(this.store, this.policy);
      this.onResult(results);
      return results;
    } catch (err) {
      this.onResult([], err);
      return [];
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
