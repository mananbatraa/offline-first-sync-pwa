import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { vvCompare, vvCovers, vvGet, vvMerge, vvSet, type VersionVector } from '../src/version-vector.ts';

const vv = fc.dictionary(fc.constantFrom('a', 'b', 'c', 'd'), fc.integer({ min: 0, max: 20 }));

describe('version vectors', () => {
  it('reads missing entries as 0 and ignores prototype keys', () => {
    expect(vvGet({}, 'a')).toBe(0);
    expect(vvGet({}, 'constructor')).toBe(0);
    expect(vvCovers({ a: 3 }, 'a', 3)).toBe(true);
    expect(vvCovers({ a: 3 }, 'a', 4)).toBe(false);
  });

  it('vvSet only moves forward', () => {
    const v = vvSet({ a: 5 }, 'a', 3);
    expect(v).toEqual({ a: 5 });
    expect(vvSet(v, 'a', 6)).toEqual({ a: 6 });
    expect(vvSet(v, 'b', 1)).toEqual({ a: 5, b: 1 });
  });

  it('merge is a join: commutative, associative, idempotent, an upper bound', () => {
    fc.assert(
      fc.property(vv, vv, vv, (a, b, c) => {
        expect(vvCompare(vvMerge(a, b), vvMerge(b, a))).toBe('equal');
        expect(vvCompare(vvMerge(vvMerge(a, b), c), vvMerge(a, vvMerge(b, c)))).toBe('equal');
        expect(vvCompare(vvMerge(a, a), a)).toBe('equal');
        expect(['after', 'equal']).toContain(vvCompare(vvMerge(a, b), a));
      }),
    );
  });

  it('compare is antisymmetric', () => {
    const flip = { before: 'after', after: 'before', equal: 'equal', concurrent: 'concurrent' } as const;
    fc.assert(
      fc.property(vv, vv, (a, b) => {
        expect(vvCompare(b, a)).toBe(flip[vvCompare(a, b)]);
      }),
    );
  });

  it('classifies examples', () => {
    const a: VersionVector = { x: 1, y: 2 };
    expect(vvCompare(a, { x: 1, y: 3 })).toBe('before');
    expect(vvCompare(a, { x: 0, y: 2 })).toBe('after');
    expect(vvCompare(a, { x: 2, y: 1 })).toBe('concurrent');
    expect(vvCompare(a, { x: 1, y: 2, z: 0 })).toBe('equal');
  });
});
