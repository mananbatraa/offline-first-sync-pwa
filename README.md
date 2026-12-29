# Offline-first sync PWA

[![CI](https://github.com/mananbatraa/offline-first-sync-pwa/actions/workflows/ci.yml/badge.svg)](https://github.com/mananbatraa/offline-first-sync-pwa/actions/workflows/ci.yml)

A task-list **Progressive Web App that works fully offline** and syncs across tabs and devices
through a small **Node/TypeScript sync server with an append-only operation log**. Concurrent edits
are merged **per field with last-writer-wins on hybrid logical clocks**, and **version vectors** tell
real conflicts apart from ordinary edits so the UI can show what was overwritten and bring it back.
Task notes are **collaborative text** (a sequence CRDT): two devices that edit the same notes offline
both keep their edits.

Everything on the sync path is written from scratch: the clock, the merge, the text CRDT, the outbox, the protocol,
the server log and the scheduler. Libraries are used only for the plumbing around it (React, `idb`,
Workbox precaching, `ws`, and `zod` on the server only).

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
- **Notes merge as text.** Notes are not a last-writer-wins value: one device adds "at 9" to "Call the
  plumber", another adds "by Friday" to "Pay rent", and after syncing both read "Call the plumber at 9.
  Pay rent by Friday." with nothing to restore. Operations carry only the edit (" by Friday" after a
  character id), and a draft being typed is applied to the notes as they were when typing began, so
  another device's edit that arrives meanwhile is kept, not undone ([details](#collaborative-notes-a-sequence-crdt)).
- **Who wrote what.** "Who wrote what" tints each stretch of a task's notes by the device that typed it,
  with a legend of each device's share. Nothing extra is stored or synced for it: every character's id
  already holds the HLC of the operation that inserted it, and an HLC's node id is the replica id
  (`textAuthors` in [`text.ts`](packages/core/src/text.ts)). Deleted text is skipped, and text from
  before notes were collaborative is credited to the device that wrote it.

  <img src="docs/authors.png" alt="A task's notes with the laptop's text tinted blue and the phone's 'and bathroom' tinted orange, and a legend: this device 75 characters, Phone 13 characters" width="560">

- **Log compaction.** The server folds old operations into a snapshot; new or long-offline devices
  bootstrap from it in resumable pages instead of replaying history (20x fewer bytes at 100k ops).
- **Updates on your terms.** A new deploy installs its service worker in the background, and open tabs
  show "a new version is available" instead of having their code swapped underneath them. Reload
  activates it (unsynced writes are safe in the outbox); other tabs keep their state and offer the
  same reload. The first visit installs and takes over at once.
- **Named devices.** A device can name itself ("Work laptop"); the name syncs like any document, so
  conflicts read "kept … from Phone" rather than a replica id. The server only lets a device name itself.
- **Device presence.** A Devices panel lists every device in the space from the server's point of view:
  online now (open WebSocket), when it last synced, how many of the others' changes it still has to
  download, and whether it will catch up from a snapshot. Before you pick up the tablet you left in a
  drawer, you can see that it is 12 changes behind. Presence is recorded per sync in memory and written
  to SQLite in batches (`PRESENCE_FLUSH_MS`), so a busy device does not pay a durable write per page.

  <img src="docs/devices.png" alt="The Devices panel: this device online and up to date, the phone last synced just now with 1 change to download" width="560">

- **Small client.** 84 KiB gzipped JavaScript and a 12 KiB service worker. Wire validation (`zod`)
  lives in `@ofs/core/validation`, which only the server imports; CI fails if the bundle grows past its
  budget or `zod` leaks back in ([`scripts/check-bundle.mjs`](scripts/check-bundle.mjs)).
- **Spaces.** `?space=team-1` gives an independent dataset (own log, own pokes, own IndexedDB
  database). Tests use one space each.
- **Private spaces and invite links.** A space is open until someone presses "Make this space private".
  From then on it needs a key, handed out as links that allow viewing, editing or owning, and that an owner
  can revoke one by one; revoking closes that link's live connections at once. A device that loses access keeps
  its data and unsent edits, and sends them if it gets a new link ([details](#private-spaces)).

  <img src="docs/sharing.png" alt="The Sharing panel of a private space: a form to create a link, the new link, and three keys: this laptop (owner), Anna (can edit) and Parents (can view), with Revoke buttons" width="560">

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
    SNAP[("snapshots · snapshot_docs<br/>(compacted log prefix)")]
    CMP["Compactor<br/>keep newest N ops, fold the rest"]
    HUB["WebSocket hub<br/>/ws?space=…&replica=…"]
    PRS["PresenceTracker<br/>last sync + cursor per device,<br/>batched writes"]
    DEV["GET /api/devices<br/>last seen · backlog · online"]
    API --> LOG
    API -- "record" --> PRS -- "flush, one tx" --> LOG
    DEV --> LOG
    DEV -. "online?" .-> HUB
    CMP -- "fold + delete, one tx" --> LOG
    CMP --> SNAP
    API -- "cursor older than snapshot" --> SNAP
    API -- "log grew" --> HUB
  end
  ENG -- "push ops + cursor" --> API
  API -- "accepted · rejected · others' ops<br/>(or a snapshot page)" --> ENG
  HUB -- "poke {head}" --> CTL
  UI -- "Devices panel" --> DEV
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

**Why not a full CRDT library.** Tasks are records of mostly scalar fields, so a map of LWW registers
is the CRDT that fits them, and a one-line title is short enough that "keep the later one, offer the
other back" is the right answer. Notes are the exception (below). The register merge is ~60 lines in
[`packages/core/src/ops.ts`](packages/core/src/ops.ts), the text CRDT ~300 in
[`packages/core/src/text.ts`](packages/core/src/text.ts), both property-tested.

**Deletes** are a `deleted` field (a tombstone), so deleting and restoring sync like any other edit,
and an edit racing a delete is not lost (it is visible in the Trash and comes back on restore).

### Collaborative notes: a sequence CRDT

With a last-writer-wins register, two people editing the same notes offline always lose one edit
(the app would list it as a conflict to restore by hand). Notes are therefore an
[RGA](https://doi.org/10.1016/j.jpdc.2010.12.006) sequence, written from scratch in
[`text.ts`](packages/core/src/text.ts) and plugged into the same operations, log, snapshots and
IndexedDB as every other field (`TEXT_FIELDS` in `schema.ts` marks which fields are text).

- **Character ids.** Every character an operation inserts gets the id `(op HLC, offset)`. It is
  inserted _after_ another character (by id) or at the start. Deleting only marks a character as a
  tombstone, so a concurrent insert next to it still finds its place.
- **Order.** Characters inserted after the same character are ordered newest first. An operation's
  HLC is larger than everything its author had seen, so a character's id is always larger than the
  one it follows, and inserting is a scan: go to the parent, skip every following character with a
  larger id (newer siblings and everything inside them), insert. The result is the same on every
  replica in any delivery order, and two runs typed at the same spot are never interleaved.
- **Edits, not values.** The client keeps a textarea draft and, on save, diffs it against the notes
  _as they were on focus_ (`textDelta`): one delete by character ids and one insert after the last
  unchanged character. Characters another device added meanwhile are not in that base, so the edit
  neither deletes nor moves them. The operation is `{"ins":[{"a":[hlc,25],"s":" by Friday"}]}`, not the
  whole text; the server validates its shape and size like any field.
- **Snapshots.** A text field's state is plain JSON (runs of characters with their first id and parent;
  deleted runs keep only their length), so the merged document, the snapshot and IndexedDB store it
  as is. Merging a snapshot joins states (`joinText`: union of characters, deleted if either side
  deleted it), which is commutative, associative, idempotent and equal to replaying the operations.
- **Old data and refused edits.** A notes value written as a plain string before this change becomes
  one run inserted at the start by that write, the same on every replica. If the server refuses an
  operation, its characters never exist there; a later edit positioned after one of them goes to the
  start, identically everywhere, and the client rebuilds the field as the server's text plus its
  still-pending edits.

```mermaid
flowchart LR
  B["base on both devices:<br/>Call the plumber. Pay rent."] --> L["laptop (offline):<br/>insert ' at 9' after 'r' of plumber"]
  B --> P["phone (offline):<br/>insert ' by Friday' after 't' of rent"]
  L --> M["after sync, everywhere:<br/>Call the plumber at 9. Pay rent by Friday."]
  P --> M
```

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
  client drops it from the outbox, reverts the fields it had written (a text field becomes the
  server's text plus the device's edits still waiting to be sent) and shows it under "Changes the
  server refused".
- **Atomicity.** Append, per-replica sequence and merged document update happen in one `BEGIN
IMMEDIATE` SQLite transaction (`synchronous=FULL`, WAL).

### Log compaction

An operation log grows forever, and a new device would have to replay all of it. The server
therefore compacts each space in the background (`COMPACT_INTERVAL_MS`): it keeps the newest
`COMPACT_RETAIN_OPS` operations, and folds everything older into a **snapshot** (the merged documents
as of log position `at`, plus the version vector of every folded operation), deleting those log
entries, all in one SQLite transaction.

**Devices in active use are never pushed onto the snapshot path.** Retaining a fixed number of ops is
not enough on its own: a phone that synced this morning, on a busy space, could find its cursor folded
away and have to download every document again. So the fold also stops at the lowest cursor among
devices seen within `COMPACT_DEVICE_WINDOW_MS` (default 7 days), read from the device presence table
(`compactionPoint` in `server/src/compaction.ts`; the job flushes buffered presence first). A device
that has not synced for longer than the window stops holding the log back, and an admin can drop a
retired device right away with `DELETE /api/admin/devices`. The log stays bounded: every device in the
window advances its cursor on each sync, so what is held back is at most a week of writes. The explicit
`POST /api/admin/compact` ignores the watermark, because an operator asked for that fold.

```mermaid
flowchart LR
  subgraph log["Operation log of one space (positions)"]
    direction LR
    F["1 … 25<br/>folded into the snapshot"] --> H["26 … 40<br/>held: phone (seen 2 h ago) is at 25"] --> R["41 … 50<br/>COMPACT_RETAIN_OPS newest"]
  end
  O["old laptop, seen 3 weeks ago, at 3<br/>outside the window: not counted"] -.-> F
```

```mermaid
sequenceDiagram
  participant N as New or long-offline device
  participant S as Sync server
  N->>S: POST /api/sync {cursor: 0, ops: outbox}
  Note over S: cursor < snapshot.at: the ops it needs are gone
  S-->>N: {accepted, ops: [], snapshot: {at, vv, docs[0..500], next}, cursor: 0}
  N->>N: merge docs field by field, remember {at, next} in meta (one tx)
  N->>S: POST /api/sync {cursor: 0, snapshot: {at, after: next}}
  S-->>N: {snapshot: {docs[500..], next: null}, cursor: at}
  N->>N: merge, vv := vv ⊔ snapshot.vv, cursor := at
  N->>S: POST /api/sync {cursor: at}
  S-->>N: ops after the snapshot, as usual
```

Why this stays correct:

- **Merging a snapshot equals replaying its operations.** Per-field LWW is a join (max by HLC), and so
  is the text CRDT (`joinText`), so
  folding a log prefix into documents and merging those into a device gives the same state as applying
  every operation (`mergeDocState`; a fast-check property checks prefix-snapshot + suffix ops ≡ all
  ops, and the 3-replica simulation converges with random compactions interleaved).
- **Pending local edits survive.** A device that was offline across a compaction keeps its outbox;
  the snapshot merges into its documents field by field, so its newer writes keep winning and are
  pushed as usual. Conflicts are still classified: an overwrite is reported when the losing write
  was unknown to the other side (the snapshot's version vector does not cover a pending local write,
  or the device's vector does not cover a snapshot field).
- **Causal context is kept.** The snapshot's version vector becomes the device's, so its next edits
  carry deps that cover everything folded in, and other devices do not see false conflicts.
- **Paging is consistent and resumable.** Snapshots are immutable until the next compaction, pages are
  keyed by `(collection, id)`, and the continuation is stored in IndexedDB with the merged pages, so an
  interrupted download resumes where it stopped. If the server compacted again meanwhile, the read
  restarts on the new snapshot (merging is idempotent, so pages already applied do no harm).
- **Retries still work.** Per-replica sequence numbers are not compacted, so a retried push of a
  folded operation is acknowledged as a duplicate. (What is lost is the check that a _different_
  operation reuses that sequence number; a correct client never does that.)

## Private spaces

A key is a **bearer capability**: 256 random bits that carry one role. There are no accounts or passwords,
which fits an app that must open with no network and has nothing else to know about its users.

| Role   | Pull, list devices | Push edits | Create and revoke keys |
| ------ | :----------------: | :--------: | :--------------------: |
| viewer |        yes         |            |                        |
| editor |        yes         |    yes     |                        |
| owner  |        yes         |    yes     |          yes           |

```mermaid
sequenceDiagram
  participant A as Owner's device
  participant S as Sync server
  participant B as Guest's device
  A->>A: make a random key, save it in IndexedDB
  A->>S: POST /api/keys {role: owner, key}
  Note over S: space is now private<br/>stores SHA-256(key), closes keyless sockets
  B->>S: POST /api/sync (no key)
  S-->>B: 401: the app locks, edits stay in the outbox
  A->>S: POST /api/keys {role: editor, key: K}
  A--)B: link /?space=team#key=K (chat, email)
  B->>B: save K in IndexedDB, drop it from the address bar
  B->>S: POST /api/sync, Authorization: Bearer K
  S-->>B: outbox accepted, others' ops, access: editor
```

- **Where the key travels.** It is in the link's fragment, which browsers do not send to servers, then in the
  `Authorization` header. A browser cannot set headers on a WebSocket, so there it is offered as a second
  subprotocol (`ofs, <key>`; the server answers `ofs` only). It never appears in a URL the server could log.
- **What the server stores.** The SHA-256 of each key, its role and label. A fast hash is enough because a
  random 256-bit key cannot be guessed the way a password can.
- **Losing the answer is safe.** The owner's device picks its key and saves it _before_ asking. If the response
  to "make private" is lost, the space may already be closed, and that saved key is the one that opens it.
- **A weaker link never replaces a stronger key.** An owner who tries out the view-only link they just made
  keeps the owner key. A link does replace a key that has been revoked.
- **Refused is not rejected.** 401 and 403 are decided before any operation is stored, so sequence numbers are not
  used up and the outbox stays intact. The app stops retrying on 401 (it would only fail again) until the key changes.
  With a view-only key it goes on pulling and holds back edits made earlier.
- **Nobody gets stuck.** The last owner key cannot be revoked, and `ADMIN_TOKEN` counts as an owner key in every
  space, so an operator can issue a new one. The default space can only be made private with that token,
  because everyone who opens the app without `?space=` shares it.

What this does not do: revoking a link stops syncing but cannot erase what a device already downloaded; data is
not end-to-end encrypted, so the server's operator can read it; and keys identify links, not people, so two editors
are only as distinguishable as their replica ids, which a modified client could fake. An open space can be claimed by
anyone who knows its name, which is no more than they could already do to its contents.

## Running it

Requires Node 22.13+ (for the built-in `node:sqlite`).

```bash
npm install
npm run build
STATIC_DIR=client/dist npm start          # http://127.0.0.1:8787
```

`npm start` runs from the repository root, so `STATIC_DIR` and `DB_PATH` (default `data/sync.db`) are
relative to it. Open the URL in two browsers (or a normal and a private window) to get two devices, and use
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

| Variable                   | Default        | Meaning                                                                              |
| -------------------------- | -------------- | ------------------------------------------------------------------------------------ |
| `HOST`                     | `127.0.0.1`    | Interface to bind (`0.0.0.0` in the Docker image).                                   |
| `PORT`                     | `8787`         | HTTP / WebSocket port.                                                               |
| `DB_PATH`                  | `data/sync.db` | SQLite file for the operation log, or `:memory:`.                                    |
| `STATIC_DIR`               | (empty)        | Built PWA to serve (`client/dist`); empty serves the API only.                       |
| `MAX_BODY_BYTES`           | `2097152`      | Largest accepted request body.                                                       |
| `MAX_CLOCK_SKEW_MS`        | `300000`       | Refuse ops stamped further than this ahead of the server clock.                      |
| `WS_HEARTBEAT_MS`          | `30000`        | WebSocket ping interval; dead sockets are dropped.                                   |
| `LOG_REQUESTS`             | `false`        | Log one line per HTTP request.                                                       |
| `COMPACT_INTERVAL_MS`      | `300000`       | How often to compact the log; `0` turns background compaction off.                   |
| `COMPACT_RETAIN_OPS`       | `10000`        | Newest operations per space that always stay in the log.                             |
| `COMPACT_MIN_OPS`          | `1000`         | Compact a space only once at least this many ops can be folded.                      |
| `COMPACT_DEVICE_WINDOW_MS` | `604800000`    | Devices seen within this window keep the log after their cursor; `0` turns that off. |
| `ADMIN_TOKEN`              | (empty)        | Bearer token for the `/api/admin/*` endpoints (16+ chars); empty disables them.      |
| `PRESENCE_FLUSH_MS`        | `5000`         | How often device presence is written to SQLite; `0` writes on every sync.            |

### HTTP API

| Endpoint                                      | Purpose                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POST /api/sync`                              | Push outbox + pull others' ops after `cursor` (see `packages/core/src/protocol.ts`).                         |
| `GET /ws?space=…&replica=…`                   | WebSocket; server sends `hello` and `poke {head}` (receive-only). `replica` marks the device online.         |
| `GET /api/devices?space=…`                    | Devices seen in the space: first/last sync, delivered cursor, pending ops, needs snapshot, online.           |
| `GET /api/docs?space=…&collection=tasks`      | Merged documents, with per-field winners (debugging, tests).                                                 |
| `GET /api/stats?space=…`                      | Log head, snapshot position, store counts, WebSocket clients.                                                |
| `POST /api/admin/compact?space=…&retain=N`    | Compact now, keeping the newest `N` ops (default 0). Needs `Authorization: Bearer $ADMIN_TOKEN`.             |
| `DELETE /api/admin/devices?space=…&replica=…` | Forget a device: it leaves the devices list and stops holding back compaction (404 if unknown). Admin token. |
| `GET /metrics`                                | Prometheus metrics (requests, ops appended/duplicate/rejected/compacted, snapshot docs served, latency).     |
| `GET /api/access?space=…`                     | Whether the space is private and what the caller's key allows.                                               |
| `GET /api/keys?space=…`                       | The space's keys: id, role, label, creation time, never the key. Owner only.                                 |
| `POST /api/keys`                              | Create a key: `{space, role, label?, key?}`. The first one must be an owner key and makes the space private. |
| `DELETE /api/keys?space=…&id=…`               | Revoke a key and close its WebSockets (404 if unknown, 409 for the last owner key). Owner only.              |
| `GET /healthz`                                | Liveness.                                                                                                    |

In a private space, `/api/sync`, `/ws` and every `?space=` endpoint above need a key: `Authorization: Bearer <key>`
(subprotocols `ofs, <key>` for `/ws`). The answer is 401 without a valid key and 403 when its role is too low.

## Tests

```bash
npm test                 # vitest in all three packages
npx playwright test      # end-to-end against the production build (run npm run build first)
npm run lint && npm run typecheck && npm run format:check
```

| Suite                    | Tests | Highlights                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------ | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` (vitest) |   128 | HLC monotonicity and causality (fast-check); version-vector join laws; merge commutativity for any delivery order; a randomized 3-replica simulation with skewed, backwards clocks that must converge with the server, also with random log compactions; snapshot of a prefix + remaining ops ≡ all ops; the hand-written client message parser agrees with the zod schema; device-name rules; the devices-list parser drops malformed entries; text CRDT: any edit sequence reaches its target (UTF-16 surrogate pairs intact), 3 replicas editing text at random positions converge under random causal delivery and equal the join of their states, `joinText` join laws, concurrent runs at one spot are not interleaved, the schema refuses whole strings and malformed edits; authorship runs always add up to the visible text and credit concurrent edits to their devices; roles, key requests and the access parsers.                                                                                                                                                                                                                               |
| `server` (vitest)        |   163 | Same store contract run against SQLite and memory (duplicates, gaps, refusals, rollback, persistence, compaction, snapshot paging, retries of folded ops); protocol paging, snapshot continuation and restart, skew guard; compaction policy and timer, including the device watermark (recently seen devices hold the fold at their cursor, old ones do not, minOps still applies); HTTP errors (400/401/405/413/415), admin endpoints (compact, forget a device), static caching, path traversal, WebSocket pokes per space; device presence (store contract, batched flushes that only move forward and retry after a failed write, online via the socket, snapshot flag); README drift (every env var with its real default, every route, the run command); private spaces: the full role × endpoint matrix, a refused push leaves no trace, keys never reach the database file, idempotent claims, sockets closed on revocation.                                                                                                                                                                                                                         |
| `client` (vitest)        |    95 | IndexedDB store with `fake-indexeddb` (atomic writes, two tabs racing for sequence numbers, repairs); engine against the real sync service in-process (lost responses, batching, random 3-device interleavings converge (titles, flags and notes text, with random compactions), offline notes edits merge with no conflict, a refused text edit and a later edit built on it still converge, a notes draft keeps a remote edit that landed while typing, snapshot bootstrap over pages, resuming an interrupted snapshot, offline edits across a compaction); controller timing with fake timers (debounce, backoff with jitter, pokes, reconnects); React UI with Testing Library (including the notes authors view and legend, naming the device and the Devices panel: backlog, refresh after a sync, last list kept offline, fetch errors); the service worker update watcher against fake registrations (first install, waiting worker, another tab applying the update); access: locked and view-only devices hold their edits and send them later, a weaker link never replaces the owner key, a lost "make private" answer, no retries while locked. |
| Playwright (Chromium)    |    16 | Reload offline from the service worker; offline edits sync on reconnect; two devices edit the same task offline and converge with the conflict shown and restorable; two devices edit the same notes offline and both edits survive, each credited to its device in the authors view; a device typing notes keeps the other device's edit that arrives mid-typing; tabs share data while offline; **Background Sync fired through the DevTools protocol** pushes the outbox with the page itself offline; a new device bootstraps from a compacted snapshot; a device offline across a compaction converges; the Devices panel shows a device that went offline as 2 changes behind, then up to date and online after it reconnects; **deploying a second build** to a live server: both tabs are offered the update, the new worker waits, Reload moves each tab over and an unsynced write made before the update still syncs; private spaces: going private locks a connected device, an invite link unlocks it and sends its waiting edit, revoking cuts it off live, view-only, background sync with the stored key.                                     |

CI (GitHub Actions) runs lint, format, type-check, unit tests, build and the bundle budget, then the Playwright suite,
then builds the Docker image and runs [`scripts/smoke.sh`](scripts/smoke.sh) against it (18 checks,
including compaction and a snapshot bootstrap, then a restart to check the log and the snapshot survive
on the volume).

## Benchmarks

[`scripts/bench.mjs`](scripts/bench.mjs) drives the built server over HTTP with a file-backed SQLite
log (`npm run build && npm run bench`). Server-side cost only: client-side IndexedDB work is not
included. Laptop-class sandbox, Node 22, median of three runs:

| Step (10,000 ops over 2,000 tasks, 10 devices) |      Items |   Time |     Throughput | Transferred | Requests |
| ---------------------------------------------- | ---------: | -----: | -------------: | ----------: | -------: |
| push (10 devices, 200 ops/request)             |     10,000 | 250 ms |   40,000 ops/s |             |          |
| pull: a new device replays the full log        |     10,000 |  45 ms |  220,000 ops/s |     2.0 MiB |       10 |
| compact the log into a snapshot                |     10,000 |  55 ms |  182,000 ops/s |             |          |
| bootstrap from the snapshot                    | 2,000 docs |  14 ms | 143,000 docs/s |     0.4 MiB |        4 |

With 100,000 ops over 5,000 tasks (`--ops 100000 --docs 5000 --devices 20`) pushes run at ~51,000
ops/s, and a new device needs **1.0 MiB in 10 requests from the snapshot instead of 21 MiB in 100
requests** to replay the log (12x faster on the server, 20x fewer bytes). The gain grows with the
number of edits per document, which is exactly what a long-lived task list accumulates.

## Design notes and limits

- **Operation log first, snapshots for catch-up.** Clients exchange operations, never whole documents,
  so a push is small and idempotent and the server can answer "what changed since position N" with one
  indexed range scan. Compaction bounds the log; a device that is further behind than the retained
  window downloads the whole snapshot (every document), not a diff, which is the right trade for a
  task list but would want per-document change tracking for very large spaces.
- **Snapshot storage.** The snapshot is kept separately from the merged `docs` table (which is always
  at the head), so a snapshot page never mixes in writes that are still in the log. That costs a second
  copy of each document.
- **Version vectors grow with the number of devices** that ever wrote to a space. That is fine for a
  personal or team task list; a system with thousands of writers would prune entries for replicas
  that have been compacted away.
- **Causal delivery is assumed for conflict classification only.** Convergence does not depend on it;
  the property tests apply operations in arbitrary orders.
- **No silent `skipWaiting`.** Activating a new service worker immediately is simpler, but it swaps the
  precache and fetch handling under pages still running the old bundle, which breaks as soon as a
  release changes an asset name or the IndexedDB schema. Waiting for the user costs one click and is
  safe to reload at any time, because nothing the user typed and saved lives only in memory.
- **Background Sync** is a Chromium feature. Other browsers fall back to syncing when the app is open
  (on `online`, on focus, on WebSocket pokes and every 60 s).
- **Presence is a status display, not a log.** The server records the cursor it _delivered_ to a device
  (the response cursor), not the one the device confirmed, so a device that loses a response looks
  caught up a little early; its next sync corrects it. Presence is kept in memory between flushes, so a
  crash loses at most `PRESENCE_FLUSH_MS` of "last seen" updates, and stored times and cursors only move
  forward, so a late flush cannot rewind them. The compaction watermark uses the same delivered cursor,
  so a device that lost its last response can still find its real position folded; it then takes the
  snapshot path, which is slower but just as correct. Counting a device's pending ops is one indexed range
  count per device (the list is capped at 200 devices).
- **Text tombstones are never collected.** Deleted characters stay in a notes field (as a length, not
  text) so concurrent inserts can still find their place; collecting them safely needs to know every
  device has seen the delete, which compaction could provide later. Cost on this machine: a 4,000
  character note edited a few hundred times at random spots (the worst case for fragmentation) is ~1,000 runs /
  58 KB of JSON; one edit takes ~3 ms and joining two such states ~25 ms. Typical notes are a few
  runs. Titles stay last-writer-wins on purpose. Dropping tombstones from snapshots alone is not
  enough: a device that missed a delete and later merges a snapshot without the tombstone would keep
  that character visible, so collection also needs snapshot merges to replace text (keeping the
  device's own unsynced edits) rather than join it.
- **Edits are one replacement.** A saved notes draft becomes one delete and one insert spanning
  everything between the first and last changed character. Two changes far apart in one save therefore
  re-insert the text between them, which is credited to the device that saved, and a concurrent edit
  inside that stretch keeps its own characters but loses the ones it was positioned among. Saving often
  (on blur) keeps this small; a multi-hunk diff would remove it.
- **Security.** Spaces are open by default and can be made [private](#private-spaces); use an unguessable name or
  make the space private before putting anything in it that others should not see. The server validates every op
  against the task schema, bounds sizes, and sends a strict CSP (which also protects the key in IndexedDB from
  injected scripts). It does not rate-limit; put it behind a proxy that does.

## Project layout

```
packages/core/src   hlc.ts · version-vector.ts · ops.ts (merge) · text.ts (text CRDT) · access.ts (roles, keys) · schema.ts · protocol.ts · validation.ts (zod, server only)
server/src          sync-service.ts · access.ts (private spaces) · store.ts (SQLite) · memory-store.ts · compaction.ts · presence.ts · app.ts (HTTP) · hub.ts (WS) · metrics.ts
client/src          lib/local-store.ts · lib/sync-engine.ts · lib/controller.ts · lib/access.ts · lib/sw-update.ts · lib/devices.ts · lib/presence.ts · sw.ts · App.tsx · components/
e2e/                Playwright specs
scripts/            smoke.sh · bench.mjs · screenshots.mjs (README images) · check-bundle.mjs
```

## License

MIT
