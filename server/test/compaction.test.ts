import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactSpaces, Compactor } from '../src/compaction.ts';
import { MemoryStore } from '../src/memory-store.ts';
import type { PushItem } from '../src/store-types.ts';
import { TestDevice } from './helpers.ts';

const devices = new Map<string, TestDevice>();

function fill(store: MemoryStore, space: string, n: number): void {
  const d = devices.get(space) ?? new TestDevice(`dev-${space}`);
  devices.set(space, d);
  const items: PushItem[] = Array.from({ length: n }, (_, i) => ({
    kind: 'op',
    op: d.write(`t${i % 7}`, { title: `${i}` }),
  }));
  store.push(space, d.id, items);
}

describe('compactSpaces', () => {
  let store: MemoryStore;
  beforeEach(() => {
    store = new MemoryStore();
    devices.clear();
  });
  afterEach(() => store.close());

  it('keeps the newest retainOps operations of each space', () => {
    fill(store, 'big', 50);
    fill(store, 'small', 5);
    const results = compactSpaces(store, { retainOps: 10, minOps: 5 });
    expect(results).toEqual([{ space: 'big', at: 40, folded: 40, docs: 7, heldForDevices: 0 }]);
    expect(store.since('big', 0, null, 100)).toHaveLength(10);
    expect(store.since('small', 0, null, 100)).toHaveLength(5);
  });

  it('waits until at least minOps can be folded', () => {
    fill(store, 's', 14);
    expect(compactSpaces(store, { retainOps: 10, minOps: 5 })).toEqual([]);
    fill(store, 's', 1);
    expect(compactSpaces(store, { retainOps: 10, minOps: 5 })).toMatchObject([{ folded: 5 }]);
  });

  it('can fold everything (retainOps 0)', () => {
    fill(store, 's', 3);
    expect(compactSpaces(store, { retainOps: 0, minOps: 1 })).toMatchObject([{ at: 3, folded: 3 }]);
    expect(store.head('s')).toBe(3);
  });
});

describe('compactSpaces with the device watermark', () => {
  const HOUR = 3600_000;
  const NOW = 10 * 24 * HOUR;
  const policy = { retainOps: 10, minOps: 5, deviceWindowMs: 24 * HOUR };
  let store: MemoryStore;
  beforeEach(() => {
    store = new MemoryStore();
    devices.clear();
  });
  afterEach(() => store.close());

  const seen = (replica: string, agoMs: number, cursor: number) =>
    store.recordPresence([{ space: 's', replica, at: NOW - agoMs, cursor }]);

  it('stops the fold at the cursor of a device seen within the window', () => {
    fill(store, 's', 50);
    seen('phone', 2 * HOUR, 25); // still needs 26..50
    expect(compactSpaces(store, policy, NOW)).toEqual([
      { space: 's', at: 25, folded: 25, docs: 7, heldForDevices: 15 },
    ]);
    expect(store.since('s', 25, null, 100)).toHaveLength(25); // the phone can still pull a delta
    expect(store.presence('s', 10)[0]).toMatchObject({ replica: 'phone', pending: 25 });
  });

  it('ignores devices last seen before the window, and the watermark can be off', () => {
    fill(store, 's', 50);
    seen('old-laptop', 48 * HOUR, 3);
    expect(compactSpaces(store, policy, NOW)).toMatchObject([{ at: 40, folded: 40, heldForDevices: 0 }]);

    const other = new MemoryStore();
    try {
      fill(other, 'x', 50);
      other.recordPresence([{ space: 'x', replica: 'p', at: NOW, cursor: 2 }]);
      expect(compactSpaces(other, { ...policy, deviceWindowMs: 0 }, NOW)).toMatchObject([{ at: 40, folded: 40 }]);
    } finally {
      other.close();
    }
  });

  it('never moves past retainOps for a device that is ahead of it', () => {
    fill(store, 's', 50);
    seen('laptop', HOUR, 50); // fully caught up
    expect(compactSpaces(store, policy, NOW)).toMatchObject([{ at: 40, folded: 40, heldForDevices: 0 }]);
  });

  it('skips the space when the held-back fold is smaller than minOps, or already folded', () => {
    fill(store, 's', 50);
    seen('phone', HOUR, 3);
    expect(compactSpaces(store, policy, NOW)).toEqual([]);
    expect(store.compactedAt('s')).toBe(0);

    seen('phone', HOUR, 30);
    expect(compactSpaces(store, policy, NOW)).toMatchObject([{ at: 30, folded: 30 }]);
    // The phone has not synced since: nothing more may be folded for it.
    fill(store, 's', 20);
    expect(compactSpaces(store, policy, NOW)).toEqual([]);
  });

  it('a device that was never seen in the space does not hold anything', () => {
    fill(store, 's', 50);
    store.recordPresence([{ space: 'elsewhere', replica: 'phone', at: NOW, cursor: 0 }]);
    expect(compactSpaces(store, policy, NOW)).toMatchObject([{ at: 40 }]);
  });
});

describe('Compactor', () => {
  beforeEach(() => devices.clear());
  afterEach(() => vi.useRealTimers());

  it('runs on its interval and reports results and errors', () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    fill(store, 's', 20);
    const seen: { folded: number; error: boolean }[] = [];
    const c = new Compactor(store, { retainOps: 5, minOps: 1 }, (results, error) =>
      seen.push({ folded: results.reduce((n, r) => n + r.folded, 0), error: error !== undefined }),
    );
    c.start(1000);
    c.start(1000); // idempotent
    vi.advanceTimersByTime(1000);
    expect(seen).toEqual([{ folded: 15, error: false }]);

    vi.spyOn(store, 'spaces').mockImplementation(() => {
      throw new Error('disk on fire');
    });
    vi.advanceTimersByTime(1000);
    expect(seen.at(-1)).toEqual({ folded: 0, error: true });
    c.stop();
    vi.advanceTimersByTime(5000);
    expect(seen).toHaveLength(2);
  });

  it('runs beforeRun first (so buffered presence is in the store), and reports its failure', () => {
    const store = new MemoryStore();
    fill(store, 's', 20);
    const order: string[] = [];
    const c = new Compactor(
      store,
      { retainOps: 5, minOps: 1, deviceWindowMs: 60_000 },
      (results, error) => order.push(error ? 'error' : `folded ${results[0]?.folded ?? 0}`),
      () => {
        order.push('before');
        store.recordPresence([{ space: 's', replica: 'p', at: Date.now(), cursor: 8 }]);
      },
    );
    expect(c.runOnce()).toMatchObject([{ at: 8, folded: 8, heldForDevices: 7 }]);
    expect(order).toEqual(['before', 'folded 8']);

    const failing = new Compactor(
      store,
      { retainOps: 0, minOps: 1 },
      (_r, error) => order.push(error ? 'error' : 'ok'),
      () => {
        throw new Error('flush failed');
      },
    );
    expect(failing.runOnce()).toEqual([]);
    expect(order.at(-1)).toBe('error');
    expect(store.compactedAt('s')).toBe(8); // nothing folded without fresh presence
  });

  it('does nothing when the interval is 0', () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    fill(store, 's', 20);
    const onResult = vi.fn();
    new Compactor(store, { retainOps: 0, minOps: 1 }, onResult).start(0);
    vi.advanceTimersByTime(60_000);
    expect(onResult).not.toHaveBeenCalled();
  });
});
