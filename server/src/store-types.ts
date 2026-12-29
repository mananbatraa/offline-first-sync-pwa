import type { DocState, LogEntry, Op, RejectedOp, SnapshotPage, SpaceKeyInfo } from '@ofs/core';

/** An operation the sync service has decided to refuse, with its reason. */
export interface Refusal {
  readonly replica: string;
  readonly seq: number;
  readonly id: string;
  readonly reason: string;
  readonly raw: unknown;
}

/** One item of a push, in the replica's sequence order. */
export type PushItem =
  { readonly kind: 'op'; readonly op: Op } | { readonly kind: 'refuse'; readonly refusal: Refusal };

export interface AppendResult {
  readonly accepted: string[];
  readonly rejected: RejectedOp[];
  /** Entries newly added to the log (not duplicates). */
  readonly appended: number;
  readonly duplicates: number;
  /** Server state of the documents touched by refused operations. */
  readonly repairs: DocState[];
}

export interface StoreStats {
  readonly ops: number;
  readonly replicas: number;
  readonly docs: number;
  readonly rejected: number;
  readonly head: number;
  /** Operations folded into snapshots and deleted from the log (all spaces). */
  readonly compacted: number;
}

export interface SpaceInfo {
  readonly space: string;
  /** Operations still in the log. */
  readonly ops: number;
  readonly head: number;
  /** Snapshot position: operations at or before it are no longer in the log. */
  readonly compactedAt: number;
}

export interface CompactResult {
  readonly space: string;
  /** New snapshot position (unchanged when there was nothing to fold). */
  readonly at: number;
  /** Operations folded into the snapshot and deleted. */
  readonly folded: number;
  /** Documents in the snapshot. */
  readonly docs: number;
}

/** One device's latest sync, as recorded by the presence tracker. */
export interface PresenceUpdate {
  readonly space: string;
  readonly replica: string;
  /** Server time (ms) of the sync request. */
  readonly at: number;
  /** Log position the response delivered the device up to. */
  readonly cursor: number;
}

/** A device's stored presence plus what the log says about it. */
export interface StoredPresence {
  readonly replica: string;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly cursor: number;
  /** Other replicas' operations after `cursor` still in the log. */
  readonly pending: number;
  /** Highest own sequence number the server has from this replica (0 if it never pushed). */
  readonly pushed: number;
}

/** Opaque snapshot page key: the (collection, id) of the last document returned. */
export function encodeSnapshotKey(collection: string, id: string): string {
  return JSON.stringify([collection, id]);
}

export function decodeSnapshotKey(key: string): [string, string] | null {
  try {
    const v: unknown = JSON.parse(key);
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string') {
      return [v[0], v[1]];
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * The server's append-only operation log, partitioned into "spaces" (independent
 * datasets, like rooms). Each replica's operations must arrive in sequence order
 * with no gaps; that, plus appending in arrival order, makes the log a causal
 * order that clients can apply front to back.
 *
 * The store also keeps every document's merged state, updated in the same
 * transaction as the append, for inspection and for repairing clients whose
 * operations were refused.
 */
export interface OpStore {
  push(space: string, replica: string, items: readonly PushItem[]): AppendResult;
  /** Other replicas' operations after `cursor`, oldest first. */
  since(space: string, cursor: number, excludeReplica: string | null, limit: number): LogEntry[];
  head(space: string): number;
  replicaSeq(space: string, replica: string): number;
  docs(space: string, collection: string): DocState[];
  stats(): StoreStats;
  /**
   * Fold every operation of `space` at or before `upTo` (clamped to the head)
   * into the space's snapshot and delete them from the log, in one transaction.
   * Sequence numbers stay known, so a retried push of a folded operation is
   * still acknowledged as a duplicate.
   */
  compact(space: string, upTo: number): CompactResult;
  compactedAt(space: string): number;
  /** A page of the snapshot, ordered by (collection, id), after key `after`. */
  snapshotPage(space: string, after: string | null, limit: number): SnapshotPage;
  /** Every space with operations or a snapshot. */
  spaces(): SpaceInfo[];
  /** Position of the newest operation older than the `keep` newest ones, if any. */
  positionBefore(space: string, keep: number): number | null;
  /**
   * Store the latest sync of each device, in one transaction. `lastSeenAt` and
   * `cursor` only move forward, so a late flush of an older update is harmless.
   */
  recordPresence(updates: readonly PresenceUpdate[]): void;
  /** Devices seen in `space`, most recently seen first (ties by replica id). */
  presence(space: string, limit: number): StoredPresence[];
  /**
   * Lowest cursor among devices of `space` last seen at or after `seenSince`
   * (server ms), or null if none was. Compaction keeps the log after it, so
   * devices in active use keep pulling deltas instead of a snapshot.
   */
  oldestActiveCursor(space: string, seenSince: number): number | null;
  /** Operations of `space` still in the log at or before `pos`. */
  opsUpTo(space: string, pos: number): number;
  /** Drop a device's presence row (an admin "forget"). True if there was one. */
  forgetDevice(space: string, replica: string): boolean;
  /** Whether the space has any key; without one it is open to everyone. */
  isPrivate(space: string): boolean;
  /** The key of `space` with this SHA-256, if any. */
  findKey(space: string, hash: string): SpaceKeyInfo | null;
  /** Every key of `space`, oldest first. */
  keys(space: string): SpaceKeyInfo[];
  addKey(space: string, hash: string, info: SpaceKeyInfo): void;
  /** True if there was such a key. */
  removeKey(space: string, id: string): boolean;
  close(): void;
}
