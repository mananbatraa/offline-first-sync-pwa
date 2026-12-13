# Progress

Handoff notes between scheduled build runs (slot: Dec 13-14 2026).

## Run 1 (Dec 13, 10:40 AM): first build

Done:

- npm workspace: `packages/core` (shared sync logic), `server` (Node 22 + TS), `client` (React 19 + Vite 8 PWA).
- Core: hybrid logical clock (fixed-width string encoding), version vectors, per-field LWW merge with
  conflict classification via causal context, task schema, zod wire protocol with per-op validation.
- Server: `SyncService`; `SqliteStore` on built-in `node:sqlite` (append-only log, per-replica seq,
  merged docs, refused ops, one IMMEDIATE tx per push) and `MemoryStore` with the same contract;
  spaces; idempotent pushes; clock-skew guard; refusals consume the seq and return repairs; HTTP
  (body limit, CSP, static files with cache rules + SPA fallback, traversal-safe), WebSocket poke hub
  with heartbeat, Prometheus `/metrics`, graceful shutdown. Bundled with esbuild (`ws` external).
- Client: `LocalStore` (IndexedDB via idb: docs, outbox, meta, conflicts, rejected; atomic write and
  apply), `SyncEngine` (batch push/pull loop, Web Locks), `SyncController` (debounce, online/offline,
  visibility, periodic, WebSocket pokes + reconnect, backoff with equal jitter, background sync
  registration), Workbox injectManifest service worker with Background Sync handler, React UI
  (optimistic toggles, drafts while editing, conflicts panel with restore, refused-changes panel,
  filters, Work offline switch persisted across tabs).
- Fixed found while building: controlled checkbox reverted before the async write landed (now
  optimistic); new-task input cleared after the save finished, wiping the next typed task.
- Dockerfile (multi-stage, non-root, healthcheck, /data volume), docker-compose, `scripts/smoke.sh`
  (10 checks), `scripts/screenshots.mjs`, CI (check, e2e, docker smoke + restart persistence), README.

Test status (all passing locally):

- core 49 vitest, server 42 vitest, client 34 vitest (125 unit/integration).
- Playwright 6 e2e (Chromium), 30/30 passing with `--repeat-each 5`.
- eslint, prettier, tsc (all workspaces + e2e) clean. smoke.sh 10/10 against the built server.
- Docker image not built locally (package downloads inside Dockerfiles fail the sandbox proxy); CI builds it.

Next steps (as of run 1; see run 2 below for the current list).

## Run 2 (Dec 13, 4:40 PM): log compaction and benchmark

Done:

- Core: `mergeDocState` (state-based per-field LWW join with conflict classification via the two
  version vectors), protocol `snapshot` continuation in requests and `SnapshotPage` in responses
  (`MAX_SNAPSHOT_PAGE` 500).
- Server: `compact(space, upTo)` folds the log prefix into `snapshots` + `snapshot_docs` and deletes
  it in one IMMEDIATE tx (SQLite and Memory stores, same contract); head stays correct after
  everything is folded; retried pushes of folded ops are still acknowledged; `snapshotPage` keyed by
  (collection, id) in one read tx; `compactSpaces` policy + `Compactor` timer
  (`COMPACT_INTERVAL_MS`/`COMPACT_RETAIN_OPS`/`COMPACT_MIN_OPS`); `POST /api/admin/compact` behind
  `ADMIN_TOKEN` (timing-safe bearer check); metrics (compactions, ops compacted, snapshot docs served);
  `/api/stats` reports `compactedAt`. SyncService answers a cursor older than the snapshot with a page;
  a continuation for an older snapshot restarts.
- Client: snapshot pages merged in the same IndexedDB tx as the rest of the response; continuation
  persisted in `meta.snapshot`, so an interrupted download resumes; snapshot vv merged on the last page.
- Tests: core property tests (prefix snapshot + suffix == all ops; 3-replica simulation converges with
  random compactions), store contract, service paging/restart, compaction policy/timer, admin endpoint,
  client engine (paged bootstrap, resume, offline across compaction), 2 Playwright specs, smoke now
  12 checks with `ADMIN_TOKEN` (CI also checks the snapshot survives a container restart).
- `scripts/bench.mjs` (`npm run bench`) + README Benchmarks: 10k ops push ~40k ops/s, pull ~220k ops/s;
  at 100k ops a new device needs 1.0 MiB / 10 requests from the snapshot vs 21 MiB / 100 replaying.
- Fixed found while building: smoke `echo | grep -q` under pipefail can SIGPIPE on large bodies (use
  here-strings); e2e "check then compact" raced the optimistic checkbox write (poll the server).

Test status (all passing locally):

- core 56, server 69, client 37 vitest (162 unit/integration).
- Playwright 8 e2e, 64/64 with `--repeat-each 8 --workers 4`.
- eslint, prettier, tsc clean. smoke.sh 12/12 against the built server.

Next steps:

1. Client bundle: zod is most of the ~348 kB JS; use `zod/mini` or hand validators on the client.
2. Service worker update flow ("new version" toast) and an e2e test for it.
3. Friendly device names instead of replica ids in the conflicts panel.
4. Final polish run (Dec 14 10:40 PM): README numbers, screenshots, README drift test
   (every env var in the config table, every endpoint listed).
