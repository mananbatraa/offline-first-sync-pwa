import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { docValues } from '@ofs/core';
import { MemoryStore } from '../src/memory-store.ts';
import { SqliteStore } from '../src/store.ts';
import type { OpStore, PushItem } from '../src/store-types.ts';
import { TestDevice } from './helpers.ts';

const asItems = (ops: ReturnType<TestDevice['write']>[]): PushItem[] => ops.map((op) => ({ kind: 'op', op }));

describe.each<[string, () => OpStore]>([
  ['SqliteStore', () => new SqliteStore(':memory:')],
  ['MemoryStore', () => new MemoryStore()],
])('%s (shared contract)', (_name, make) => {
  let store: OpStore;
  beforeEach(() => (store = make()));
  afterEach(() => store.close());

  it('appends ops, advances the head and materializes documents', () => {
    const d = new TestDevice('dev1');
    const r = store.push('s', 'dev1', asItems([d.write('t1', { title: 'a' }), d.write('t1', { done: true })]));
    expect(r).toMatchObject({ accepted: ['dev1:1', 'dev1:2'], rejected: [], appended: 2, duplicates: 0 });
    expect(store.head('s')).toBe(2);
    expect(store.replicaSeq('s', 'dev1')).toBe(2);
    expect(store.docs('s', 'tasks').map(docValues)).toEqual([{ title: 'a', done: true }]);
  });

  it('acknowledges duplicates again without re-appending (lost response, retry)', () => {
    const d = new TestDevice('dev1');
    const ops = [d.write('t1', { title: 'a' }), d.write('t1', { title: 'b' })];
    store.push('s', 'dev1', asItems(ops));
    const again = store.push('s', 'dev1', asItems([...ops, d.write('t1', { title: 'c' })]));
    expect(again).toMatchObject({ accepted: ['dev1:1', 'dev1:2', 'dev1:3'], appended: 1, duplicates: 2 });
    expect(store.head('s')).toBe(3);
  });

  it('refuses a different op reusing an accepted sequence number', () => {
    const d = new TestDevice('dev1');
    const op = d.write('t1', { title: 'a' });
    store.push('s', 'dev1', asItems([op]));
    const r = store.push('s', 'dev1', asItems([{ ...op, fields: { title: 'evil' } }]));
    expect(r.accepted).toEqual([]);
    expect(r.rejected[0]!.reason).toMatch(/different operation/);
  });

  it('keeps access keys per space, by hash, oldest first', () => {
    expect(store.isPrivate('s')).toBe(false);
    const owner = { id: 'k1', role: 'owner', label: 'Anna', createdAt: 1 } as const;
    const viewer = { id: 'k2', role: 'viewer', label: '', createdAt: 2 } as const;
    store.addKey('s', 'hash-2', viewer);
    store.addKey('s', 'hash-1', owner);
    expect(store.isPrivate('s')).toBe(true);
    expect(store.isPrivate('other')).toBe(false);
    expect(store.findKey('s', 'hash-1')).toEqual(owner);
    expect(store.findKey('other', 'hash-1')).toBeNull();
    expect(store.keys('s')).toEqual([owner, viewer]);
    expect(store.removeKey('other', 'k2')).toBe(false);
    expect(store.removeKey('s', 'k2')).toBe(true);
    expect(store.removeKey('s', 'k2')).toBe(false);
    expect(store.keys('s')).toEqual([owner]);
  });

  it('refuses a gap without consuming the sequence number', () => {
    const d = new TestDevice('dev1');
    const first = d.write('t1', { title: 'a' });
    const second = d.write('t1', { title: 'b' });
    const r = store.push('s', 'dev1', asItems([second]));
    expect(r.rejected).toEqual([{ id: 'dev1:2', reason: 'out of order: expected seq 1' }]);
    expect(store.replicaSeq('s', 'dev1')).toBe(0);
    expect(store.push('s', 'dev1', asItems([first, second])).accepted).toEqual(['dev1:1', 'dev1:2']);
  });

  it('a refusal uses up the sequence number, is remembered, and returns a repair', () => {
    const d = new TestDevice('dev1');
    const good = d.write('t1', { title: 'kept' });
    const bad = d.write('t1', { title: 'bad' });
    const after = d.write('t1', { done: true });
    const items: PushItem[] = [
      { kind: 'op', op: good },
      { kind: 'refuse', refusal: { replica: 'dev1', seq: 2, id: bad.id, reason: 'nope', raw: bad } },
      { kind: 'op', op: after },
    ];
    const r = store.push('s', 'dev1', items);
    expect(r.accepted).toEqual(['dev1:1', 'dev1:3']);
    expect(r.rejected).toEqual([{ id: 'dev1:2', reason: 'nope' }]);
    expect(r.repairs.map(docValues)).toEqual([{ title: 'kept', done: true }]);
    // Retrying reports the same decision.
    expect(store.push('s', 'dev1', [{ kind: 'op', op: bad }]).rejected).toEqual([{ id: 'dev1:2', reason: 'nope' }]);
    expect(store.stats().rejected).toBe(1);
  });

  it('keeps spaces independent', () => {
    const d = new TestDevice('dev1');
    store.push('a', 'dev1', asItems([d.write('t1', { title: 'in a' })]));
    expect(store.head('b')).toBe(0);
    expect(store.since('b', 0, null, 10)).toEqual([]);
    expect(store.docs('b', 'tasks')).toEqual([]);
    expect(store.replicaSeq('b', 'dev1')).toBe(0);
  });

  it('since() pages in log order and can skip the caller`s own ops', () => {
    const a = new TestDevice('a');
    const b = new TestDevice('b');
    store.push('s', 'a', asItems([a.write('t1', { title: '1' })]));
    store.push('s', 'b', asItems([b.write('t2', { title: '2' })]));
    store.push('s', 'a', asItems([a.write('t3', { title: '3' })]));
    expect(store.since('s', 0, null, 10).map((e) => [e.pos, e.op.id])).toEqual([
      [1, 'a:1'],
      [2, 'b:1'],
      [3, 'a:2'],
    ]);
    expect(store.since('s', 0, 'a', 10).map((e) => e.op.id)).toEqual(['b:1']);
    expect(store.since('s', 1, null, 1).map((e) => e.op.id)).toEqual(['b:1']);
  });

  it('rolls back the whole push if anything fails', () => {
    const d = new TestDevice('dev1');
    const ok = d.write('t1', { title: 'a' });
    const unserializable = { ...d.write('t1', { title: 'b' }), fields: { title: 1n } } as unknown as typeof ok;
    expect(() => store.push('s', 'dev1', asItems([ok, unserializable]))).toThrow(/BigInt/);
    expect(store.head('s')).toBe(0);
    expect(store.replicaSeq('s', 'dev1')).toBe(0);
    expect(store.docs('s', 'tasks')).toEqual([]);
    expect(store.push('s', 'dev1', asItems([ok])).accepted).toEqual(['dev1:1']);
  });

  describe('compaction', () => {
    function seed(): { a: TestDevice; b: TestDevice } {
      const a = new TestDevice('a');
      const b = new TestDevice('b');
      store.push('s', 'a', asItems([a.write('t1', { title: 'one' }), a.write('t2', { title: 'two' })]));
      store.push('s', 'b', asItems([b.write('t1', { done: true })]));
      store.push('s', 'a', asItems([a.write('t1', { title: 'one!' })]));
      return { a, b };
    }

    it('folds the prefix into the snapshot, deletes it, and keeps the head', () => {
      seed();
      const r = store.compact('s', 3);
      expect(r).toEqual({ space: 's', at: 3, folded: 3, docs: 2 });
      expect(store.compactedAt('s')).toBe(3);
      expect(store.head('s')).toBe(4);
      expect(store.since('s', 0, null, 10).map((e) => e.op.id)).toEqual(['a:3']);
      const page = store.snapshotPage('s', null, 10);
      expect(page).toMatchObject({ at: 3, vv: { a: 2, b: 1 }, next: null });
      expect(page.docs.map((d) => [d.id, docValues(d)])).toEqual([
        ['t1', { title: 'one', done: true }],
        ['t2', { title: 'two' }],
      ]);
      // The materialized docs are untouched (they include op 4).
      expect(store.docs('s', 'tasks').map(docValues)[0]).toEqual({ title: 'one!', done: true });
      expect(store.stats()).toMatchObject({ ops: 1, compacted: 3 });
    });

    it('compacts incrementally and never moves backwards', () => {
      seed();
      store.compact('s', 2);
      expect(store.compact('s', 1)).toMatchObject({ at: 2, folded: 0 });
      expect(store.compact('s', 99)).toMatchObject({ at: 4, folded: 2 });
      expect(store.head('s')).toBe(4);
      expect(store.since('s', 0, null, 10)).toEqual([]);
      const page = store.snapshotPage('s', null, 10);
      expect(page.vv).toEqual({ a: 3, b: 1 });
      expect(page.docs.map(docValues)).toEqual([{ title: 'one!', done: true }, { title: 'two' }]);
      // New ops go after the snapshot.
      const c = new TestDevice('c');
      store.push('s', 'c', asItems([c.write('t3', { title: 'three' })]));
      expect(store.head('s')).toBeGreaterThan(4);
      expect(store.stats().head).toBeGreaterThan(4);
    });

    it('still acknowledges a retried push of a folded operation', () => {
      const d = new TestDevice('dev1');
      const ops = [d.write('t1', { title: 'a' }), d.write('t1', { title: 'b' })];
      store.push('s', 'dev1', asItems(ops));
      store.compact('s', store.head('s'));
      const again = store.push('s', 'dev1', asItems([...ops, d.write('t1', { title: 'c' })]));
      expect(again).toMatchObject({ accepted: ['dev1:1', 'dev1:2', 'dev1:3'], appended: 1, duplicates: 2 });
    });

    it('pages the snapshot by (collection, id)', () => {
      const d = new TestDevice('d');
      store.push('s', 'd', asItems(['t3', 't1', 't5', 't2', 't4'].map((id) => d.write(id, { title: id }))));
      store.compact('s', store.head('s'));
      const ids: string[] = [];
      let after: string | null = null;
      for (let i = 0; i < 10; i++) {
        const page = store.snapshotPage('s', after, 2);
        ids.push(...page.docs.map((doc) => doc.id));
        if (page.next === null) break;
        after = page.next;
      }
      expect(ids).toEqual(['t1', 't2', 't3', 't4', 't5']);
      // An unreadable key starts from the beginning.
      expect(store.snapshotPage('s', 'garbage', 2).docs.map((doc) => doc.id)).toEqual(['t1', 't2']);
    });

    it('lists spaces and finds the cut-off for a retention window', () => {
      seed();
      store.push('other', 'a', asItems([new TestDevice('a').write('x', { title: 'x' })]));
      expect(store.positionBefore('s', 1)).toBe(3);
      expect(store.positionBefore('s', 4)).toBeNull();
      store.compact('s', 3);
      expect(store.spaces()).toEqual([
        { space: 'other', ops: 1, head: 5, compactedAt: 0 },
        { space: 's', ops: 1, head: 4, compactedAt: 3 },
      ]);
    });

    it('an empty space has an empty snapshot', () => {
      expect(store.compact('none', 10)).toEqual({ space: 'none', at: 0, folded: 0, docs: 0 });
      expect(store.snapshotPage('none', null, 10)).toEqual({ at: 0, vv: {}, docs: [], next: null });
    });
  });
});

describe('SqliteStore', () => {
  it('persists across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ofs-store-'));
    try {
      const path = join(dir, 'sync.db');
      const d = new TestDevice('dev1');
      const s1 = new SqliteStore(path);
      s1.push('s', 'dev1', asItems([d.write('t1', { title: 'durable' })]));
      s1.close();
      const s2 = new SqliteStore(path);
      expect(s2.head('s')).toBe(1);
      expect(s2.replicaSeq('s', 'dev1')).toBe(1);
      expect(s2.docs('s', 'tasks').map(docValues)).toEqual([{ title: 'durable' }]);
      s2.compact('s', 1);
      s2.close();
      const s3 = new SqliteStore(path);
      expect(s3.head('s')).toBe(1);
      expect(s3.compactedAt('s')).toBe(1);
      expect(s3.snapshotPage('s', null, 10).docs.map(docValues)).toEqual([{ title: 'durable' }]);
      s3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
