import { z } from 'zod';
import { isValidHlc, isValidNodeId } from './hlc.ts';
import { opId, type DocState, type JsonValue, type Op } from './ops.ts';
import type { VersionVector } from './version-vector.ts';
import { validateFields } from './schema.ts';

/**
 * Wire protocol between clients and the sync server.
 *
 * POST /api/sync  body: SyncRequest  ->  SyncResponse
 *   The client pushes its outbox (its own unacknowledged operations, in sequence
 *   order) and pulls every other replica's operations after `cursor`, a position
 *   in the server's append-only log. Pushing is idempotent: an operation the
 *   server already has is acknowledged again, so a lost response is harmless.
 *
 * GET /ws (WebSocket)  server -> client: ServerMessage
 *   A "poke" with the log head whenever new operations are appended, so open
 *   clients pull right away instead of polling.
 *
 * Log compaction: the server may fold the oldest part of its log into a
 * snapshot (merged documents plus the version vector of everything folded) and
 * delete those entries. A client whose cursor is older than the snapshot gets
 * the snapshot instead of operations, in pages of documents; the last page moves
 * its cursor to the snapshot position, after which it pulls operations again.
 */

export const PROTOCOL_VERSION = 1;
export const MAX_OPS_PER_REQUEST = 500;
export const MAX_PULL_PAGE = 1000;
export const MAX_FIELD_BYTES = 16 * 1024;
export const MAX_SNAPSHOT_PAGE = 500;

const replicaId = z.string().refine(isValidNodeId, 'invalid replica id');

const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonValue), z.record(z.string(), jsonValue)]),
);

export const opSchema = z
  .object({
    id: z.string(),
    replica: replicaId,
    seq: z.number().int().positive(),
    hlc: z.string().refine(isValidHlc, 'invalid HLC timestamp'),
    collection: z.string().min(1).max(64),
    docId: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'invalid document id'),
    fields: z.record(z.string(), jsonValue),
    deps: z.record(replicaId, z.number().int().nonnegative()),
  })
  .strict()
  .superRefine((op, ctx) => {
    if (op.id !== opId(op.replica, op.seq)) {
      ctx.addIssue({ code: 'custom', message: 'id must be `${replica}:${seq}`', path: ['id'] });
    }
    if (!op.hlc.endsWith(`:${op.replica}`)) {
      ctx.addIssue({ code: 'custom', message: 'HLC node must be the authoring replica', path: ['hlc'] });
    }
    if ((op.deps[op.replica] ?? 0) !== op.seq - 1) {
      ctx.addIssue({ code: 'custom', message: 'deps must include the replica`s own previous op', path: ['deps'] });
    }
    for (const problem of validateFields(op.collection, op.fields)) {
      ctx.addIssue({ code: 'custom', message: problem, path: ['fields'] });
    }
    for (const [name, value] of Object.entries(op.fields)) {
      if (JSON.stringify(value).length > MAX_FIELD_BYTES) {
        ctx.addIssue({ code: 'custom', message: `${name} is too large`, path: ['fields', name] });
      }
    }
  });

export const SPACE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DEFAULT_SPACE = 'default';

/**
 * The request envelope. Operations are validated one by one on the server (see
 * `opSchema`) so that one bad operation is rejected on its own instead of failing
 * the whole batch; only their order is checked here.
 */
export const syncRequestSchema = z
  .object({
    protocol: z.literal(PROTOCOL_VERSION),
    space: z.string().regex(SPACE_RE, 'invalid space id').default(DEFAULT_SPACE),
    replica: replicaId,
    cursor: z.number().int().nonnegative(),
    ops: z
      .array(z.object({ replica: z.string(), seq: z.number().int().positive() }).passthrough())
      .max(MAX_OPS_PER_REQUEST),
    limit: z.number().int().positive().max(MAX_PULL_PAGE).optional(),
    /** Where to continue reading a snapshot (from the previous page's `next`). */
    snapshot: z
      .object({ at: z.number().int().nonnegative(), after: z.string().min(1).max(256) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    req.ops.forEach((op, i) => {
      if (op.replica !== req.replica) {
        ctx.addIssue({ code: 'custom', message: 'a client may only push its own operations', path: ['ops', i] });
      }
      if (i > 0 && op.seq !== req.ops[i - 1]!.seq + 1) {
        ctx.addIssue({ code: 'custom', message: 'operations must be contiguous and in order', path: ['ops', i] });
      }
    });
  });

export interface SyncRequest {
  protocol: typeof PROTOCOL_VERSION;
  space?: string;
  replica: string;
  cursor: number;
  ops: Op[];
  limit?: number;
  snapshot?: SnapshotCursor;
}

/** Continuation of a snapshot read: the snapshot position and the last key read. */
export interface SnapshotCursor {
  readonly at: number;
  readonly after: string;
}

/** One page of the server's compacted state. */
export interface SnapshotPage {
  /** Log position the snapshot covers: every operation at or before it is folded in. */
  readonly at: number;
  /** Version vector of the folded operations. */
  readonly vv: VersionVector;
  readonly docs: readonly DocState[];
  /** Pass as `snapshot.after` (with `at`) for the next page; null on the last page. */
  readonly next: string | null;
}

/** One entry in the server log: an operation and its position. */
export interface LogEntry {
  readonly pos: number;
  readonly op: Op;
}

export interface RejectedOp {
  readonly id: string;
  readonly reason: string;
}

export interface SyncResponse {
  readonly protocol: typeof PROTOCOL_VERSION;
  /** Operations now durable on the server (including ones it already had). */
  readonly accepted: readonly string[];
  /**
   * Operations the server refused (invalid, or a clock too far in the future).
   * Their sequence numbers are used up so the replica is not stuck; the client
   * drops them from its outbox, reports them, and applies `repairs`.
   */
  readonly rejected: readonly RejectedOp[];
  /** Server state of every document a rejected operation touched. */
  readonly repairs: readonly DocState[];
  /** Other replicas' operations after the request cursor, in log order. */
  readonly ops: readonly LogEntry[];
  /** New cursor: the position of the last entry returned (or the request cursor). */
  readonly cursor: number;
  /** Current log head; `cursor < head` means there is more to pull. */
  readonly head: number;
  /** Server wall clock, so clients can report skew. */
  readonly serverTime: number;
  /**
   * Present when the request cursor is older than the compacted part of the
   * log: a page of the snapshot instead of `ops` (which is then empty). The
   * response cursor stays put until the last page, which moves it to `at`.
   */
  readonly snapshot?: SnapshotPage;
}

export type ServerMessage = { type: 'hello'; head: number; protocol: number } | { type: 'poke'; head: number };

export const serverMessageSchema: z.ZodType<ServerMessage> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), head: z.number().int().nonnegative(), protocol: z.number().int() }),
  z.object({ type: z.literal('poke'), head: z.number().int().nonnegative() }),
]);

export function formatZodError(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}
