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

Next steps (as of run 2; see run 3 below for the current list).

## Run 3 (Dec 13, 10:40 PM): smaller bundle, update flow, device names

Done:

- Bundle: zod schemas moved to `packages/core/src/validation.ts` (`@ofs/core/validation`, server only);
  the client parses WebSocket messages with `parseServerMessage` (tested to agree with the zod schema).
  App JS 105 -> 77 KiB gzip, service worker 37 -> 10 KiB. `scripts/check-bundle.mjs`
  (`npm run check:bundle`, in CI after build) enforces gzip budgets (92 / 13 KiB) and fails if zod
  strings appear in a browser bundle (verified it fails on the old build).
- Service worker update flow: `sw.ts` no longer calls `skipWaiting()` on install (first install still
  activates and `clientsClaim`s). `client/src/lib/sw-update.ts`: `UpdateWatcher` (waiting worker at
  load, `updatefound` -> installed, Reload posts SKIP_WAITING and reloads once on `controllerchange`,
  other tabs keep offering the reload instead of reloading under the user) + `UpdateStore` for
  `useSyncExternalStore`; `UpdateBanner`; checks every 30 min and on visibility.
- Device names: `devices` collection (doc id = replica id, field `name`, max 40 chars, no control
  chars); server refuses naming another device (`validateAuthor`). Status bar "name this device"
  inline editor; conflicts panel says "from Phone" (`describeDevice`).
- Fixed a flaky app test (~1 in 3): asserted counts right after sync went idle, before the optimistic
  checkbox write reached IndexedDB.

Test status (all passing locally):

- core 80, server 70, client 52 vitest (202 unit/integration).
- Playwright 10 e2e, 40/40 with `--repeat-each 4 --workers 4`. New `e2e/update.spec.ts` runs its own
  server over a temp copy of `client/dist` (ports 4500+/4600+ worker index) and "deploys" build 2 by
  editing index.html and its precache revision in sw.js.
- eslint, prettier, tsc clean; bundle budget ok. CI green on b5004b1 (bundle + update flow).

Next steps (as of run 3; see run 4 below for the current list).

## Run 4 (Dec 14, 10:40 AM): device presence and README drift test

Done:

- Core: `DevicePresence` / `DevicesResponse` + hand-written `parseDevicesResponse` (drops malformed
  entries, caps at `MAX_DEVICES_LISTED` 200) so the client still carries no zod.
- Server: `presence` table (first/last seen, delivered cursor; MIN/MAX upserts so a late flush never
  rewinds), `OpStore.recordPresence` / `presence(space, limit)` in both stores (pending = other replicas'
  ops after the cursor still in the log, pushed = replica seq). `PresenceTracker` coalesces per device in
  memory and flushes in one tx every `PRESENCE_FLUSH_MS` (default 5000; 0 = every sync), on shutdown, and
  before `GET /api/devices`; failed flushes keep the batch. Hub accepts `&replica=` on `/ws` (validated)
  for the online flag. `GET /api/devices` adds `needsSnapshot` (cursor < compactedAt) and `online`.
- Client: `lib/presence.ts` (`httpDevices`, `lastSeenLabel` on the server clock, `backlogLabel`),
  `DevicesPanel` (`<details>`; fetches only when open, refreshes after each sync and every 15 s, keeps
  the last list with a note while offline or forced offline, shows fetch errors); runtime sends the
  replica id on the socket.
- `server/test/readme.test.ts`: every env var read in config.ts is in the README table and setting it
  to the documented default changes nothing; every route in app.ts/hub.ts is in the API table (verified
  it fails on a wrong PORT default and a missing route).
- smoke.sh: 13 checks (device presence). Bench: no change from presence (same range before/after on
  this machine, which ran ~25% slower than when the README numbers were taken; numbers left as is).

Test status (all passing locally):

- core 96, server 127, client 70 vitest (293 unit/integration).
- Playwright 11 e2e, 66/66 with `--repeat-each 6 --workers 4`.
- eslint, prettier, tsc clean; bundle 78.2 / 10.4 KiB gzip (budget 92 / 13). smoke.sh 13/13.

Next steps (as of run 4; see run 5 below for the current list).

## Run 5 (Dec 14, 4:40 PM): compaction watermark for active devices, forget device

Done:

- Stores (SQLite + memory, shared contract): `oldestActiveCursor(space, seenSince)` (uses the
  `presence_recent` index), `opsUpTo(space, pos)`, `forgetDevice(space, replica)`.
