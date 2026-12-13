import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  compareHlc,
  decodeHlc,
  encodeHlc,
  HlcError,
  isValidHlc,
  MAX_COUNTER,
  receive,
  tick,
  zeroHlc,
  type Hlc,
} from '../src/hlc.ts';

const node = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
const hlc = fc.record({
  wall: fc.integer({ min: 0, max: 4_000_000_000_000 }),
  counter: fc.integer({ min: 0, max: MAX_COUNTER - 2 }),
  node,
});

describe('encode/decode', () => {
  it('round-trips', () => {
    fc.assert(
      fc.property(hlc, (ts) => {
        expect(decodeHlc(encodeHlc(ts))).toEqual(ts);
      }),
    );
  });

  it('string order equals (wall, counter, node) order', () => {
    fc.assert(
      fc.property(hlc, hlc, (a, b) => {
        const expected = a.wall - b.wall || a.counter - b.counter || (a.node < b.node ? -1 : a.node > b.node ? 1 : 0);
        expect(Math.sign(compareHlc(encodeHlc(a), encodeHlc(b)))).toBe(Math.sign(expected));
      }),
    );
  });

  it('rejects malformed input', () => {
    expect(() => decodeHlc('nope')).toThrow(HlcError);
    expect(isValidHlc('000000000000001:0000:a')).toBe(true);
    expect(isValidHlc('00000000000001:0000:a')).toBe(false);
    expect(isValidHlc('000000000000001:000g:a')).toBe(false);
    expect(isValidHlc('000000000000001:0000:a b')).toBe(false);
    expect(() => encodeHlc({ wall: -1, counter: 0, node: 'a' })).toThrow(HlcError);
    expect(() => encodeHlc({ wall: 1, counter: MAX_COUNTER + 1, node: 'a' })).toThrow(HlcError);
    expect(() => encodeHlc({ wall: 1, counter: 0, node: 'has:colon' })).toThrow(HlcError);
  });
});

describe('tick', () => {
  it('follows the physical clock when it moves forward', () => {
    expect(tick(zeroHlc('a'), 1000)).toEqual({ wall: 1000, counter: 0, node: 'a' });
  });

  it('bumps the counter when the clock stalls or goes backwards', () => {
    const t1 = tick(zeroHlc('a'), 1000);
    const t2 = tick(t1, 1000);
    const t3 = tick(t2, 500); // clock stepped back
    expect(t2).toEqual({ wall: 1000, counter: 1, node: 'a' });
    expect(t3).toEqual({ wall: 1000, counter: 2, node: 'a' });
  });

  it('is strictly monotonic for any sequence of clock readings', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 1e12 }), { minLength: 1, maxLength: 200 }), (readings) => {
        let cur: Hlc = zeroHlc('n');
        let prev = encodeHlc(cur);
        for (const now of readings) {
          cur = tick(cur, now);
          const enc = encodeHlc(cur);
          expect(compareHlc(enc, prev)).toBe(1);
          prev = enc;
        }
      }),
    );
  });

  it('throws on counter overflow instead of wrapping', () => {
    expect(() => tick({ wall: 5, counter: MAX_COUNTER, node: 'a' }, 5)).toThrow(HlcError);
  });
});

describe('receive', () => {
  it('orders the next local event after the remote timestamp (causality)', () => {
    fc.assert(
      fc.property(hlc, hlc, fc.integer({ min: 0, max: 4e12 }), (local, remote, now) => {
        const merged = receive(local, remote, now);
        const next = tick(merged, now);
        expect(next.wall > remote.wall || (next.wall === remote.wall && next.counter > remote.counter)).toBe(true);
        expect(compareHlc(encodeHlc(merged), encodeHlc(local))).toBe(1);
        expect(merged.node).toBe(local.node);
      }),
    );
  });

  it('stays at the physical clock when it is ahead of both', () => {
    expect(receive({ wall: 10, counter: 3, node: 'a' }, { wall: 20, counter: 7, node: 'b' }, 100)).toEqual({
      wall: 100,
      counter: 0,
      node: 'a',
    });
  });

  it('adopts a remote clock that is ahead', () => {
    expect(receive({ wall: 10, counter: 3, node: 'a' }, { wall: 200, counter: 7, node: 'b' }, 100)).toEqual({
      wall: 200,
      counter: 8,
      node: 'a',
    });
  });

  it('takes the larger counter when walls tie', () => {
    expect(receive({ wall: 200, counter: 3, node: 'a' }, { wall: 200, counter: 7, node: 'b' }, 100)).toEqual({
      wall: 200,
      counter: 8,
      node: 'a',
    });
  });
});
