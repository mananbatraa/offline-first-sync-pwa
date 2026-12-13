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
    expect(results).toEqual([{ space: 'big', at: 40, folded: 40, docs: 7 }]);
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
