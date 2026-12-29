import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import {
  DEFAULT_SPACE,
  docValues,
  isValidNodeId,
  MAX_DEVICES_LISTED,
  SPACE_RE,
  type AccessResponse,
  type DevicesResponse,
  type KeysResponse,
  type Role,
} from '@ofs/core';
import { createKeySchema, formatZodError } from '@ofs/core/validation';
import { AccessControl, AccessError, type Caller } from './access.ts';
import { Compactor } from './compaction.ts';
import type { Config } from './config.ts';
import { PokeHub } from './hub.ts';
import { Metrics } from './metrics.ts';
import { PresenceTracker } from './presence.ts';
import type { OpStore } from './store.ts';
import { BadRequestError, SyncService } from './sync-service.ts';

export interface App {
  readonly server: Server;
  readonly metrics: Metrics;
  readonly hub: PokeHub;
  readonly compactor: Compactor;
  readonly presence: PresenceTracker;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

export function createApp(config: Config, store: OpStore): App {
  const metrics = new Metrics();
  const service = new SyncService(store, { maxClockSkewMs: config.maxClockSkewMs });
  const access = new AccessControl(store);
  const hub = new PokeHub(
    (space) => store.head(space),
    metrics,
    config.heartbeatMs,
    (space, key) => denied(() => access.check(space, key, 'viewer')).keyId,
  );
  const presence = new PresenceTracker(store);
  const staticRoot = config.staticDir ? resolve(config.staticDir) : '';
  const compactor = new Compactor(
    store,
    {
      retainOps: config.compactRetainOps,
      minOps: config.compactMinOps,
      deviceWindowMs: config.compactDeviceWindowMs,
    },
    (results, error) => {
      if (error) {
        metrics.compactions.inc({ result: 'error' });
        console.error('log compaction failed', error);
        return;
      }
      for (const r of results) {
        metrics.compactions.inc({ result: 'ok' });
        metrics.opsCompacted.inc({}, r.folded);
        const held = r.heldForDevices > 0 ? `, kept ${r.heldForDevices} more for recently seen devices` : '';
        console.log(
          `compacted space ${r.space}: folded ${r.folded} ops up to ${r.at} (${r.docs} docs in snapshot${held})`,
        );
      }
    },
    () => presence.flush(),
  );

  /** Count refusals on their way out. */
  function denied<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof AccessError && err.status !== 409) metrics.accessDenied.inc({ status: String(err.status) });
      throw err;
    }
  }

  const isAdmin = (req: IncomingMessage) =>
    config.adminToken !== '' && bearerMatches(req.headers.authorization, config.adminToken);

  /** Check the request's key against the space; the admin token counts as an owner key. */
  function authorize(req: IncomingMessage, space: string, needed: Role): Caller {
    return denied(() => access.check(space, bearer(req.headers.authorization), needed, isAdmin(req)));
  }

  function requireAdmin(req: IncomingMessage, method: string): void {
    if (!config.adminToken) throw new HttpError(404, 'not found');
    if (req.method !== method) throw new HttpError(405, `use ${method}`);
    if (!bearerMatches(req.headers.authorization, config.adminToken)) throw new HttpError(401, 'unauthorized');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (path === '/api/sync') {
      if (req.method !== 'POST') throw new HttpError(405, 'use POST');
      requireJson(req);
      const started = performance.now();
      const body = await readJson(req, config.maxBodyBytes);
      let outcome;
      try {
        outcome = service.sync(body, (space, pushes) => authorize(req, space, pushes ? 'editor' : 'viewer').role);
      } catch (err) {
        if (err instanceof AccessError) metrics.syncRequests.inc({ result: 'denied' });
        if (err instanceof BadRequestError) {
          metrics.syncRequests.inc({ result: 'bad_request' });
          throw new HttpError(400, err.message);
        }
        throw err;
      }
      const { response } = outcome;
      metrics.syncRequests.inc({ result: 'ok' });
      metrics.opsAppended.inc({}, outcome.appended);
      metrics.opsDuplicate.inc({}, outcome.duplicates);
      metrics.opsRejected.inc({}, response.rejected.length);
      metrics.opsServed.inc({}, response.ops.length);
      metrics.snapshotDocsServed.inc({}, outcome.snapshotDocs);
      metrics.syncDuration.observe((performance.now() - started) / 1000);
      if (outcome.appended > 0) hub.poke(outcome.space, response.head);
      presence.record(outcome.space, outcome.replica, response.cursor, response.serverTime);
      if (config.presenceFlushMs === 0) {
        try {
          presence.flush();
        } catch (err) {
          console.error('presence flush failed', err); // the sync itself succeeded
        }
      }
      return sendJson(res, 200, response);
    }

    if (path === '/api/admin/compact') {
      requireAdmin(req, 'POST');
      // Explicit compaction: `retain` (default 0) newest operations stay in the log.
      // It ignores the device watermark: the operator asked for this fold.
      const retainRaw = url.searchParams.get('retain') ?? '0';
      const retain = Number(retainRaw);
      if (!Number.isInteger(retain) || retain < 0) throw new HttpError(400, 'retain must be a non-negative integer');
      const space = spaceParam(url);
      const upTo = store.positionBefore(space, retain);
      const result = upTo === null ? null : store.compact(space, upTo);
      if (result && result.folded > 0) {
        metrics.compactions.inc({ result: 'ok' });
        metrics.opsCompacted.inc({}, result.folded);
      }
      return sendJson(res, 200, result ?? { space, at: store.compactedAt(space), folded: 0, docs: 0 });
    }

    if (path === '/api/admin/devices') {
      requireAdmin(req, 'DELETE');
      // Forget a device: drop its presence row, so it leaves the devices list and
      // stops holding back compaction. It comes back if it ever syncs again.
      const space = spaceParam(url);
      const replica = url.searchParams.get('replica') ?? '';
      if (!isValidNodeId(replica)) throw new HttpError(400, 'invalid replica id');
      presence.flush(); // so a sync buffered just before is forgotten too, not written back later
      const forgotten = store.forgetDevice(space, replica);
      return sendJson(res, forgotten ? 200 : 404, { space, replica, forgotten });
    }

    if (path === '/api/keys' && req.method === 'POST') {
      requireJson(req);
      const parsed = createKeySchema.safeParse(await readJson(req, config.maxBodyBytes));
      if (!parsed.success) throw new HttpError(400, formatZodError(parsed.error));
      const { space } = parsed.data;
      const { key, info, claimed } = denied(() =>
        access.create(parsed.data, bearer(req.headers.authorization), isAdmin(req)),
      );
      // Devices that were using the open space have no key: their sockets must not outlive that.
      if (claimed) hub.closeForKey(space, null);
      return sendJson(res, 201, { space, key, ...info });
    }

    if (path === '/api/keys' && req.method === 'DELETE') {
      const space = spaceParam(url);
      authorize(req, space, 'owner');
      const id = url.searchParams.get('id') ?? '';
      const revoked = access.revoke(space, id);
      if (revoked) hub.closeForKey(space, id);
      return sendJson(res, revoked ? 200 : 404, { space, id, revoked });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');

    if (path === '/healthz') return sendJson(res, 200, { status: 'ok' });

    if (path === '/metrics') {
      const s = store.stats();
      const text = metrics.render({
        ofs_log_entries: { help: 'Operations stored in the log (all spaces).', value: s.ops },
        ofs_replicas: { help: 'Replicas (devices) that have pushed at least once.', value: s.replicas },
        ofs_documents: { help: 'Materialized documents.', value: s.docs },
        ofs_ops_rejected_stored: { help: 'Refused operations kept for inspection.', value: s.rejected },
        ofs_ws_clients: { help: 'Open WebSocket connections.', value: hub.clientCount },
        ofs_log_entries_compacted: {
          help: 'Operations folded into snapshots so far (all spaces).',
          value: s.compacted,
        },
      });
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }

    if (path === '/api/access') {
      const space = spaceParam(url);
      const { role } = authorize(req, space, 'viewer');
      const body: AccessResponse = { space, private: role !== null, role };
      return sendJson(res, 200, body);
    }

    if (path === '/api/keys') {
      const space = spaceParam(url);
      const caller = authorize(req, space, 'owner');
      const body: KeysResponse = { space, current: caller.keyId, keys: store.keys(space) };
      return sendJson(res, 200, body);
    }

    if (path === '/api/docs') {
      const space = spaceParam(url);
      authorize(req, space, 'viewer');
      const collection = url.searchParams.get('collection') || 'tasks';
      const docs = store.docs(space, collection).map((d) => ({ id: d.id, values: docValues(d), fields: d.fields }));
      return sendJson(res, 200, { space, collection, head: store.head(space), docs });
    }

    if (path === '/api/devices') {
      const space = spaceParam(url);
      authorize(req, space, 'viewer');
      presence.flush(); // read what was recorded since the last timed flush too
      const compactedAt = store.compactedAt(space);
      const online = hub.onlineReplicas(space);
      const body: DevicesResponse = {
        space,
        head: store.head(space),
        serverTime: Date.now(),
        devices: store.presence(space, MAX_DEVICES_LISTED).map((p) => ({
          ...p,
          needsSnapshot: p.cursor < compactedAt,
          online: online.has(p.replica),
        })),
      };
      return sendJson(res, 200, body);
    }

    if (path === '/api/stats') {
      const space = spaceParam(url);
      authorize(req, space, 'viewer');
      return sendJson(res, 200, {
        space,
        head: store.head(space),
        compactedAt: store.compactedAt(space),
        wsClients: hub.clientCount,
        store: store.stats(),
      });
    }

    if (path.startsWith('/api/')) throw new HttpError(404, 'not found');
    if (!staticRoot) throw new HttpError(404, 'not found');
    return serveStatic(staticRoot, path, req, res);
  }

  const server = createServer((req, res) => {
    const started = Date.now();
    handle(req, res)
      .catch((err: unknown) => {
        if (err instanceof HttpError || err instanceof AccessError)
          return sendJson(res, err.status, { error: err.message });
        console.error('request failed', req.method, req.url, err);
        metrics.syncRequests.inc({ result: 'error' });
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.destroy();
      })
      .finally(() => {
        if (config.logRequests) {
          console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
        }
      });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!hub.handleUpgrade(req, socket, head)) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  return {
    server,
    metrics,
    hub,
    compactor,
    presence,
    listen: () =>
      new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          compactor.start(config.compactIntervalMs);
          presence.start(config.presenceFlushMs);
          resolveListen(server.address() as AddressInfo);
        });
      }),
    close: () =>
      new Promise((resolveClose) => {
        compactor.stop();
        presence.stop();
        hub.close();
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

function requireJson(req: IncomingMessage): void {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'content-type must be application/json');
  }
}

