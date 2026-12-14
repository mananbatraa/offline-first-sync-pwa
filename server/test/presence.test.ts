import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../src/memory-store.ts';
import { PresenceTracker } from '../src/presence.ts';
import { SqliteStore } from '../src/store.ts';
import type { OpStore, PushItem } from '../src/store-types.ts';
import { TestDevice } from './helpers.ts';

const push = (store: OpStore, d: TestDevice, n: number, space = 's') => {
  const items: PushItem[] = Array.from({ length: n }, (_, i) => ({
    kind: 'op',
    op: d.write(`${d.id}-t${i}`, { title: `${i}` }),
  }));
  store.push(space, d.id, items);
};

describe.each<[string, () => OpStore]>([
  ['SqliteStore', () => new SqliteStore(':memory:')],
  ['MemoryStore', () => new MemoryStore()],
])('%s presence (shared contract)', (_name, make) => {
  let store: OpStore;
  beforeEach(() => (store = make()));
  afterEach(() => store.close());

  it('lists nothing for a space nobody synced in', () => {
    expect(store.presence('s', 10)).toEqual([]);
  });

  it('records first and last sync, cursor, pushed seq and pending ops from others', () => {
    const laptop = new TestDevice('laptop');
    const phone = new TestDevice('phone');
    push(store, laptop, 3); // pos 1-3
    push(store, phone, 2); // pos 4-5
    store.recordPresence([
      { space: 's', replica: 'laptop', at: 1000, cursor: 3 },
      { space: 's', replica: 'phone', at: 2000, cursor: 1 },
    ]);
    expect(store.presence('s', 10)).toEqual([
      // phone saw up to 1: laptop's ops 2 and 3 are pending; its own 4-5 are not.
      { replica: 'phone', firstSeenAt: 2000, lastSeenAt: 2000, cursor: 1, pending: 2, pushed: 2 },
      { replica: 'laptop', firstSeenAt: 1000, lastSeenAt: 1000, cursor: 3, pending: 2, pushed: 3 },
    ]);
  });

  it('only moves times and cursors forward (an old update flushed late is harmless)', () => {
    store.recordPresence([{ space: 's', replica: 'a', at: 5000, cursor: 9 }]);
    store.recordPresence([{ space: 's', replica: 'a', at: 3000, cursor: 4 }]);
    store.recordPresence([{ space: 's', replica: 'a', at: 7000, cursor: 8 }]);
    expect(store.presence('s', 10)).toEqual([
      { replica: 'a', firstSeenAt: 3000, lastSeenAt: 7000, cursor: 9, pending: 0, pushed: 0 },
    ]);
  });

  it('orders by most recently seen, then replica id, and honors the limit', () => {
    store.recordPresence([
      { space: 's', replica: 'b', at: 10, cursor: 0 },
      { space: 's', replica: 'a', at: 10, cursor: 0 },
      { space: 's', replica: 'c', at: 30, cursor: 0 },
    ]);
    expect(store.presence('s', 10).map((p) => p.replica)).toEqual(['c', 'a', 'b']);
    expect(store.presence('s', 2).map((p) => p.replica)).toEqual(['c', 'a']);
  });

  it('keeps spaces apart', () => {
    store.recordPresence([{ space: 'x', replica: 'a', at: 1, cursor: 0 }]);
    expect(store.presence('y', 10)).toEqual([]);
  });

  it('counts only operations still in the log after compaction', () => {
    const laptop = new TestDevice('laptop');
    push(store, laptop, 5);
    store.recordPresence([{ space: 's', replica: 'phone', at: 1, cursor: 0 }]);
    store.compact('s', 3);
    expect(store.presence('s', 10)[0]).toMatchObject({ cursor: 0, pending: 2 });
  });
});

