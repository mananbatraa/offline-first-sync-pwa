import type { CompactResult, OpStore } from './store-types.ts';

export interface CompactionPolicy {
  /** Newest operations per space that stay in the log, for cheap incremental pulls. */
  readonly retainOps: number;
  /** Skip a space until at least this many operations can be folded. */
  readonly minOps: number;
  /**
   * Devices that synced within this window (ms) keep the log after their
   * cursor, so they go on pulling deltas instead of a snapshot download.
   * 0 turns the watermark off (only `retainOps` counts).
   */
  readonly deviceWindowMs?: number;
}

export interface SpaceCompaction extends CompactResult {
  /** Operations kept in the log beyond `retainOps` because a recently seen device still needs them. */
  readonly heldForDevices: number;
}

/**
 * Where compaction of `space` may fold up to, or null if nothing may be folded:
 * the newest operation older than the `retainOps` newest ones, lowered to the
 * cursor of the most behind device seen within `deviceWindowMs`.
 */
export function compactionPoint(
  store: OpStore,
  space: string,
  policy: CompactionPolicy,
  now: number,
): { upTo: number; held: number } | null {
  const byCount = store.positionBefore(space, policy.retainOps);
  if (byCount === null) return null;
  let upTo = byCount;
  const window = policy.deviceWindowMs ?? 0;
  if (window > 0) {
    const active = store.oldestActiveCursor(space, now - window);
    if (active !== null && active < upTo) upTo = active;
  }
  if (upTo <= store.compactedAt(space)) return null;
  const held = upTo < byCount ? store.opsUpTo(space, byCount) - store.opsUpTo(space, upTo) : 0;
  return { upTo, held };
}

/**
 * Fold the old part of every space's log into its snapshot, keeping the newest
 * `retainOps` operations. Clients that pulled recently keep getting small
 * deltas; a device that was away for longer (or a new one) bootstraps from the
 * snapshot instead of replaying the whole history. With `deviceWindowMs`, a
 * device seen recently is never pushed onto the snapshot path: the fold stops
 * at its cursor (see `compactionPoint`).
 */
export function compactSpaces(store: OpStore, policy: CompactionPolicy, now: number = Date.now()): SpaceCompaction[] {
  const results: SpaceCompaction[] = [];
  for (const info of store.spaces()) {
    if (info.ops - policy.retainOps < policy.minOps) continue;
    const point = compactionPoint(store, info.space, policy, now);
    if (point === null) continue;
    if (point.held > 0 && store.opsUpTo(info.space, point.upTo) < policy.minOps) continue;
    const result = store.compact(info.space, point.upTo);
    if (result.folded > 0) results.push({ ...result, heldForDevices: point.held });
  }
  return results;
}

/**
 * Runs `compactSpaces` on a timer. Failures are logged and retried next tick.
 * `beforeRun` (e.g. flushing buffered presence) runs first, so the watermark
 * sees every device's latest cursor.
 */
export class Compactor {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly store: OpStore,
    private readonly policy: CompactionPolicy,
    private readonly onResult: (results: SpaceCompaction[], error?: unknown) => void,
    private readonly beforeRun: () => void = () => {},
  ) {}

  start(intervalMs: number): void {
    if (intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => this.runOnce(), intervalMs);
    this.timer.unref();
  }

  runOnce(): SpaceCompaction[] {
    try {
      this.beforeRun();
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
