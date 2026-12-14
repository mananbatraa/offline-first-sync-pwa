import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { docValues } from '@ofs/core';
import { SqliteStore } from '../src/store.ts';
import { BadRequestError, SyncService } from '../src/sync-service.ts';
import { TestDevice } from './helpers.ts';

const NOW = 1_800_000_000_000;

describe('SyncService', () => {
  let store: SqliteStore;
  let service: SyncService;
  beforeEach(() => {
    store = new SqliteStore(':memory:');
    service = new SyncService(store, { maxClockSkewMs: 60_000, now: () => NOW });
  });
  afterEach(() => store.close());

  it('pushes and pulls between two devices', () => {
    const a = new TestDevice('a', () => NOW);
    const b = new TestDevice('b', () => NOW);
    const r1 = service.sync(a.request([a.write('t1', { title: 'from a' })]));
    expect(r1.response).toMatchObject({ accepted: ['a:1'], ops: [], cursor: 1, head: 1 });

    const r2 = service.sync(b.request([b.write('t2', { title: 'from b' })]));
    expect(r2.response.accepted).toEqual(['b:1']);
    expect(r2.response.ops.map((e) => e.op.id)).toEqual(['a:1']);
    expect(r2.response.cursor).toBe(2);

    const r3 = service.sync(a.request([], r1.response.cursor));
    expect(r3.response.ops.map((e) => e.op.id)).toEqual(['b:1']);
    expect(r3.response.cursor).toBe(2);
    expect(r3.response.serverTime).toBe(NOW);
  });

  it('pages pulls with limit', () => {
    const a = new TestDevice('a', () => NOW);
    service.sync(a.request([1, 2, 3, 4, 5].map((i) => a.write(`t${i}`, { title: String(i) }))));
    const b = new TestDevice('b');
    const p1 = service.sync(b.request([], 0, { limit: 2 })).response;
    expect(p1.ops.map((e) => e.pos)).toEqual([1, 2]);
    expect(p1.cursor).toBe(2);
    expect(p1.head).toBe(5);
    const p2 = service.sync(b.request([], p1.cursor, { limit: 2 })).response;
    const p3 = service.sync(b.request([], p2.cursor, { limit: 2 })).response;
    expect(p3.ops.map((e) => e.pos)).toEqual([5]);
    expect(p3.cursor).toBe(5);
  });

  it('rejects malformed envelopes as bad requests', () => {
    expect(() => service.sync({ nope: 1 })).toThrow(BadRequestError);
    const a = new TestDevice('a', () => NOW);
    const op1 = a.write('t1', { title: 'x' });
    a.write('t1', { title: 'skipped' });
    const op3 = a.write('t1', { title: 'y' });
    expect(() => service.sync(a.request([op1, op3]))).toThrow(/contiguous/);
  });

  it('refuses an invalid op on its own and keeps the replica unblocked', () => {
    const a = new TestDevice('a', () => NOW);
    const good = a.write('t1', { title: 'ok', done: false });
    const bad = a.write('t1', { done: 'very' });
    const next = a.write('t1', { done: true });
    const res = service.sync(a.request([good, bad, next])).response;
    expect(res.accepted).toEqual(['a:1', 'a:3']);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]).toMatchObject({ id: 'a:2' });
    expect(res.rejected[0]!.reason).toMatch(/done must be a boolean/);
    expect(res.repairs.map(docValues)).toEqual([{ title: 'ok', done: true }]);
  });

  it('lets a device name only itself', () => {
    const a = new TestDevice('a', () => NOW);
    const own = a.write('a', { name: 'Work laptop' }, 'devices');
    const other = a.write('b', { name: 'Not mine' }, 'devices');
    const res = service.sync(a.request([own, other])).response;
    expect(res.accepted).toEqual(['a:1']);
    expect(res.rejected).toEqual([{ id: 'a:2', reason: expect.stringMatching(/a device may only name itself/) }]);
    expect(store.docs('default', 'devices').map((d) => [d.id, docValues(d)])).toEqual([['a', { name: 'Work laptop' }]]);
  });

  it('refuses ops from a clock too far in the future', () => {
    const a = new TestDevice('a', () => NOW + 10 * 60_000);
    const res = service.sync(a.request([a.write('t1', { title: 'from the future' })])).response;
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]!.reason).toMatch(/clock skew: timestamp is 600 s ahead/);
    expect(store.head('default')).toBe(0);
  });

  it('tolerates skew within the limit', () => {
    const a = new TestDevice('a', () => NOW + 30_000);
    expect(service.sync(a.request([a.write('t1', { title: 'slightly ahead' })])).response.accepted).toEqual(['a:1']);
  });

  it('uses the request space', () => {
    const a = new TestDevice('a', () => NOW);
    service.sync(a.request([a.write('t1', { title: 'x' })], 0, { space: 'team-1' }));
    expect(store.head('team-1')).toBe(1);
    expect(store.head('default')).toBe(0);
  });

  describe('after log compaction', () => {
    it('sends the snapshot in pages to a cursor behind it, then resumes the log', () => {
      const a = new TestDevice('a', () => NOW);
      const writes = Array.from({ length: 600 }, (_, i) =>
        a.write(`t${String(i).padStart(3, '0')}`, { title: `#${i}` }),
      );
      service.sync(a.request(writes.slice(0, 500)));
      service.sync(a.request(writes.slice(500)));
      store.compact('default', 590);
      const late = a.write('t999', { title: 'late' });
      service.sync(a.request([late], 600));

      const b = new TestDevice('b', () => NOW);
      const p1 = service.sync(b.request([])).response;
      expect(p1.ops).toEqual([]);
      expect(p1.snapshot).toMatchObject({ at: 590, vv: { a: 590 } });
      expect(p1.snapshot!.docs).toHaveLength(500);
      expect(p1.snapshot!.next).not.toBeNull();
      expect(p1.cursor).toBe(0); // not done yet
      expect(p1.cursor < p1.head).toBe(true);

      const p2 = service.sync(b.request([], p1.cursor, { snapshot: { at: 590, after: p1.snapshot!.next } })).response;
      expect(p2.snapshot!.docs).toHaveLength(90);
      expect(p2.snapshot!.next).toBeNull();
      expect(p2.cursor).toBe(590);

      const p3 = service.sync(b.request([], p2.cursor)).response;
      expect(p3.snapshot).toBeUndefined();
      expect(p3.ops.map((e) => e.op.id)).toEqual(Array.from({ length: 11 }, (_, i) => `a:${591 + i}`));
      expect(p3.cursor).toBe(p3.head);
    });

    it('restarts a snapshot read when the server compacted again meanwhile', () => {
      const a = new TestDevice('a', () => NOW);
      service.sync(a.request([a.write('t1', { title: '1' }), a.write('t2', { title: '2' })]));
      store.compact('default', 1);
      service.sync(a.request([a.write('t3', { title: '3' })], 2));
      store.compact('default', 3);
      const b = new TestDevice('b', () => NOW);
      const r = service.sync(b.request([], 0, { snapshot: { at: 1, after: '["tasks","t1"]' } })).response;
      expect(r.snapshot!.at).toBe(3);
      expect(r.snapshot!.docs.map((d) => d.id)).toEqual(['t1', 't2', 't3']);
      expect(r.cursor).toBe(3);
    });

    it('a cursor at or after the snapshot pulls operations as usual', () => {
      const a = new TestDevice('a', () => NOW);
      service.sync(a.request([a.write('t1', { title: '1' }), a.write('t2', { title: '2' })]));
      store.compact('default', 2);
      const b = new TestDevice('b', () => NOW);
      expect(service.sync(b.request([], 2)).response).toMatchObject({ ops: [], cursor: 2, head: 2 });
      expect(service.sync(b.request([], 2)).response.snapshot).toBeUndefined();
    });

    it('still accepts the caller`s push in the same request', () => {
      const a = new TestDevice('a', () => NOW);
      service.sync(a.request([a.write('t1', { title: '1' })]));
      store.compact('default', 1);
      const b = new TestDevice('b', () => NOW);
      const out = service.sync(b.request([b.write('t2', { title: 'b' })]));
      expect(out.response.accepted).toEqual(['b:1']);
      expect(out.response.snapshot!.docs.map(docValues)).toEqual([{ title: '1' }]);
      expect(out.snapshotDocs).toBe(1);
      expect(out.appended).toBe(1);
    });

    it('rejects a malformed snapshot continuation', () => {
      const b = new TestDevice('b', () => NOW);
      expect(() => service.sync(b.request([], 0, { snapshot: { at: -1, after: 'x' } }))).toThrow(BadRequestError);
      expect(() => service.sync(b.request([], 0, { snapshot: { at: 1, after: '' } }))).toThrow(BadRequestError);
    });
  });
});
