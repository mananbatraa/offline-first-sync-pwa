import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { parseDevicesResponse, type ServerMessage, type SyncResponse } from '@ofs/core';
import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { SqliteStore } from '../src/store.ts';
import { TestDevice } from './helpers.ts';

let staticDir: string;
beforeAll(() => {
  staticDir = mkdtempSync(join(tmpdir(), 'ofs-static-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><div id="root"></div>');
  writeFileSync(join(staticDir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  mkdirSync(join(staticDir, 'assets'));
  writeFileSync(join(staticDir, 'assets', 'app-abc123.js'), 'console.log(1)');
  writeFileSync(join(staticDir, '..', 'secret.txt'), 'top secret');
});
afterAll(() => {
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(join(staticDir, '..', 'secret.txt'), { force: true });
});

describe('HTTP app', () => {
  let app: App;
  let store: SqliteStore;
  let base: string;

  beforeEach(async () => {
    store = new SqliteStore(':memory:');
    const config = loadConfig({ PORT: '0', STATIC_DIR: staticDir, MAX_BODY_BYTES: '4096', WS_HEARTBEAT_MS: '1000' });
    app = createApp(config, store);
    const addr = await app.listen();
    base = `http://127.0.0.1:${addr.port}`;
  });
  afterEach(async () => {
    await app.close();
    store.close();
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('serves health and metrics', async () => {
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ status: 'ok' });
    const d = new TestDevice('dev1');
    await post(d.request([d.write('t1', { title: 'x' })]));
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain('ofs_ops_appended_total 1');
    expect(text).toContain('ofs_sync_requests_total{result="ok"} 1');
    expect(text).toContain('ofs_log_entries 1');
    expect(text).toMatch(/ofs_sync_request_duration_seconds_count 1/);
  });

  it('round-trips a sync and exposes materialized docs', async () => {
    const d = new TestDevice('dev1');
    const res = await post(d.request([d.write('t1', { title: 'milk', done: false }), d.write('t1', { done: true })]));
    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncResponse;
    expect(body.accepted).toEqual(['dev1:1', 'dev1:2']);
    const docs = (await (await fetch(`${base}/api/docs?collection=tasks`)).json()) as {
      docs: { id: string; values: unknown }[];
      head: number;
    };
    expect(docs.head).toBe(2);
    expect(docs.docs).toEqual([expect.objectContaining({ id: 't1', values: { title: 'milk', done: true } })]);
  });

  it.each([
    ['invalid JSON', '{not json', {}, 400],
    ['wrong content type', '{}', { 'content-type': 'text/plain' }, 415],
    ['schema violation', { protocol: 1 }, {}, 400],
    ['oversized body', JSON.stringify({ pad: 'x'.repeat(5000) }), {}, 413],
  ] as const)('rejects %s', async (_name, body, headers, status) => {
    const res = await post(body, headers);
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: string }).error).toBeTruthy();
  });

  it('rejects other methods and unknown API paths', async () => {
    expect((await fetch(`${base}/api/sync`)).status).toBe(405);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`, { method: 'DELETE' })).status).toBe(405);
    expect((await fetch(`${base}/api/docs?space=Not%20Valid`)).status).toBe(400);
  });

  it('serves the app shell with caching rules and SPA fallback', async () => {
    const index = await fetch(`${base}/`);
    expect(index.headers.get('content-type')).toContain('text/html');
    expect(index.headers.get('cache-control')).toBe('no-cache');
    expect(index.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(await (await fetch(`${base}/some/client/route`)).text()).toContain('id="root"');
    const asset = await fetch(`${base}/assets/app-abc123.js`);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${base}/sw.js`)).headers.get('service-worker-allowed')).toBe('/');
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
  });

  it('does not serve files outside the static root', async () => {
    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt']) {
      const res = await fetch(`${base}${path}`);
      expect(await res.text()).not.toContain('top secret');
    }
  });

  it('pokes WebSocket clients in the same space when the log grows', async () => {
    const messages: ServerMessage[] = [];
    const other: ServerMessage[] = [];
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?space=room-1`);
    const ws2 = new WebSocket(`${base.replace('http', 'ws')}/ws?space=room-2`);
    ws.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
    ws2.on('message', (data) => other.push(JSON.parse(String(data)) as ServerMessage));
    await Promise.all([ws, ws2].map((s) => new Promise((r) => s.once('open', r))));
    await waitFor(() => messages.length === 1 && other.length === 1);
    expect(messages[0]).toEqual({ type: 'hello', head: 0, protocol: 1 });
    expect(app.hub.clientCount).toBe(2);

    const d = new TestDevice('dev1');
    await post(d.request([d.write('t1', { title: 'x' })], 0, { space: 'room-1' }));
    await waitFor(() => messages.length === 2);
    expect(messages[1]).toEqual({ type: 'poke', head: 1 });
    // A retry that appends nothing does not poke.
    await post({ ...d.request([], 0), space: 'room-1' });
    await new Promise((r) => setTimeout(r, 50));
    expect(messages).toHaveLength(2);
    expect(other).toHaveLength(1);
    ws.close();
    ws2.close();
    await waitFor(() => app.hub.clientCount === 0);
  });

  it('refuses WebSocket upgrades on other paths or bad spaces', async () => {
    for (const path of ['/nope', '/ws?space=BAD!', '/ws?space=ok&replica=no%20spaces']) {
      const ws = new WebSocket(`${base.replace('http', 'ws')}${path}`);
      const err = await new Promise<Error>((r) => ws.once('error', r));
      expect(err.message).toMatch(/Unexpected server response: (404|400)/);
    }
  });

  it('closes sockets that send data (receive-only)', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    await new Promise((r) => ws.once('open', r));
    ws.send('hi');
    const code = await new Promise<number>((r) => ws.once('close', (c) => r(c)));
    expect(code).toBe(1003);
  });
});

describe('admin compaction endpoint', () => {
  const TOKEN = 'test-admin-token-0123456789';
  let app: App;
  let store: SqliteStore;
  let base: string;

  async function start(env: Record<string, string>): Promise<void> {
    store = new SqliteStore(':memory:');
    app = createApp(loadConfig({ PORT: '0', COMPACT_INTERVAL_MS: '0', ...env }), store);
    base = `http://127.0.0.1:${(await app.listen()).port}`;
  }
  afterEach(async () => {
    await app.close();
    store.close();
  });

  const sync = (body: unknown) =>
    fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json() as Promise<SyncResponse>);

  it('is off without ADMIN_TOKEN', async () => {
    await start({});
    expect((await fetch(`${base}/api/admin/compact`, { method: 'POST' })).status).toBe(404);
  });

  it('needs the bearer token, compacts, and new devices bootstrap from the snapshot', async () => {
    await start({ ADMIN_TOKEN: TOKEN });
    const a = new TestDevice('a');
    await sync(
      a.request([a.write('t1', { title: 'one' }), a.write('t2', { title: 'two' }), a.write('t1', { done: true })]),
    );

    const url = `${base}/api/admin/compact?retain=1`;
    expect((await fetch(url, { method: 'POST' })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    const bad = await fetch(`${base}/api/admin/compact?retain=-2`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(await ok.json()).toEqual({ space: 'default', at: 2, folded: 2, docs: 2 });

    const b = new TestDevice('b');
    const first = await sync(b.request([]));
    expect(first.snapshot).toMatchObject({ at: 2, vv: { a: 2 }, next: null });
    expect(first.cursor).toBe(2);
    const second = await sync(b.request([], first.cursor));
    expect(second.ops.map((e) => e.op.id)).toEqual(['a:3']);

    const stats = (await (await fetch(`${base}/api/stats`)).json()) as { compactedAt: number };
    expect(stats.compactedAt).toBe(2);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain('ofs_ops_compacted_total 2');
    expect(metrics).toContain('ofs_snapshot_docs_served_total 2');
    expect(metrics).toContain('ofs_log_entries_compacted 2');
  });
});

describe('admin forget-device endpoint', () => {
  const TOKEN = 'test-admin-token-0123456789';
  let app: App;
  let store: SqliteStore;
  let base: string;

  async function start(env: Record<string, string>): Promise<void> {
    store = new SqliteStore(':memory:');
    app = createApp(loadConfig({ PORT: '0', COMPACT_INTERVAL_MS: '0', PRESENCE_FLUSH_MS: '60000', ...env }), store);
    base = `http://127.0.0.1:${(await app.listen()).port}`;
  }
  afterEach(async () => {
    await app.close();
    store.close();
  });

  const sync = (body: unknown) =>
    fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json() as Promise<SyncResponse>);
  const forget = (query: string, init: RequestInit = {}) =>
    fetch(`${base}/api/admin/devices?${query}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}` },
      ...init,
    });

  it('is off without ADMIN_TOKEN', async () => {
    await start({});
    expect((await forget('replica=a')).status).toBe(404);
  });

  it('checks method, token and ids', async () => {
    await start({ ADMIN_TOKEN: TOKEN });
    expect((await forget('replica=a', { method: 'POST' })).status).toBe(405);
    expect((await forget('replica=a', { headers: {} })).status).toBe(401);
    expect((await forget('replica=a', { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await forget('')).status).toBe(400);
    expect((await forget('replica=has%20space')).status).toBe(400);
    expect((await forget('replica=a&space=BAD!')).status).toBe(400);
    const missing = await forget('replica=ghost');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ space: 'default', replica: 'ghost', forgotten: false });
  });

  it('forgets a device whose sync is still buffered, and the device stops holding back compaction', async () => {
    await start({ ADMIN_TOKEN: TOKEN, COMPACT_RETAIN_OPS: '1', COMPACT_MIN_OPS: '1' });
    const a = new TestDevice('a');
    const phone = new TestDevice('phone');
    await sync(phone.request([])); // phone seen at cursor 0, buffered (flush every 60 s)
    await sync(
      a.request([a.write('t1', { title: 'x' }), a.write('t2', { title: 'y' }), a.write('t3', { title: 'z' })]),
    );

    // The background job flushes presence first, so the phone's cursor 0 holds everything.
    expect(app.compactor.runOnce()).toEqual([]);

    const res = await forget('replica=phone');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ space: 'default', replica: 'phone', forgotten: true });
    const list = (await (await fetch(`${base}/api/devices`)).json()) as { devices: { replica: string }[] };
    expect(list.devices.map((d) => d.replica)).toEqual(['a']);

    // a is caught up (cursor 3), so only retainOps limits the fold now.
    expect(app.compactor.runOnce()).toMatchObject([{ at: 2, folded: 2, heldForDevices: 0 }]);
    // If the phone syncs again it reappears, and bootstraps from the snapshot.
    const again = await sync(phone.request([]));
    expect(again.snapshot).toMatchObject({ at: 2 });
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('devices endpoint', () => {
  let app: App;
  let store: SqliteStore;
  let base: string;

  async function start(env: Record<string, string> = {}): Promise<void> {
    store = new SqliteStore(':memory:');
    app = createApp(loadConfig({ PORT: '0', COMPACT_INTERVAL_MS: '0', ...env }), store);
    base = `http://127.0.0.1:${(await app.listen()).port}`;
  }
  afterEach(async () => {
    await app.close();
    store.close();
  });

  const sync = (body: unknown) =>
    fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json() as Promise<SyncResponse>);
  const devices = async (space = 'default') => {
    const res = await fetch(`${base}/api/devices?space=${space}`);
    expect(res.status).toBe(200);
    const body = parseDevicesResponse(await res.json());
    expect(body).not.toBeNull();
    return body!;
  };

  it('reports each device`s last sync, delivered cursor, backlog and live connection', async () => {
    await start();
    expect((await devices()).devices).toEqual([]);

    const laptop = new TestDevice('laptop');
    const phone = new TestDevice('phone');
    const before = Date.now();
    const l1 = await sync(laptop.request([laptop.write('t1', { title: 'a' }), laptop.write('t2', { title: 'b' })]));
    const p1 = await sync(phone.request([phone.write('t3', { title: 'c' })]));
    expect(p1.cursor).toBe(3); // phone got laptop's two ops
    // laptop writes more while the phone is away
    await sync(laptop.request([laptop.write('t1', { done: true })], l1.cursor));

    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?replica=laptop`);
    await new Promise((r) => ws.once('open', r));
    try {
      const list = await devices();
      expect(list.head).toBe(4);
      expect(list.serverTime).toBeGreaterThanOrEqual(before);
      expect(list.devices.map((d) => d.replica)).toEqual(['laptop', 'phone']);
      const [l, p] = list.devices;
      expect(l).toMatchObject({ cursor: 4, pending: 0, pushed: 3, online: true, needsSnapshot: false });
      expect(p).toMatchObject({ cursor: 3, pending: 1, pushed: 1, online: false, needsSnapshot: false });
      expect(l!.firstSeenAt).toBeGreaterThanOrEqual(before);
      expect(l!.lastSeenAt).toBeGreaterThanOrEqual(p!.lastSeenAt);
    } finally {
      ws.close();
    }
    await waitFor(() => app.hub.clientCount === 0);
    expect((await devices()).devices[0]!.online).toBe(false);
    expect((await devices('other')).devices).toEqual([]);
    expect((await fetch(`${base}/api/devices?space=BAD!`)).status).toBe(400);
  });

  it('marks a device behind the compacted log as needing the snapshot', async () => {
    await start({ ADMIN_TOKEN: 'test-admin-token-0123456789' });
    const a = new TestDevice('a');
    const b = new TestDevice('b');
    await sync(b.request([])); // b seen at cursor 0
    await sync(
      a.request([a.write('t1', { title: 'x' }), a.write('t2', { title: 'y' }), a.write('t3', { title: 'z' })]),
    );
    await fetch(`${base}/api/admin/compact?retain=1`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-admin-token-0123456789' },
    });
    const bInfo = (await devices()).devices.find((d) => d.replica === 'b');
    expect(bInfo).toMatchObject({ cursor: 0, needsSnapshot: true, pending: 1 });
  });

  it('writes presence in batches on a timer, and on every sync with PRESENCE_FLUSH_MS=0', async () => {
    await start({ PRESENCE_FLUSH_MS: '60000' });
    const a = new TestDevice('a');
    await sync(a.request([]));
    expect(store.presence('default', 10)).toEqual([]); // not written yet
    expect(app.presence.size).toBe(1);
    expect((await devices()).devices).toHaveLength(1); // the endpoint flushes first
    await app.close();
    store.close();

    await start({ PRESENCE_FLUSH_MS: '0' });
    await sync(a.request([]));
    expect(store.presence('default', 10)).toHaveLength(1);
  });
});
