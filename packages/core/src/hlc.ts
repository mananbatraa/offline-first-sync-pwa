/**
 * Hybrid logical clock (Kulkarni et al., 2014).
 *
 * A timestamp is (wall milliseconds, logical counter, node id). It stays close to
 * physical time, never goes backwards on one node even if the OS clock does, and
 * always moves past every timestamp the node has seen. That gives a total order
 * that respects causality ("happened before" implies "smaller timestamp"), which
 * is exactly what per-field last-writer-wins needs to pick a deterministic winner.
 *
 * Timestamps are encoded as fixed-width strings so they compare correctly with
 * plain string comparison (and as IndexedDB / SQLite keys):
 *
 *     000001765630000000:0000:k3j9x0a1b2c3d4e5
 *     ^ wall ms (15 digits) ^ counter (4 hex) ^ node id (tie-breaker)
 */

export interface Hlc {
  readonly wall: number;
  readonly counter: number;
  readonly node: string;
}

const WALL_DIGITS = 15;
const COUNTER_DIGITS = 4;
export const MAX_COUNTER = 0xffff;
const NODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class HlcError extends Error {
  override name = 'HlcError';
}

export function isValidNodeId(node: string): boolean {
  return NODE_RE.test(node);
}

export function encodeHlc(ts: Hlc): string {
  if (!Number.isSafeInteger(ts.wall) || ts.wall < 0 || ts.wall >= 10 ** WALL_DIGITS) {
    throw new HlcError(`wall time out of range: ${ts.wall}`);
  }
  if (!Number.isInteger(ts.counter) || ts.counter < 0 || ts.counter > MAX_COUNTER) {
    throw new HlcError(`counter out of range: ${ts.counter}`);
  }
  if (!isValidNodeId(ts.node)) throw new HlcError(`invalid node id: ${JSON.stringify(ts.node)}`);
  return `${String(ts.wall).padStart(WALL_DIGITS, '0')}:${ts.counter
    .toString(16)
    .padStart(COUNTER_DIGITS, '0')}:${ts.node}`;
}

const ENCODED_RE = /^(\d{15}):([0-9a-f]{4}):([A-Za-z0-9_-]{1,64})$/;

export function decodeHlc(encoded: string): Hlc {
  const m = ENCODED_RE.exec(encoded);
  if (!m) throw new HlcError(`malformed HLC timestamp: ${JSON.stringify(encoded)}`);
  return { wall: Number(m[1]), counter: parseInt(m[2]!, 16), node: m[3]! };
}

export function isValidHlc(encoded: string): boolean {
  return ENCODED_RE.test(encoded);
}

/** Total order on encoded timestamps: wall, then counter, then node id. */
export function compareHlc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The zero timestamp for a node: smaller than anything it will ever issue. */
export function zeroHlc(node: string): Hlc {
  return { wall: 0, counter: 0, node };
}

/**
 * Next timestamp for a local event (creating an operation).
 * `now` is the physical clock reading in ms.
 */
export function tick(local: Hlc, now: number): Hlc {
  const wall = Math.max(local.wall, Math.floor(now));
  const counter = wall === local.wall ? local.counter + 1 : 0;
  if (counter > MAX_COUNTER) {
    throw new HlcError('HLC counter overflow: too many events within one millisecond of a stalled clock');
  }
  return { wall, counter, node: local.node };
}

/**
 * Merge a timestamp received from another node, so every later local event
 * orders after it.
 */
export function receive(local: Hlc, remote: Hlc, now: number): Hlc {
  const phys = Math.floor(now);
  const wall = Math.max(local.wall, remote.wall, phys);
  let counter: number;
  if (wall === local.wall && wall === remote.wall) counter = Math.max(local.counter, remote.counter) + 1;
  else if (wall === local.wall) counter = local.counter + 1;
  else if (wall === remote.wall) counter = remote.counter + 1;
  else counter = 0;
  if (counter > MAX_COUNTER) throw new HlcError('HLC counter overflow while merging a remote timestamp');
  return { wall, counter, node: local.node };
}
