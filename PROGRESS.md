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

Next steps:

1. Log compaction: server snapshot of merged docs at position N, truncate the log before it, new
   clients bootstrap from the snapshot (`cursor < compactedAt` -> snapshot response); tests.
2. Sync benchmark script (ops/s push+pull through HTTP, 10k ops) with results in the README.
3. Client bundle: zod is most of the 344 kB JS; use `zod/mini` or hand validators on the client.
4. Update flow for the service worker ("new version" toast) and an e2e test for it.
5. Field-level history / per-device names (friendly labels instead of replica ids) in the UI.
6. Final polish run: README numbers, screenshots, docs drift test.