describe.each<[string, () => OpStore]>([
  ['SqliteStore', () => new SqliteStore(':memory:')],
  ['MemoryStore', () => new MemoryStore()],
])('%s compaction watermark and forgetting (shared contract)', (_name, make) => {
  let store: OpStore;
  beforeEach(() => (store = make()));
  afterEach(() => store.close());

  it('finds the lowest cursor among devices seen since a time', () => {
    expect(store.oldestActiveCursor('s', 0)).toBeNull();
    store.recordPresence([
      { space: 's', replica: 'old', at: 100, cursor: 1 },
      { space: 's', replica: 'mid', at: 500, cursor: 7 },
      { space: 's', replica: 'new', at: 900, cursor: 12 },
      { space: 'other', replica: 'x', at: 900, cursor: 0 },
    ]);
    expect(store.oldestActiveCursor('s', 0)).toBe(1);
    expect(store.oldestActiveCursor('s', 100)).toBe(1); // inclusive
    expect(store.oldestActiveCursor('s', 101)).toBe(7);
    expect(store.oldestActiveCursor('s', 900)).toBe(12);
    expect(store.oldestActiveCursor('s', 901)).toBeNull();
    expect(store.oldestActiveCursor('other', 0)).toBe(0);
  });

  it('counts the operations still in the log at or before a position', () => {
    const a = new TestDevice('a');
    push(store, a, 6);
    push(store, new TestDevice('z'), 2, 'other'); // positions are global; other spaces never count
    expect(store.opsUpTo('s', 0)).toBe(0);
    expect(store.opsUpTo('s', 4)).toBe(4);
    expect(store.opsUpTo('s', 100)).toBe(6);
    store.compact('s', 3);
    expect(store.opsUpTo('s', 4)).toBe(1); // 1-3 were folded away
  });

  it('forgets a device in one space only, and reports whether it knew it', () => {
    store.recordPresence([
      { space: 's', replica: 'a', at: 1, cursor: 0 },
      { space: 's', replica: 'b', at: 2, cursor: 0 },
      { space: 'other', replica: 'a', at: 3, cursor: 0 },
    ]);
    expect(store.forgetDevice('s', 'a')).toBe(true);
    expect(store.forgetDevice('s', 'a')).toBe(false);
    expect(store.forgetDevice('s', 'nobody')).toBe(false);
    expect(store.presence('s', 10).map((p) => p.replica)).toEqual(['b']);
    expect(store.presence('other', 10).map((p) => p.replica)).toEqual(['a']);
    // It comes back (with a fresh first-seen time) if it syncs again.
    store.recordPresence([{ space: 's', replica: 'a', at: 50, cursor: 4 }]);
    expect(store.presence('s', 10)[0]).toMatchObject({ replica: 'a', firstSeenAt: 50, cursor: 4 });
  });
});

describe('SqliteStore presence persistence', () => {
  it('survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofs-presence-'));
    try {
      const path = join(dir, 'sync.db');
      const first = new SqliteStore(path);
      first.recordPresence([{ space: 's', replica: 'a', at: 42, cursor: 0 }]);
      first.close();
      const second = new SqliteStore(path);
      expect(second.presence('s', 10)).toEqual([
        { replica: 'a', firstSeenAt: 42, lastSeenAt: 42, cursor: 0, pending: 0, pushed: 0 },
      ]);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PresenceTracker', () => {
  afterEach(() => vi.useRealTimers());

  it('coalesces updates per device and writes them in one batch', () => {
    const store = new MemoryStore();
    const spy = vi.spyOn(store, 'recordPresence');
    const tracker = new PresenceTracker(store);
    tracker.record('s', 'a', 3, 100);
    tracker.record('s', 'a', 7, 200);
    tracker.record('s', 'a', 5, 150); // out-of-order response: keeps the max
    tracker.record('s', 'b', 1, 120);
    tracker.record('t', 'a', 2, 130);
    expect(tracker.size).toBe(3);
    expect(tracker.flush()).toBe(3);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0]).toEqual([
      { space: 's', replica: 'a', at: 200, cursor: 7 },
      { space: 's', replica: 'b', at: 120, cursor: 1 },
      { space: 't', replica: 'a', at: 130, cursor: 2 },
    ]);
    expect(tracker.flush()).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1); // nothing to write, no transaction
  });

  it('keeps the batch when the write fails, so the next flush retries it', () => {
    const store = new MemoryStore();
    const spy = vi.spyOn(store, 'recordPresence').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const tracker = new PresenceTracker(store);
    tracker.record('s', 'a', 1, 10);
    expect(() => tracker.flush()).toThrow('disk full');
    expect(tracker.size).toBe(1);
    expect(tracker.flush()).toBe(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(store.presence('s', 10)).toHaveLength(1);
  });

  it('flushes on a timer and on stop, reporting timer failures', () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    const onError = vi.fn();
    const tracker = new PresenceTracker(store, onError);
    tracker.start(1000);
    tracker.record('s', 'a', 1, 10);
    vi.advanceTimersByTime(999);
    expect(store.presence('s', 10)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(store.presence('s', 10)).toHaveLength(1);

    vi.spyOn(store, 'recordPresence').mockImplementationOnce(() => {
      throw new Error('boom');
    });
    tracker.record('s', 'b', 1, 20);
    vi.advanceTimersByTime(1000);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
    tracker.stop(); // retried on stop
    expect(store.presence('s', 10).map((p) => p.replica)).toEqual(['b', 'a']);
  });

  it('start(0) leaves flushing to the caller', () => {
    vi.useFakeTimers();
    const store = new MemoryStore();
    const tracker = new PresenceTracker(store);
    tracker.start(0);
    tracker.record('s', 'a', 1, 10);
    vi.advanceTimersByTime(60_000);
    expect(tracker.size).toBe(1);
  });
});
