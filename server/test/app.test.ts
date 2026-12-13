import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage, SyncResponse } from '@ofs/core';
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
    for (const path of ['/nope', '/ws?space=BAD!']) {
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

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}
