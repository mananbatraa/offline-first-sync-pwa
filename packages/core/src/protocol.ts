import type { DocState, Op } from './ops.ts';
import type { Role } from './access.ts';
import type { VersionVector } from './version-vector.ts';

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
 * Private spaces need a key (see `./access.ts`): 401 without a valid one, 403 when
 * a view-only key pushes operations.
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

export const SPACE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const DEFAULT_SPACE = 'default';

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
  /** What the caller's key allows; absent in an open space (see `./access.ts`). */
  readonly access?: Role;
}

export type ServerMessage = { type: 'hello'; head: number; protocol: number } | { type: 'poke'; head: number };

const isHead = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Parse a WebSocket message from the server; null for anything malformed or of
 * an unknown type (a newer server may add types, which old clients ignore).
 *
 * Hand-written rather than a zod schema so the client bundle does not carry a
 * validation library for two tiny message shapes; the server validates what
 * clients send with the schemas in `./validation.ts`.
 */
export function parseServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const msg = data as Record<string, unknown>;
  if (!isHead(msg.head)) return null;
  if (msg.type === 'poke') return { type: 'poke', head: msg.head };
  if (msg.type === 'hello' && typeof msg.protocol === 'number' && Number.isInteger(msg.protocol)) {
    return { type: 'hello', head: msg.head, protocol: msg.protocol };
  }
  return null;
}

/**
 * GET /api/devices?space=...  ->  DevicesResponse
 *
 * What the server knows about each device (replica) that has synced in a
 * space: when it was last heard from, how far through the log the server has
 * delivered to it, and how much it would download on its next sync. Lets a user
 * see "Phone: last synced 3 h ago, 12 changes behind" before they trust that a
 * device they are about to pick up has everything.
 */
export interface DevicePresence {
  readonly replica: string;
  /** Server time (ms) of the device's first and latest sync request. */
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  /** Log position the server has delivered to the device up to. */
  readonly cursor: number;
  /** Other devices' operations after `cursor` still in the log (what its next pull downloads). */
  readonly pending: number;
  /** The cursor is older than the compacted log: the device will bootstrap from the snapshot. */
  readonly needsSnapshot: boolean;
  /** Highest sequence number of the device's own operations the server has. */
  readonly pushed: number;
  /** The device has a live-updates connection open right now. */
  readonly online: boolean;
}

export interface DevicesResponse {
  readonly space: string;
  readonly head: number;
  readonly serverTime: number;
  /** Most recently seen first. */
  readonly devices: readonly DevicePresence[];
}

export const MAX_DEVICES_LISTED = 200;

const isCount = isHead;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function parseDevice(data: unknown): DevicePresence | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (typeof d.replica !== 'string' || d.replica === '' || d.replica.length > 64) return null;
  if (!isTime(d.firstSeenAt) || !isTime(d.lastSeenAt)) return null;
  if (!isCount(d.cursor) || !isCount(d.pending) || !isCount(d.pushed)) return null;
  if (typeof d.needsSnapshot !== 'boolean' || typeof d.online !== 'boolean') return null;
  return {
    replica: d.replica,
    firstSeenAt: d.firstSeenAt,
    lastSeenAt: d.lastSeenAt,
    cursor: d.cursor,
    pending: d.pending,
    needsSnapshot: d.needsSnapshot,
    pushed: d.pushed,
    online: d.online,
  };
}

/**
 * Parse a /api/devices response; null when malformed. Malformed device entries
 * are dropped rather than failing the whole list. Hand-written for the same
 * bundle-size reason as `parseServerMessage`.
 */
export function parseDevicesResponse(data: unknown): DevicesResponse | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const r = data as Record<string, unknown>;
  if (typeof r.space !== 'string' || !SPACE_RE.test(r.space)) return null;
  if (!isHead(r.head) || !isTime(r.serverTime) || !Array.isArray(r.devices)) return null;
  const devices: DevicePresence[] = [];
  for (const item of r.devices.slice(0, MAX_DEVICES_LISTED)) {
    const d = parseDevice(item);
    if (d) devices.push(d);
  }
  return { space: r.space, head: r.head, serverTime: r.serverTime, devices };
}
