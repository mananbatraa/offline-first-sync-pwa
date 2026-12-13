// Sync benchmark: drives the built server (server/dist/main.js) over HTTP with a
// file-backed SQLite log, the way devices do, and prints a Markdown table.
//
//   npm run build && node scripts/bench.mjs [--ops 10000] [--devices 10] [--batch 200] [--docs 2000]
//
// Measures: push throughput (devices pushing their outboxes concurrently),
// pull throughput (a new device replaying the whole log in pages), and a new
// device bootstrapping from a compacted snapshot instead.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    ops: { type: 'string', default: '10000' },
    devices: { type: 'string', default: '10' },
    batch: { type: 'string', default: '200' },
    docs: { type: 'string', default: '2000' },
    port: { type: 'string', default: '8791' },
  },
});
const TOTAL = Number(args.ops);
const DEVICES = Number(args.devices);
const BATCH = Number(args.batch);
const DOCS = Number(args.docs);
const BASE = `http://127.0.0.1:${args.port}`;
const TOKEN = 'bench-admin-token-not-a-secret';
const SPACE = 'bench';

const dir = mkdtempSync(join(tmpdir(), 'ofs-bench-'));
const server = spawn('node', ['--disable-warning=ExperimentalWarning', 'server/dist/main.js'], {
  env: { ...process.env, PORT: args.port, DB_PATH: join(dir, 'sync.db'), ADMIN_TOKEN: TOKEN, COMPACT_INTERVAL_MS: '0' },
  stdio: ['ignore', 'ignore', 'inherit'],
});

try {
  await waitHealthy();
  const rows = [];

  // 1. Push: every device pushes its share in batches, devices concurrently.
  const perDevice = Math.ceil(TOTAL / DEVICES);
  const wall = Date.now();
  let t = performance.now();
  await Promise.all(
    Array.from({ length: DEVICES }, async (_, d) => {
      const replica = `bench${String(d).padStart(3, '0')}`;
      for (let seq = 1; seq <= perDevice; seq += BATCH) {
        const ops = [];
        for (let s = seq; s < Math.min(seq + BATCH, perDevice + 1); s++)
          ops.push(op(replica, s, wall, d * perDevice + s));
        const res = await sync({ replica, cursor: 0, ops, limit: 1 });
        if (res.accepted.length !== ops.length) throw new Error(`push refused: ${JSON.stringify(res.rejected[0])}`);
      }
    }),
  );
  const pushed = perDevice * DEVICES;
  rows.push(row(`push (${DEVICES} devices, ${BATCH} ops/request)`, pushed, 'ops', performance.now() - t));

  // 2. Pull: a new device replays the whole log, 1000 ops per page.
  t = performance.now();
  let cursor = 0;
  let pulled = 0;
  let pullBytes = 0;
  let pullRequests = 0;
  for (;;) {
    const { body, bytes } = await syncRaw({ replica: 'freshpull', cursor, ops: [] });
    pullBytes += bytes;
    pullRequests++;
    pulled += body.ops.length;
    cursor = body.cursor;
    if (cursor >= body.head) break;
  }
  if (pulled !== pushed) throw new Error(`pulled ${pulled} of ${pushed}`);
  const pullMs = performance.now() - t;
  rows.push(row('pull: replay the full log', pulled, 'ops', pullMs, pullBytes, pullRequests));

  // 3. Compact everything, then a new device bootstraps from the snapshot.
  t = performance.now();
  const compacted = await (
    await fetch(`${BASE}/api/admin/compact?space=${SPACE}&retain=0`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  ).json();
  rows.push(row('compact the log into a snapshot', compacted.folded, 'ops', performance.now() - t));

  t = performance.now();
  cursor = 0;
  let snapshot;
  let docs = 0;
  let snapBytes = 0;
  let snapRequests = 0;
  for (;;) {
    const { body, bytes } = await syncRaw({ replica: 'freshsnap', cursor, ops: [], ...(snapshot ? { snapshot } : {}) });
    snapBytes += bytes;
    snapRequests++;
    docs += body.snapshot?.docs.length ?? 0;
    snapshot = body.snapshot?.next ? { at: body.snapshot.at, after: body.snapshot.next } : undefined;
    cursor = body.cursor;
    if (cursor >= body.head) break;
  }
  if (docs !== compacted.docs) throw new Error(`bootstrapped ${docs} of ${compacted.docs} docs`);
  const snapMs = performance.now() - t;
  rows.push(row('bootstrap from the snapshot', docs, 'docs', snapMs, snapBytes, snapRequests));

  console.log(`\n${pushed} ops over ${DOCS} documents, ${DEVICES} devices, Node ${process.version}\n`);
  console.log('| Step | Items | Time | Throughput | Transferred | Requests |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows) console.log(r);
  console.log(
    `\nNew device catch-up: snapshot ${(pullMs / snapMs).toFixed(1)}x faster, ${(pullBytes / snapBytes).toFixed(1)}x fewer bytes than replaying the log.`,
  );
} finally {
  server.kill('SIGTERM');
  await new Promise((r) => server.once('exit', r));
  rmSync(dir, { recursive: true, force: true });
}

function op(replica, seq, wall, index) {
  // 7919 is prime, so consecutive writes spread over every document.
  const docId = `d${(index * 7919) % DOCS}`;
  const hlc = `${String(wall + seq).padStart(15, '0')}:0000:${replica}`;
  const fields = seq % 3 === 0 ? { done: seq % 2 === 0 } : { title: `task ${docId} v${seq}`, priority: 'normal' };
  return {
    id: `${replica}:${seq}`,
    replica,
    seq,
    hlc,
    collection: 'tasks',
    docId,
    fields,
    deps: { [replica]: seq - 1 },
  };
}

async function syncRaw(req) {
  const res = await fetch(`${BASE}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol: 1, space: SPACE, ...req }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text}`);
  return { body: JSON.parse(text), bytes: Buffer.byteLength(text) };
}

async function sync(req) {
  return (await syncRaw(req)).body;
}

function row(step, n, unit, ms, bytes, requests) {
  const kb = bytes === undefined ? '' : `${(bytes / 1024).toFixed(0)} KiB`;
  return `| ${step} | ${n.toLocaleString('en-US')} ${unit} | ${ms.toFixed(0)} ms | ${Math.round((n / ms) * 1000).toLocaleString('en-US')} ${unit}/s | ${kb} | ${requests ?? ''} |`;
}

async function waitHealthy() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