function bearer(header: string | undefined): string | null {
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}

function bearerMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

function spaceParam(url: URL): string {
  const space = url.searchParams.get('space') || DEFAULT_SPACE;
  if (!SPACE_RE.test(space)) throw new HttpError(400, 'invalid space id');
  return space;
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) throw new HttpError(413, `body larger than ${limit} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `body larger than ${limit} bytes`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function serveStatic(root: string, urlPath: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    throw new HttpError(400, 'bad path');
  }
  if (rel.includes('\0')) throw new HttpError(400, 'bad path');
  let file = normalize(join(root, rel));
  if (file !== root && !file.startsWith(root + sep)) throw new HttpError(404, 'not found');

  let info = await stat(file).catch(() => null);
  if (info?.isDirectory()) {
    file = join(file, 'index.html');
    info = await stat(file).catch(() => null);
  }
  if (!info?.isFile()) {
    // Client-side routes fall back to the app shell; missing assets are 404s.
    if (extname(rel) !== '' && extname(rel) !== '.html') throw new HttpError(404, 'not found');
    file = join(root, 'index.html');
    info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw new HttpError(404, 'not found');
  }

  const ext = extname(file);
  const hashed = file.startsWith(join(root, 'assets') + sep);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': info.size,
    // Hashed build assets never change; everything else (index.html, sw.js,
    // the manifest) must be revalidated so a new deploy is picked up.
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...(file.endsWith(`${sep}sw.js`) ? { 'Service-Worker-Allowed': '/' } : {}),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await new Promise<void>((resolveStream, reject) => {
    createReadStream(file).on('error', reject).on('end', resolveStream).pipe(res);
  });
}
