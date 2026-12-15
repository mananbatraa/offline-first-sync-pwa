import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { docValues, toTask } from '@ofs/core';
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

  it('merges offline edits to the same notes: both devices keep both edits, no conflict', async () => {
    const laptop = await openDevice('laptop');
    const phone = await openDevice('phone');
    await laptop.write('tasks', 't1', { title: 'chores', notes: 'Call the plumber. Pay rent.' }, 1000);
    await engineFor(laptop, server).sync();
    await engineFor(phone, server).sync();

    await laptop.write('tasks', 't1', { notes: 'Call the plumber at 9. Pay rent.' }, 2000);
    const phoneOp = await phone.write('tasks', 't1', { notes: 'Call the plumber. Pay rent by Friday.' }, 3000);
    // Only the edit travels: " by Friday" after the character before it, not the whole text.
    expect(phoneOp!.fields.notes).toEqual({ ins: [{ a: [expect.any(String), 25], s: ' by Friday' }] });
    const results = [];
    for (const dev of [laptop, phone, laptop]) results.push(await engineFor(dev, server).sync());
    expect(results.flatMap((r) => r.conflicts)).toEqual([]);
    const expected = { t1: { title: 'chores', notes: 'Call the plumber at 9. Pay rent by Friday.' } };
    expect(await values(laptop)).toEqual(expected);
    expect(await values(phone)).toEqual(expected);
    expect(server.store.docs('default', 'tasks').map(docValues)).toEqual([expected.t1]);
  });

  it('writing notes that did not change records nothing', async () => {
    const dev = await openDevice('dev');
    await dev.write('tasks', 't1', { title: 'a', notes: 'same' });
    expect(await dev.write('tasks', 't1', { notes: 'same' })).toBeNull();
    expect(await dev.write('tasks', 't1', { notes: 'same', done: true })).toMatchObject({ fields: { done: true } });
    expect(await dev.pendingCount()).toBe(2);
  });

  it('a refused write takes its notes edit back, and a later edit that built on it still converges', async () => {
    const laptop = await openDevice('laptop');
    await laptop.write('tasks', 't1', { title: 'chores', notes: 'rent' });
    await engineFor(laptop, server).sync();
    // Refused as a whole (title too long), so its " and gas" never reaches the server...
    await laptop.write('tasks', 't1', { title: 'x'.repeat(500), notes: 'rent and gas' });
    // ...and this edit, made on top of it, names one of its characters as its position.
    await laptop.write('tasks', 't1', { notes: 'rent and gas!' });
    const summary = await engineFor(laptop, server).sync();
    expect(summary.rejected).toBe(1);
    const phone = await openDevice('phone');
    await engineFor(phone, server).sync();
    const server1 = server.store.docs('default', 'tasks').map(docValues)[0];
    expect(server1).toEqual({ title: 'chores', notes: '!rent' });
    expect(await values(laptop)).toEqual({ t1: server1 });
    expect(await values(phone)).toEqual({ t1: server1 });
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
              field: fc.constantFrom('title', 'done', 'priority', 'notes'),
              n: fc.nat(5),
            }),
            fc.record({ kind: fc.constant('sync' as const), dev: fc.nat(2) }),
            fc.record({ kind: fc.constant('compact' as const), dev: fc.nat(2) }),
          ),
          { maxLength: 30 },
        ),
        async (actions) => {
          const srv = testServer();
          const devices = await Promise.all(['d0', 'd1', 'd2'].map((n) => openDevice(n)));
          try {
            for (const a of actions) {
              const dev = devices[a.dev]!;
              if (a.kind === 'sync') await engineFor(dev, srv).sync();
              else if (a.kind === 'compact') srv.store.compact('default', srv.store.head('default'));
              else if (a.field === 'notes') {
                // Collaborative text: insert at a position, sometimes deleting a character.
                const doc = await dev.doc('tasks', a.task);
                const text = doc ? toTask(a.task, docValues(doc)).notes : '';
                const at = a.n % (text.length + 1);
                await dev.write('tasks', a.task, {
                  notes: text.slice(0, at) + `${a.dev}${a.n}` + text.slice(at + (a.n % 2)),
                });
              } else {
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

  describe('after the server compacts its log', () => {
    it('a new device bootstraps from the snapshot in pages, then pulls the rest', async () => {
      const laptop = await openDevice('laptop');
      for (let i = 0; i < 520; i++) {
        await laptop.write('tasks', `t${String(i).padStart(3, '0')}`, { title: `task ${i}` }, 1000 + i);
      }
      await engineFor(laptop, server, 'default', 500).sync();
      server.store.compact('default', server.store.head('default'));
      await laptop.write('tasks', 't000', { done: true }, 5000);
      await engineFor(laptop, server).sync();

      const phone = await openDevice('phone');
      const before = server.requests;
      const summary = await engineFor(phone, server).sync();
      expect(server.requests - before).toBe(3); // two snapshot pages, then the log
      expect(summary.pulled).toBe(521); // 520 snapshot docs + 1 op
      expect(summary.conflicts).toEqual([]);
      const tasks = await values(phone);
      expect(Object.keys(tasks)).toHaveLength(520);
      expect(tasks.t000).toEqual({ title: 'task 0', done: true });
      const meta = await phone.meta();
      expect(meta.snapshot).toBeUndefined();
      expect(meta.vv).toEqual({ laptop: 521 });
      expect(meta.cursor).toBe(server.store.head('default'));

      // Its next edit causes no conflict on the laptop (deps cover the snapshot).
      await phone.write('tasks', 't001', { title: 'edited on phone' });
      await engineFor(phone, server).sync();
      const back = await engineFor(laptop, server).sync();
      expect(back.conflicts).toEqual([]);
      expect((await values(laptop)).t001).toEqual({ title: 'edited on phone' });
    });

    it('resumes an interrupted snapshot download where it stopped', async () => {
      const laptop = await openDevice('laptop');
      for (let i = 0; i < 700; i++) await laptop.write('tasks', `t${i}`, { title: `${i}` }, 1000 + i);
      await engineFor(laptop, server, 'default', 500).sync();
      server.store.compact('default', server.store.head('default'));

      const phone = await openDevice('phone');
      server.dropResponses = 0;
      // Let the first page through, then cut the network.
      const transport = server.transport();
      let calls = 0;
      const flaky = {
        sync: async (req: Parameters<typeof transport.sync>[0]) => {
          if (++calls > 1) throw new TypeError('Failed to fetch');
          return transport.sync(req);
        },
      };
      const { SyncEngine } = await import('../src/lib/sync-engine.ts');
      await expect(new SyncEngine(phone, flaky, { space: 'default' }).sync()).rejects.toThrow(/fetch/);
      const meta = await phone.meta();
      expect(meta.snapshot).toMatchObject({ at: server.store.compactedAt('default') });
      expect(meta.cursor).toBe(0);
      expect(Object.keys(await values(phone))).toHaveLength(500);

      const rest = await engineFor(phone, server).sync();
      expect(rest.pulled).toBe(200);
      expect(Object.keys(await values(phone))).toHaveLength(700);
      expect((await phone.meta()).snapshot).toBeUndefined();
    });

    it('a device that was offline past the snapshot keeps its pending edits and converges', async () => {
      const laptop = await openDevice('laptop');
      const phone = await openDevice('phone');
      await laptop.write('tasks', 't1', { title: 'milk', done: false }, 1000);
      await engineFor(laptop, server).sync();
      await engineFor(phone, server).sync();

      // Phone goes offline and edits; meanwhile the laptop edits the same task and the server compacts.
      await phone.write('tasks', 't1', { title: 'phone title' }, 2000);
      await phone.write('tasks', 't2', { title: 'new on phone' }, 2001);
      await laptop.write('tasks', 't1', { title: 'laptop title', done: true }, 3000);
      await engineFor(laptop, server).sync();
      server.store.compact('default', server.store.head('default'));

      const p = await engineFor(phone, server).sync();
      expect(p.pushed).toBe(2);
      // Concurrent titles: the larger HLC wins and the overwrite is reported once.
      expect(p.conflicts).toHaveLength(1);
      const [c] = p.conflicts;
      expect(c).toMatchObject({ docId: 't1', field: 'title' });
      expect([c!.kept.value, c!.discarded.value].sort()).toEqual(['laptop title', 'phone title']);
      await engineFor(laptop, server).sync();
      const expected = { t1: { title: c!.kept.value, done: true }, t2: { title: 'new on phone' } };
      expect(await values(phone)).toEqual(expected);
      expect(await values(laptop)).toEqual(expected);
      expect(Object.fromEntries(server.store.docs('default', 'tasks').map((d) => [d.id, docValues(d)]))).toEqual(
        expected,
      );
    });
  });
});