- `compactionPoint` in `server/src/compaction.ts`: fold up to the `COMPACT_RETAIN_OPS` point, lowered to
  the lowest cursor of devices seen within `COMPACT_DEVICE_WINDOW_MS` (default 7 days, 0 = off); skip
  when nothing new would be folded or the held fold is under `COMPACT_MIN_OPS`. Results carry
  `heldForDevices` (logged). `Compactor` takes a `beforeRun` hook; the app flushes buffered presence
  there so the watermark sees the latest cursors. The explicit admin compact ignores the watermark.
- `DELETE /api/admin/devices?space=…&replica=…` (admin token; 404/405/401/400 checks; flushes presence
  first so a buffered sync is forgotten too; 404 with `forgotten: false` for an unknown device).
  Shared `requireAdmin` for both admin routes.
- README: watermark section with a Mermaid diagram, env var + API rows, presence caveat (delivered
  cursor can be early, then the device takes the snapshot path). README drift test now accepts DELETE.
- smoke.sh: 14 checks (forget device).

Test status (all passing locally):

- core 96, server 145, client 70 vitest (311 unit/integration).
- Playwright 11 e2e, 22/22 with `--repeat-each 2 --workers 4`.
- eslint, prettier, tsc clean; bundle 78.2 / 10.4 KiB gzip (budget 92 / 13). smoke.sh 14/14 against
  the built server.

Next steps (as of run 5; see run 6 below).

## Run 6 (Dec 14, 10:40 PM): final polish

Done:

- Found+fixed: the README's `STATIC_DIR=client/dist npm start` served 404s for the app, because the
  root `start` script ran the server through `npm --workspace server` (cwd `server/`, so relative paths
  resolved there). `npm start` now runs `server/dist/main.js` from the repository root (same as the
  Dockerfile, Playwright and bench); README says paths are relative to the root. New README drift test
  fails if the start script goes back to a workspace or `cd`.
- New README screenshots (`scripts/screenshots.mjs`): devices named Laptop and Phone, so the conflicts
  panel reads "from Phone"; new `docs/devices.png` (Devices panel with the phone 1 change behind).
- Re-checked README numbers (test counts, smoke checks, bundle sizes).

Test status (all passing locally):

- core 96, server 146, client 70 vitest (312 unit/integration).
- Playwright 11 e2e, 22/22 with `--repeat-each 2 --workers 4`.
- eslint, prettier, tsc clean; bundle 78.2 / 10.4 KiB gzip (budget 92 / 13). smoke.sh 14/14.

The slot (Dec 13-14) is finished. Ideas if the project is picked up again: a metric for compaction held
for devices; per-user auth so the Devices panel could offer "forget"; a CRDT text type for task notes
(today notes are one LWW field).

## Improvement run (Dec 15, 3:20 AM): collaborative notes (text CRDT)

Done:

- `packages/core/src/text.ts`: an RGA sequence CRDT written from scratch. Character ids `(op HLC,
offset)`, insert-after-parent with newest-first siblings (linear scan, since an id is always larger
  than its parent's), tombstones without text, run-length JSON state (`{h, o, t | n, p}`), op deltas
  `{ins: [{a, s}], del: [[hlc, offset, count]]}`, `textDelta` (prefix/suffix diff by character id, never
  splits a surrogate pair), `joinText` (state join for snapshots), `checkTextDelta` (schema), legacy
  plain-string values convert deterministically (one run inserted at the start by that write).
- `TEXT_FIELDS` in `schema.ts` (tasks.notes). `applyOp` applies text edits (no conflicts, field metadata
  = newest op), `mergeDocState` joins text fields, `docValues`/`toTask` show the visible text, so
  `/api/docs`, the UI and tests keep seeing strings.
- Client: `LocalStore.write` turns a string for a text field into an edit against the current state
  (returns null when nothing changed); `updateTask(..., { notes, notesBase })` diffs a draft against the
  notes as they were on focus, so a remote edit that lands mid-typing is kept (TaskItem records the
  base on focus). Repairs after a refusal rebuild text fields as server state + pending outbox edits.
- Tests: core text suite (16: reachability incl. surrogates, idempotence, concurrent edits both orders,
  no interleaving, orphan parent, legacy conversion, 3-replica random causal delivery converges and
  equals the join, join laws, document-level merge and snapshot merge, schema); client: offline notes
  merge through the real service, unchanged notes write nothing, refused text edit + dependent edit
  converge, notes draft keeps remote edit, random 3-device property now includes notes + compactions;
  2 Playwright specs; smoke.sh 16 checks (notes merge, whole-string notes refused).
- README: "Notes merge as text" bullet, "Collaborative notes: a sequence CRDT" section + Mermaid,
  tombstone/size limits (4,000-char note after hundreds of random edits: ~1,000 runs / 58 KB, ~3 ms per
  edit, ~25 ms join), test table.

Test status: core 112, server 146, client 74 vitest (332); Playwright 13 (39/39 with
`--repeat-each 3 --workers 4`); eslint, prettier, tsc clean; bundle 80.2 / 12.3 KiB gzip (budget 92 / 13);
smoke.sh 16/16.

Next ideas: garbage-collect text tombstones once compaction proves every active device has seen the
delete; show who typed what (character ids already carry the replica).

## Improvement run (Dec 21, 3:20 AM): who wrote what in notes

Done:

- Core: `textAuthors(state)` splits the visible notes into runs by the device that inserted each
  character (the node id of the character's HLC is the replica id), skipping tombstones and merging
  neighbouring runs by the same device; legacy plain-string notes are credited to their writer.
- Client: `NotesAuthors` (tinted spans with a "Typed on Phone" tooltip, legend with each device's
  character count, six tints by first appearance) and a "Who wrote what" / "Edit notes" toggle in
  `TaskItem` (shown only for non-empty notes that are not being edited). App passes the replica id and
  device names. New `docs/authors.png` from `scripts/screenshots.mjs` (other screenshots unchanged).
- Tests: core 4 (concurrent edits credited, deletes skipped and runs merged, legacy + unreadable id,
  property: runs add up to the visible text with no two neighbours by the same device), client 4
  (component + TaskItem toggle), Playwright notes-merge spec now checks the authors view on the phone.
- Tried first and set aside: garbage-collecting text tombstones in snapshots. Removing whole dead
  subtrees is order-safe (a property test showed it), but it saves only ~3-13% because mid-run
  deletes stay as parents, and a device that missed a delete would keep the character visible after
  joining a snapshot without its tombstone. README design notes now say what collection needs.

Test status: core 116, server 146, client 78 vitest (340); Playwright 13 (26/26 with `--repeat-each 2
--workers 4`); eslint, prettier, tsc clean; bundle 80.7 / 12.3 KiB gzip (budget 92 / 13).

Next ideas: multi-hunk `textDelta` (two changes far apart in one save re-insert the text between them);
tombstone collection with snapshot merges that replace text fields instead of joining them.

## Improvement run (Dec 29, 1:20 PM): private spaces and invite links

Done:

- Core `access.ts`: roles viewer < editor < owner, key format, WebSocket subprotocol and close code, hand-written
  response parsers; `createKeySchema` (zod, server only); `SyncResponse.access` in private spaces.
- Server: `AccessControl` (`server/src/access.ts`) over a `space_keys` table (SHA-256 of the key, role, label) in both
  stores. A space is open until its first owner key. `GET /api/access`, `GET|POST|DELETE /api/keys`; sync, docs,
  devices, stats and `/ws` check the key (401 / 403) before anything is stored. Revoking a key, or making a space
  private, closes the sockets concerned (4401). `ADMIN_TOKEN` acts as an owner key everywhere; the default space
  can only be made private with it; the last owner key cannot be revoked. Metric `ofs_access_denied_total`.
- Client: `SpaceAccess` (`lib/access.ts`) keeps the key in IndexedDB `meta` (so the service worker has it), takes it
  from `#key=` and strips the address bar, never swaps a key for a weaker one, saves the owner key before claiming.
  Controller state `locked` (401: no retries until the key changes). The engine sends no ops with a view-only key
  and holds the outbox. `AccessPanel` + `LockedBanner`; view-only UI.
- Existing databases need no migration step (new table, optional `meta` fields); existing spaces stay open.

Test status: core 128, server 163, client 95 vitest (386); Playwright 16 (64/64 with `--repeat-each 4 --workers 4`);
eslint, prettier, tsc clean; bundle 83.7 / 12.5 KiB gzip (budget 92 / 13); smoke.sh 18/18.

Next ideas: bind a replica id to the key that first used it (an editor can still push as another replica id);
multi-hunk `textDelta`; expiring invite links.
