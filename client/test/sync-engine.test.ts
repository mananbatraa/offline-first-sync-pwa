import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { docValues } from '@ofs/core';
import type { LocalStore } from '../src/lib/local-store.ts';
import { listTasks } from '../src/lib/tasks.ts';
import { engineFor, openDevice, testServer, type TestServer } from './helpers.ts';

async function values(store: LocalStore) {
  return Object.fromEntries((await store.docs('tasks')).map((d) => [d.id, docValues(d)]));
}

describe('SyncEngine against the real sync service', () => {
  let server: TestServer;
  beforeEach(() => (server = testServer()));
  afterEach(() => server.close());

  it('propagates writes between two devices', async () => {
    const laptop = await openDevice('laptop');
    const phone = await openDevice('phone');
    await laptop.write('tasks', 't1', { title: 'buy milk', done: false });
    const s1 = await engineFor(laptop, server).sync();
    expect(s1).toMatchObject({ pushed: 1, pulled: 0, rounds: 1 });
    const s2 = await engineFor(phone, server).sync();
    expect(s2).toMatchObject({ pushed: 0, pulled: 1, changed: true });
    expect(await values(phone)).toEqual({ t1: { title: 'buy milk', done: false } });
  });

  it('merges offline edits: different fields both survive, same field reports a conflict', async () => {
    const laptop = await openDevice('laptop');
    const phone = await openDevice('phone');
    await laptop.write('tasks', 't1', { title: 'milk', done: false, priority: 'normal' }, 1000);
    await engineFor(laptop, server).sync();
    await engineFor(phone, server).sync();

    // Both go offline and edit.
    await laptop.write('tasks', 't1', { title: 'oat milk' }, 2000);
    await laptop.write('tasks', 't1', { priority: 'high' }, 2001);
    await phone.write('tasks', 't1', { title: 'soy milk' }, 3000);
    await phone.write('tasks', 't1', { done: true }, 3001);

    const a = await engineFor(laptop, server).sync();
    const b = await engineFor(phone, server).sync();
    const c = await engineFor(laptop, server).sync();
    expect(a.conflicts).toEqual([]);
    expect(b.conflicts).toHaveLength(1); // phone sees laptop's older title and keeps its own
    expect(c.conflicts).toHaveLength(1); // laptop sees phone's newer title replace its own
    const expected = { t1: { title: 'soy milk', done: true, priority: 'high' } };
    expect(await values(laptop)).toEqual(expected);
    expect(await values(phone)).toEqual(expected);
    expect(server.store.docs('default', 'tasks').map(docValues)).toEqual([expected.t1]);
  });

  it('survives a lost response: the retry is acknowledged without duplicates', async () => {
    const dev = await openDevice('dev');
    await dev.write('tasks', 't1', { title: 'once' });
    server.dropResponses = 1;
    await expect(engineFor(dev, server).sync()).rejects.toThrow(/network error/);
    expect(await dev.pendingCount()).toBe(1);
    const retry = await engineFor(dev, server).sync();
    expect(retry.pushed).toBe(1);
    expect(await dev.pendingCount()).toBe(0);
    expect(server.store.head('default')).toBe(1);
  });

  it('keeps the outbox while the network is down', async () => {
    const dev = await openDevice('dev');
    await dev.write('tasks', 't1', { title: 'queued' });
    server.offline = true;
    await expect(engineFor(dev, server).sync()).rejects.toThrow();
    expect(await dev.pendingCount()).toBe(1);
    server.offline = false;
    await engineFor(dev, server).sync();
    expect(await dev.pendingCount()).toBe(0);
  });

  it('pushes and pulls in batches until caught up', async () => {
    const writer = await openDevice('writer');
    for (let i = 0; i < 45; i++) await writer.write('tasks', `t${i}`, { title: `task ${i}` });
    const push = await engineFor(writer, server, 'default', 10).sync();
    expect(push).toMatchObject({ pushed: 45, rounds: 5 });
    const reader = await openDevice('reader');
    const pull = await engineFor(reader, server, 'default', 10).sync();
    expect(pull.pulled).toBe(45);
    expect(await reader.docs('tasks')).toHaveLength(45);
  });

  it('isolates spaces', async () => {
    const a = await openDevice('a');
    const b = await openDevice('b');
    await a.write('tasks', 't1', { title: 'team one' });
    await engineFor(a, server, 'team-1').sync();
    await engineFor(b, server, 'team-2').sync();
    expect(await b.docs('tasks')).toEqual([]);
  });

  it('repairs local state when the server refuses a write', async () => {
    const future = Date.now() + 3600_000;
    const dev = await openDevice('dev');
    await dev.write('tasks', 't1', { title: 'fine', done: false });
    await engineFor(dev, server).sync();
    await dev.write('tasks', 't1', { title: 'from a broken clock' }, future);
    await dev.write('tasks', 't1', { done: true }, future + 1);
    const summary = await engineFor(dev, server).sync();
    expect(summary.rejected).toBe(2);
    expect(await values(dev)).toEqual({ t1: { title: 'fine', done: false } });
    expect(await dev.rejections()).toHaveLength(2);
  });

  it('converges for random offline/online interleavings of three devices', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant('write' as const),
              dev: fc.nat(2),
              task: fc.constantFrom('t1', 't2', 't3'),
              field: fc.constantFrom('title', 'done', 'priority'),
              n: fc.nat(5),
            }),
            fc.record({ kind: fc.constant('sync' as const), dev: fc.nat(2) }),
          ),
          { maxLength: 25 },
        ),
        async (actions) => {
          const srv = testServer();
          const devices = await Promise.all(['d0', 'd1', 'd2'].map((n) => openDevice(n)));
          try {
            for (const a of actions) {
              const dev = devices[a.dev]!;
              if (a.kind === 'sync') await engineFor(dev, srv).sync();
              else {
                const value =
                  a.field === 'title'
                    ? `v${a.n}`
                    : a.field === 'done'
                      ? a.n % 2 === 0
                      : (['low', 'normal', 'high'] as const)[a.n % 3]!;
                await dev.write('tasks', a.task, { [a.field]: value });
              }
            }
            for (let round = 0; round < 2; round++) for (const d of devices) await engineFor(d, srv).sync();
            const expected = await values(devices[0]!);
            for (const d of devices.slice(1)) expect(await values(d)).toEqual(expected);
            expect(Object.fromEntries(srv.store.docs('default', 'tasks').map((d) => [d.id, docValues(d)]))).toEqual(
              expected,
            );
            expect(await listTasks(devices[1]!)).toEqual(await listTasks(devices[2]!));
          } finally {
            devices.forEach((d) => d.close());
            srv.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
