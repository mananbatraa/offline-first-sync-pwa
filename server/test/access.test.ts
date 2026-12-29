import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { MAX_KEYS_PER_SPACE, type KeysResponse, type Role, type SpaceKeyInfo, type SyncResponse } from '@ofs/core';
import { createApp, type App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { SqliteStore } from '../src/store.ts';
import { TestDevice } from './helpers.ts';

const ADMIN = 'test-admin-token-0123456789';
const NOBODY = `ofsk_${'x'.repeat(43)}`;
const SPACE = 'team';

describe('private spaces', () => {
  let app: App;
  let store: SqliteStore;
  let base: string;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ofs-access-'));
    store = new SqliteStore(join(dir, 'db'));
    app = createApp(loadConfig({ PORT: '0', ADMIN_TOKEN: ADMIN }), store);
    base = `http://127.0.0.1:${(await app.listen()).port}`;
  });
  afterEach(async () => {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (method: string, path: string, key?: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const create = async (role: Role, by?: string, extra: object = {}) => {
    const res = await call('POST', '/api/keys', by, { space: SPACE, role, ...extra });
    expect(res.status).toBe(201);
    return (await res.json()) as SpaceKeyInfo & { key: string };
  };
  const sync = (d: TestDevice, ops: ReturnType<TestDevice['write']>[], key?: string) =>
    call('POST', '/api/sync', key, d.request(ops, 0, { space: SPACE }));

  /** Resolves with the socket's outcome: the HTTP status that refused it, or the open socket. */
  const connect = (key?: string) =>
    new Promise<WebSocket | number>((resolve) => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?space=${SPACE}`, key ? ['ofs', key] : []);
      ws.on('open', () => resolve(ws));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => undefined);
    });
  const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.on('close', resolve));

  it('leaves spaces open until someone makes them private', async () => {
    const d = new TestDevice('dev1');
    const res = (await (await sync(d, [d.write('t1', { title: 'a' })])).json()) as SyncResponse;
    expect(res.accepted).toHaveLength(1);
    expect(res).not.toHaveProperty('access');
    expect(await (await call('GET', `/api/access?space=${SPACE}`)).json()).toEqual({
      space: SPACE,
      private: false,
      role: null,
    });
  });

  it('enforces the role matrix on every endpoint that reads or writes a space', async () => {
    const owner = (await create('owner')).key;
    const editor = (await create('editor', owner)).key;
    const viewer = (await create('viewer', owner)).key;
    const callers: [string, string | undefined][] = [
      ['none', undefined],
      ['wrong key', NOBODY],
      ['viewer', viewer],
      ['editor', editor],
      ['owner', owner],
      ['admin', ADMIN],
    ];
    let n = 0;
    const requests: Record<string, (key?: string) => Promise<Response>> = {
      pull: (key) => sync(new TestDevice('reader'), [], key),
      push: (key) => {
        const d = new TestDevice(`w${n++}`);
        return sync(d, [d.write('t1', { title: 'x' })], key);
      },
      docs: (key) => call('GET', `/api/docs?space=${SPACE}`, key),
      devices: (key) => call('GET', `/api/devices?space=${SPACE}`, key),
      stats: (key) => call('GET', `/api/stats?space=${SPACE}`, key),
      access: (key) => call('GET', `/api/access?space=${SPACE}`, key),
      'list keys': (key) => call('GET', `/api/keys?space=${SPACE}`, key),
      'create key': (key) => call('POST', '/api/keys', key, { space: SPACE, role: 'viewer' }),
      'revoke key': (key) => call('DELETE', `/api/keys?space=${SPACE}&id=nope`, key),
    };
    const matrix: Record<string, number[]> = {};
    for (const [name, send] of Object.entries(requests)) {
      matrix[name] = [];
      for (const [, key] of callers) matrix[name].push((await send(key)).status);
    }
    //                 none wrong viewer editor owner admin
    expect(matrix).toEqual({
      pull: [401, 401, 200, 200, 200, 200],
      push: [401, 401, 403, 200, 200, 200],
      docs: [401, 401, 200, 200, 200, 200],
      devices: [401, 401, 200, 200, 200, 200],
      stats: [401, 401, 200, 200, 200, 200],
      access: [401, 401, 200, 200, 200, 200],
      'list keys': [401, 401, 403, 403, 200, 200],
      'create key': [401, 401, 403, 403, 201, 201],
      'revoke key': [401, 401, 403, 403, 404, 404],
    });
  });

  it('a refused push leaves no trace, so the same operations are accepted with a better key later', async () => {
    const owner = (await create('owner')).key;
    const viewer = (await create('viewer', owner)).key;
    const d = new TestDevice('dev1');
    const ops = [d.write('t1', { title: 'mine' })];
    expect((await sync(d, ops, viewer)).status).toBe(403);
    expect(store.replicaSeq(SPACE, 'dev1')).toBe(0);
    expect(store.head(SPACE)).toBe(0);
    const res = (await (await sync(d, ops, owner)).json()) as SyncResponse;
    expect(res.accepted).toEqual(['dev1:1']);
    expect(res.access).toBe('owner');
  });

  it('a key opens only its own space', async () => {
    const { key } = await create('owner');
    await create('owner', undefined, { space: 'other' });
    expect((await call('GET', '/api/docs?space=other', key)).status).toBe(401);
  });

  it('never stores or lists a key, only its hash', async () => {
    const { key, id } = await create('owner', undefined, { label: 'Anna' });
    const list = (await (await call('GET', `/api/keys?space=${SPACE}`, key)).json()) as KeysResponse;
    expect(list.current).toBe(id);
    expect(list.keys).toEqual([{ id, role: 'owner', label: 'Anna', createdAt: expect.any(Number) as number }]);
    for (const file of ['db', 'db-wal']) expect(readFileSync(join(dir, file)).includes(key)).toBe(false);
  });

  it('claiming is idempotent for the client that chose the key, and final for everyone else', async () => {
    const key = `ofsk_${'k'.repeat(43)}`;
    const first = await create('owner', key, { key });
    const retry = await create('owner', key, { key }); // the first response was lost
    expect(retry.id).toBe(first.id);
    expect(store.keys(SPACE)).toHaveLength(1);
    expect((await call('POST', '/api/keys', undefined, { space: SPACE, role: 'owner' })).status).toBe(401);
  });

  it('refuses requests that make no sense', async () => {
    const post = async (body: object, key?: string) => (await call('POST', '/api/keys', key, body)).status;
    expect(await post({ space: SPACE, role: 'viewer' })).toBe(409); // open: nobody would own it
    expect(await post({ role: 'owner' })).toBe(409); // the default space is everyone's
    expect(await post({ role: 'owner' }, ADMIN)).toBe(201);
    expect(await post({ space: SPACE, role: 'boss' })).toBe(400);
    const plain = await fetch(`${base}/api/keys`, { method: 'POST', body: '{"space":"team","role":"owner"}' });
    expect(plain.status).toBe(415);
    const { key, id } = await create('owner');
    expect(await post({ space: SPACE, role: 'viewer', key }, key)).toBe(409); // same key, other role
    expect((await call('DELETE', `/api/keys?space=${SPACE}&id=${id}`, key)).status).toBe(409); // last owner
  });

  it('limits the number of keys per space', async () => {
    const { key } = await create('owner');
    for (let i = 1; i < MAX_KEYS_PER_SPACE; i++) {
      store.addKey(SPACE, `h${i}`, { id: `k${i}`, role: 'viewer', label: '', createdAt: i });
    }
    expect((await call('POST', '/api/keys', key, { space: SPACE, role: 'viewer' })).status).toBe(409);
  });

  it('checks the key on the WebSocket and does not echo it', async () => {
    const { key } = await create('owner');
    expect(await connect()).toBe(401);
    expect(await connect(NOBODY)).toBe(401);
    const ws = (await connect(key)) as WebSocket;
    expect(ws.protocol).toBe('ofs');
    ws.close();
  });

  it('closes live sockets when their access ends, and only those', async () => {
    const before = (await connect()) as WebSocket;
    const beforeClosed = closed(before);
    const owner = (await create('owner')).key;
    expect(await beforeClosed).toBe(4401); // connected without a key while the space was open

    const viewer = await create('viewer', owner);
    const viewing = (await connect(viewer.key)) as WebSocket;
    const owning = (await connect(owner)) as WebSocket;
    const viewingClosed = closed(viewing);
    expect((await call('DELETE', `/api/keys?space=${SPACE}&id=${viewer.id}`, owner)).status).toBe(200);
    expect(await viewingClosed).toBe(4401);
    expect(owning.readyState).toBe(WebSocket.OPEN);
    owning.close();
    expect((await call('GET', `/api/docs?space=${SPACE}`, viewer.key)).status).toBe(401);
  });

  it('counts refusals', async () => {
    const owner = (await create('owner')).key;
    const viewer = (await create('viewer', owner)).key;
    await call('GET', `/api/docs?space=${SPACE}`);
    await call('GET', `/api/keys?space=${SPACE}`, viewer);
    await sync(new TestDevice('d'), []);
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain('ofs_access_denied_total{status="401"} 2');
    expect(text).toContain('ofs_access_denied_total{status="403"} 1');
    expect(text).toContain('ofs_sync_requests_total{result="denied"} 1');
  });
});
