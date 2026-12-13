/**
 * Version vectors: for each replica, the highest contiguous operation sequence
 * number this replica has applied. Every operation carries the vector its author
 * had when it was created (its causal context), which lets any replica decide
 * whether two writes to the same field were concurrent (a real conflict) or one
 * simply followed the other.
 */

export type VersionVector = Readonly<Record<string, number>>;

export function vvGet(vv: VersionVector, replica: string): number {
  return Object.hasOwn(vv, replica) ? (vv[replica] ?? 0) : 0;
}

/** True when the vector already includes operation `seq` of `replica`. */
export function vvCovers(vv: VersionVector, replica: string, seq: number): boolean {
  return vvGet(vv, replica) >= seq;
}

export function vvSet(vv: VersionVector, replica: string, seq: number): VersionVector {
  if (vvGet(vv, replica) >= seq) return vv;
  return { ...vv, [replica]: seq };
}

/** Pointwise maximum. */
export function vvMerge(a: VersionVector, b: VersionVector): VersionVector {
  const out: Record<string, number> = { ...a };
  for (const [replica, seq] of Object.entries(b)) {
    if (seq > (out[replica] ?? 0)) out[replica] = seq;
  }
  return out;
}

export type VvOrder = 'equal' | 'before' | 'after' | 'concurrent';

/** Compare two vectors: `before` means a happened-before b. */
export function vvCompare(a: VersionVector, b: VersionVector): VvOrder {
  let aBigger = false;
  let bBigger = false;
  for (const replica of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = vvGet(a, replica);
    const y = vvGet(b, replica);
    if (x > y) aBigger = true;
    else if (y > x) bBigger = true;
  }
  if (aBigger && bBigger) return 'concurrent';
  if (aBigger) return 'after';
  if (bBigger) return 'before';
  return 'equal';
}
