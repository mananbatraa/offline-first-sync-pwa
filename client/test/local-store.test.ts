import { describe, expect, it } from 'vitest';
import { docValues, encodeHlc, type Op, type SyncResponse } from '@ofs/core';
import { LocalStore } from '../src/lib/local-store.ts';
import { openDevice } from './helpers.ts';

function response(partial: Partial<SyncResponse>): SyncResponse {
  return {
    protocol: 1,
    accepted: [],
    rejected: [],
    repairs: [],
    ops: [],
    cursor: 0,
    head: 0,
    serverTime: 0,
    ...partial,
  };
}

function remoteOp(replica: string, seq: number, wall: number, fields: Op['fields'], deps: Op['deps'] = {}): Op {
  return {
    id: `${replica}:${seq}`,
    replica,
    seq,
    hlc: encodeHlc({ wall, counter: 0, node: replica }),
    collection: 'tasks',
    docId: 't1',
    fields,
    deps: { ...deps, [replica]: seq - 1 },
  };
}

describe('LocalStore', () => {
  it('initializes meta once with a replica id', async () => {
    const s = await LocalStore.open('ls-init', () => 'dev1');
    expect(await s.meta()).toMatchObject({ replica: 'dev1', seq: 0, cursor: 0, vv: {}, lastSyncAt: null });
    s.close();
    const again = await LocalStore.open('ls-init', () => 'other');
    expect((await again.meta()).replica).toBe('dev1');
    again.close();
  });

  it('a write updates the doc, the outbox and the clock atomically', async () => {
    const s = await openDevice('dev1');
    const op = (await s.write('tasks', 't1', { title: 'milk' }, 1000))!;
    expect(op).toMatchObject({ id: 'dev1:1', seq: 1, deps: {}, fields: { title: 'milk' } });
    const op2 = (await s.write('tasks', 't1', { done: true }, 900))!; // clock went backwards
    expect(op2.deps).toEqual({ dev1: 1 });
    expect(op2.hlc > op.hlc).toBe(true);
    expect(docValues((await s.doc('tasks', 't1'))!)).toEqual({ title: 'milk', done: true });
    expect((await s.pending()).map((o) => o.id)).toEqual(['dev1:1', 'dev1:2']);
    expect(await s.pendingCount()).toBe(2);
    expect(await s.meta()).toMatchObject({ seq: 2, vv: { dev1: 2 } });
  });

  it('two tabs writing concurrently get contiguous sequence numbers', async () => {
    const tabA = await LocalStore.open('ls-tabs', () => 'dev1');
    const tabB = await LocalStore.open('ls-tabs', () => 'dev1');
    const ops = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? tabA : tabB).write('tasks', `t${i}`, { title: String(i) })),
    );
    expect(ops.map((o) => o!.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(new Set(ops.map((o) => o!.hlc)).size).toBe(20);
    expect(await tabB.pendingCount()).toBe(20);
    tabA.close();
    tabB.close();
  });

  it('applies a response: acks, remote ops, cursor, clock', async () => {
    const s = await openDevice('dev1');
    await s.write('tasks', 't1', { title: 'mine' }, 1000);
    const summary = await s.applyResponse(
      response({
        accepted: ['dev1:1'],
        ops: [{ pos: 2, op: remoteOp('dev2', 1, 5000, { done: true }) }],
        cursor: 2,
        head: 2,
      }),
      2000,
    );
    expect(summary).toMatchObject({ acked: 1, applied: 1, refused: 0, changed: true, conflicts: [] });
    expect(await s.pendingCount()).toBe(0);
    expect(docValues((await s.doc('tasks', 't1'))!)).toEqual({ title: 'mine', done: true });
    const meta = await s.meta();
    expect(meta).toMatchObject({ cursor: 2, vv: { dev1: 1, dev2: 1 }, lastSyncAt: 2000 });
    // The next local write orders after the remote one even though our clock is behind.
    const next = (await s.write('tasks', 't1', { title: 'later' }, 2000))!;
    expect(next.hlc > remoteOp('dev2', 1, 5000, {}).hlc).toBe(true);
    expect(next.deps).toEqual({ dev1: 1, dev2: 1 });
  });

  it('skips duplicates and never moves the cursor back', async () => {
    const s = await openDevice('dev1');
    const entry = { pos: 1, op: remoteOp('dev2', 1, 5000, { title: 'x' }) };
    await s.applyResponse(response({ ops: [entry], cursor: 5, head: 5 }));
    const again = await s.applyResponse(response({ ops: [entry], cursor: 1, head: 5 }));
    expect(again.applied).toBe(0);
    expect((await s.meta()).cursor).toBe(5);
  });

  it('records conflicts with what was overwritten', async () => {
    const s = await openDevice('dev1');
    await s.write('tasks', 't1', { title: 'mine' }, 1000);
    const summary = await s.applyResponse(
      response({ ops: [{ pos: 1, op: remoteOp('dev2', 1, 2000, { title: 'theirs' }) }], cursor: 1, head: 1 }),
    );
    expect(summary.conflicts).toHaveLength(1);
    const [c] = await s.conflicts();
    expect(c).toMatchObject({
      docId: 't1',
      field: 'title',
      kept: { value: 'theirs', replica: 'dev2' },
      discarded: { value: 'mine', replica: 'dev1' },
    });
    await s.dismissConflict(c!.key!);
    expect(await s.conflicts()).toEqual([]);
  });

  it('drops refused ops, records them and repairs the fields they wrote', async () => {
    const s = await openDevice('dev1');
    await s.write('tasks', 't1', { title: 'server knows this', priority: 'low' }, 1000);
    await s.applyResponse(response({ accepted: ['dev1:1'], cursor: 1, head: 1 }));
    const serverDoc = (await s.doc('tasks', 't1'))!;
    await s.write('tasks', 't1', { title: 'refused title', done: true }, 2000);
    const summary = await s.applyResponse(
      response({
        rejected: [{ id: 'dev1:2', reason: 'clock skew' }],
        repairs: [serverDoc],
        cursor: 1,
        head: 1,
      }),
    );
    expect(summary).toMatchObject({ refused: 1, acked: 0, changed: true });
    expect(await s.pendingCount()).toBe(0);
    // title restored from the server, done (never accepted anywhere) removed.
    expect(docValues((await s.doc('tasks', 't1'))!)).toEqual({ title: 'server knows this', priority: 'low' });
    expect(await s.rejections()).toEqual([
      expect.objectContaining({ reason: 'clock skew', op: expect.objectContaining({ id: 'dev1:2' }) }),
    ]);
  });

  it('keeps ops refused only for being out of order', async () => {
    const s = await openDevice('dev1');
    await s.write('tasks', 't1', { title: 'a' });
    const summary = await s.applyResponse(
      response({ rejected: [{ id: 'dev1:1', reason: 'out of order: expected seq 1' }] }),
    );
    expect(summary.refused).toBe(0);
    expect(await s.pendingCount()).toBe(1);
  });

  it('caps the stored conflict history', async () => {
    const s = await openDevice('dev1');
    for (let i = 1; i <= 210; i++) {
      await s.write('tasks', 't1', { title: `mine ${i}` }, i * 10);
      await s.applyResponse(
        response({
          accepted: [`dev1:${i}`],
          ops: [{ pos: i, op: remoteOp('dev2', i, i * 10 + 5, { title: `theirs ${i}` }) }],
          cursor: i,
          head: i,
        }),
        0,
      );
    }
    expect((await s.conflicts(1000)).length).toBe(200);
    expect((await s.conflicts(1))[0]!.kept.value).toBe('theirs 210');
  });
});
