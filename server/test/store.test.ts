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
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
