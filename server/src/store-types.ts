import type { DocState, LogEntry, Op, RejectedOp } from '@ofs/core';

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
  close(): void;
}
