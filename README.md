# Offline-first sync PWA

[![CI](https://github.com/mananbatraa/offline-first-sync-pwa/actions/workflows/ci.yml/badge.svg)](https://github.com/mananbatraa/offline-first-sync-pwa/actions/workflows/ci.yml)

A task-list **Progressive Web App that works fully offline** and syncs across tabs and devices
through a small **Node/TypeScript sync server with an append-only operation log**. Concurrent edits
are merged **per field with last-writer-wins on hybrid logical clocks**, and **version vectors** tell
real conflicts apart from ordinary edits so the UI can show what was overwritten and bring it back.

Everything on the sync path is written from scratch: the clock, the merge, the outbox, the protocol,
the server log and the scheduler. Libraries are used only for the plumbing around it (React, `idb`,
Workbox precaching, `ws`, `zod`).

| Offline: edits wait in the outbox          | Back online: merged, with the conflict explained       |
| ------------------------------------------ | ------------------------------------------------------ |
| ![The app while offline](docs/offline.png) | ![The app after syncing a conflict](docs/conflict.png) |

## What it does

- **Local first.** Every edit is written to IndexedDB first (document, outbox entry and clock in one
  transaction), so the UI never waits for the network and nothing is lost if the tab closes.
- **Works with no network.** A Workbox service worker precaches the app shell; reloading offline opens
  the app from cache with your data from IndexedDB.
- **Background Sync.** When an edit cannot be sent, the page registers a Background Sync tag. The
  browser wakes the service worker when connectivity returns, even with every tab closed, and the
  service worker pushes the outbox itself (same sync engine, same IndexedDB).
- **Live across devices.** The server pokes open clients over a WebSocket when its log grows; they
  pull immediately. Writes always go over `POST /api/sync`, which is idempotent and works the same from
  a page or the service worker.
- **Multi-tab.** Tabs share one database and one replica id. A `BroadcastChannel` tells other tabs to
  re-read; the Web Locks API makes sure only one context syncs a space at a time.
- **Conflicts you can see.** Two devices edit the same task offline: different fields both survive,
  the same field keeps the later edit, and the overwritten value is listed with a one-click restore.
- **Spaces.** `?space=team-1` gives an independent dataset (own log, own pokes, own IndexedDB
  database). Tests use one space each.

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (one device = one replica)"]
    direction TB
    UI["React UI<br/>(optimistic, drafts while editing)"]
    LS[("IndexedDB<br/>docs · outbox · meta(clock, vv, cursor)<br/>conflicts · rejected")]
    CTL["SyncController<br/>when: writes, online, poke,<br/>visibility, backoff + jitter"]
    ENG["SyncEngine<br/>push outbox, pull pages"]
    SW["Service worker<br/>Workbox precache +<br/>Background Sync handler"]
    BC{{"BroadcastChannel<br/>+ Web Locks"}}
    UI -- "write(): one tx" --> LS
    UI --> CTL --> ENG
    ENG <--> LS
    SW --> ENG
    UI <-.-> BC <-.-> SW
  end
  subgraph Server["Sync server (Node 22, TypeScript)"]
    direction TB
    API["POST /api/sync<br/>validate (zod) · skew guard"]
    LOG[("SQLite (node:sqlite)<br/>ops (append-only log) · replicas(seq)<br/>docs (merged) · rejected")]
    HUB["WebSocket hub<br/>/ws?space=…"]
    API --> LOG
    API -- "log grew" --> HUB
  end
  ENG -- "push ops + cursor" --> API
  API -- "accepted · rejected · others' ops" --> ENG
  HUB -- "poke {head}" --> CTL
```

The repository is an npm workspace with three packages:

| Package                          | What it holds                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [`packages/core`](packages/core) | Hybrid logical clock, version vectors, the per-field LWW merge (`applyOp`), the task schema and the wire protocol.   |
| [`server`](server)               | `SyncService` (protocol logic), `SqliteStore` / `MemoryStore` (op log), HTTP + static files, WebSocket hub, metrics. |
| [`client`](client)               | `LocalStore` (IndexedDB), `SyncEngine`, `SyncController`, service worker, React UI.                                  |

### One sync round trip

```mermaid
sequenceDiagram
  participant T as Tab (or service worker)
  participant DB as IndexedDB
  participant S as Sync server
  participant O as Other device
  T->>DB: write(): doc + outbox op + clock, one transaction
  T->>S: POST /api/sync {replica, cursor, ops: outbox}
  S->>S: validate each op, check seq = last + 1, skew guard
  S->>S: append to log + merge into docs (one SQLite tx)
  S-->>T: {accepted, rejected, repairs, ops after cursor (others'), cursor, head}
  T->>DB: drop acked ops, apply others' ops, advance cursor (one tx)
  S--)O: WebSocket poke {head}
  O->>S: POST /api/sync {cursor}
  S-->>O: the new ops
```

## Conflict resolution

Each document is a map of fields; each field is a **last-writer-wins register**. An operation sets
one or more fields of one document and carries:

- `hlc`: a [hybrid logical clock](https://cse.buffalo.edu/tech-reports/2014-04.pdf) timestamp
  `(wall ms, counter, replica id)`, encoded so plain string comparison is the total order;
- `deps`: the author's **version vector** just before the write (its causal context);
- `replica` + `seq`: a per-device counter with no gaps.

**Who wins.** For each field, the write with the larger HLC wins. The HLC follows physical time when
clocks are sane, never runs backwards on one device, and always moves past every timestamp the
device has received, so a write made _after seeing_ another always has a larger timestamp. Choosing a
maximum is commutative, associative and idempotent, so every replica converges to the same state in
any delivery order. That is the property the tests check hardest (see below).

**Is it a conflict?** Larger-HLC-wins alone cannot tell "Bob edited the title after reading Alice's
edit" from "Alice and Bob both edited it offline". The version vector can: the incoming write is an
ordinary edit if its `deps` already include the current winner (`deps[winner.replica] >= winner.seq`),
otherwise the two were concurrent. Concurrent writes with different values are recorded as a conflict
`{field, kept, discarded}` and shown in the UI, which can restore the discarded value as a new write.

**Why per field.** A device that renames a task and another that ticks it off did not conflict; a
whole-document LWW would silently drop one of those edits. Per-field registers keep both, and only a
true same-field race needs a winner.

**Why not a full CRDT library.** Tasks are records of scalar fields, so a map of LWW registers is the
CRDT that fits; text-level merging of a title (sequence CRDT) would be overkill. The merge is ~60
lines in [`packages/core/src/ops.ts`](packages/core/src/ops.ts) and fully property-tested.

**Deletes** are a `deleted` field (a tombstone), so deleting and restoring sync like any other edit,
and an edit racing a delete is not lost (it is visible in the Trash and comes back on restore).

### Guarantees the server provides

- **Causal order.** A replica's ops must arrive with `seq = last + 1`, and a client only ever pushes
  writes made after everything it pulled. Appending in arrival order therefore makes the log a causal
  order, and clients apply it front to back. (The conflict check relies on this.)
- **Idempotent pushes.** An op the server already has is acknowledged again, never appended twice, so a
  response lost on the way back is harmless: the client just retries. A _different_ op reusing a
  sequence number is refused.
- **Clock-skew guard.** An op stamped more than `MAX_CLOCK_SKEW_MS` (default 5 minutes) ahead of the
  server is refused, so one device with a broken clock cannot win every future conflict.
- **Refusals do not wedge a device.** A refused op (invalid field, skew) still uses up its sequence
  number. The response lists it with the server's state of the affected document (`repairs`), and the
  client drops it from the outbox, reverts the fields it had written and shows it under "Changes the
  server refused".
- **Atomicity.** Append, per-replica sequence and merged document update happen in one `BEGIN
IMMEDIATE` SQLite transaction (`synchronous=FULL`, WAL).

## Running it

Requires Node 22.13+ (for the built-in `node:sqlite`).

```bash
npm install
npm run build
STATIC_DIR=client/dist npm start          # http://127.0.0.1:8787
```

Open the URL in two browsers (or a normal and a private window) to get two devices, and use
DevTools → Network → Offline or the app's **Work offline** switch to create conflicts.

Development with hot reload (Vite proxies `/api` and `/ws` to the server):

```bash
npm run dev                               # server on :8787, app on http://localhost:5173
```

The service worker is only registered in production builds (`npm run build`), so use `npm start` to
try offline mode.

With Docker:

```bash
docker compose up --build                 # http://localhost:8787, log stored in a volume
```

### Configuration

| Variable            | Default        | Meaning                                                         |
| ------------------- | -------------- | --------------------------------------------------------------- |
| `HOST`              | `127.0.0.1`    | Interface to bind (`0.0.0.0` in the Docker image).              |
| `PORT`              | `8787`         | HTTP / WebSocket port.                                          |
| `DB_PATH`           | `data/sync.db` | SQLite file for the operation log, or `:memory:`.               |
| `STATIC_DIR`        | (empty)        | Built PWA to serve (`client/dist`); empty serves the API only.  |
| `MAX_BODY_BYTES`    | `2097152`      | Largest accepted request body.                                  |
| `MAX_CLOCK_SKEW_MS` | `300000`       | Refuse ops stamped further than this ahead of the server clock. |
| `WS_HEARTBEAT_MS`   | `30000`        | WebSocket ping interval; dead sockets are dropped.              |
| `LOG_REQUESTS`      | `false`        | Log one line per HTTP request.                                  |

### HTTP API

| Endpoint                                 | Purpose                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| `POST /api/sync`                         | Push outbox + pull others' ops after `cursor` (see `packages/core/src/protocol.ts`). |
| `GET /ws?space=…`                        | WebSocket; server sends `hello` and `poke {head}` (receive-only).                    |
| `GET /api/docs?space=…&collection=tasks` | Merged documents, with per-field winners (debugging, tests).                         |
| `GET /api/stats?space=…`                 | Log head, store counts, WebSocket clients.                                           |
| `GET /metrics`                           | Prometheus metrics (requests, ops appended/duplicate/rejected, latency).             |
| `GET /healthz`                           | Liveness.                                                                            |

## Tests

```bash
npm test                 # vitest in all three packages
npx playwright test      # end-to-end against the production build (run npm run build first)
npm run lint && npm run typecheck && npm run format:check
```

| Suite                    | Tests | Highlights                                                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` (vitest) |    49 | HLC monotonicity and causality (fast-check); version-vector join laws; merge commutativity for any delivery order; a randomized 3-replica simulation with skewed, backwards clocks that must converge with the server.                                                                                                                          |
| `server` (vitest)        |    42 | Same store contract run against SQLite and memory (duplicates, gaps, refusals, rollback, persistence); protocol paging and skew guard; HTTP errors (400/405/413/415), static caching, path traversal, WebSocket pokes per space.                                                                                                                |
| `client` (vitest)        |    34 | IndexedDB store with `fake-indexeddb` (atomic writes, two tabs racing for sequence numbers, repairs); engine against the real sync service in-process (lost responses, batching, random 3-device interleavings converge); controller timing with fake timers (debounce, backoff with jitter, pokes, reconnects); React UI with Testing Library. |
| Playwright (Chromium)    |     6 | Reload offline from the service worker; offline edits sync on reconnect; two devices edit the same task offline and converge with the conflict shown and restorable; tabs share data while offline; **Background Sync fired through the DevTools protocol** pushes the outbox with the page itself offline.                                     |

CI (GitHub Actions) runs lint, format, type-check, unit tests and build, then the Playwright suite,
then builds the Docker image and runs [`scripts/smoke.sh`](scripts/smoke.sh) against it (including a
restart to check the log survives on the volume).

## Design notes and limits

- **Operation log, not snapshots.** Clients exchange operations, never whole documents, so a push is
  small and idempotent and the server can answer "what changed since position N" with one indexed
  range scan. The cost is a log that grows forever; compaction (snapshot + truncate, with new clients
  bootstrapping from the snapshot) is the planned next step.
- **Version vectors grow with the number of devices** that ever wrote to a space. That is fine for a
  personal or team task list; a system with thousands of writers would prune entries for replicas
  that have been compacted away.
- **Causal delivery is assumed for conflict classification only.** Convergence does not depend on it;
  the property tests apply operations in arbitrary orders.
- **Background Sync** is a Chromium feature. Other browsers fall back to syncing when the app is open
  (on `online`, on focus, on WebSocket pokes and every 60 s).
- **Security.** Spaces are not authenticated: anyone who knows a space id can read and write it. A real
  deployment would put the sync endpoint behind auth and map users to spaces. The server does validate
  every op against the task schema, bounds sizes, and sends a strict CSP.

## Project layout

```
packages/core/src   hlc.ts · version-vector.ts · ops.ts (merge) · schema.ts · protocol.ts
server/src          sync-service.ts · store.ts (SQLite) · memory-store.ts · app.ts (HTTP) · hub.ts (WS) · metrics.ts
client/src          lib/local-store.ts · lib/sync-engine.ts · lib/controller.ts · sw.ts · App.tsx · components/
e2e/                Playwright specs
scripts/            smoke.sh · screenshots.mjs
```

## License

MIT
