import { DatabaseSync } from 'node:sqlite';
import {
  applyOp,
  vvSet,
  type DocState,
  type LogEntry,
  type Op,
  type RejectedOp,
  type SnapshotPage,
  type SpaceKeyInfo,
  type VersionVector,
} from '@ofs/core';

import {
  decodeSnapshotKey,
  encodeSnapshotKey,
  type AppendResult,
  type CompactResult,
  type OpStore,
  type PresenceUpdate,
  type PushItem,
  type SpaceInfo,
  type StoredPresence,
  type StoreStats,
} from './store-types.ts';

export type {
  AppendResult,
  CompactResult,
  OpStore,
  PresenceUpdate,
  PushItem,
  Refusal,
  SpaceInfo,
  StoredPresence,
  StoreStats,
} from './store-types.ts';

const MAX_SQLITE_VARS = 500;

/**
 * SQLite-backed store using Node's built-in `node:sqlite` (no native addon to
 * compile). One write transaction per push keeps the log, the per-replica
 * sequence numbers and the materialized documents consistent.
 */
export class SqliteStore implements OpStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS ops (
        pos         INTEGER PRIMARY KEY AUTOINCREMENT,
        space       TEXT    NOT NULL,
        id          TEXT    NOT NULL,
        replica     TEXT    NOT NULL,
        seq         INTEGER NOT NULL,
        collection  TEXT    NOT NULL,
        doc_id      TEXT    NOT NULL,
        body        TEXT    NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE (space, replica, seq)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ops_space_pos ON ops (space, pos);
      CREATE TABLE IF NOT EXISTS replicas (
        space      TEXT    NOT NULL,
        replica    TEXT    NOT NULL,
        seq        INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        PRIMARY KEY (space, replica)
      ) STRICT;
      -- When each device last synced and how far it has been sent; written in
      -- batches by the presence tracker, read by GET /api/devices.
      CREATE TABLE IF NOT EXISTS presence (
        space      TEXT    NOT NULL,
        replica    TEXT    NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        cursor     INTEGER NOT NULL,
        PRIMARY KEY (space, replica)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS presence_recent ON presence (space, last_seen DESC);
      CREATE TABLE IF NOT EXISTS rejected (
        space   TEXT    NOT NULL,
        replica TEXT    NOT NULL,
        seq     INTEGER NOT NULL,
        reason  TEXT    NOT NULL,
        body    TEXT    NOT NULL,
        at      INTEGER NOT NULL,
        PRIMARY KEY (space, replica, seq)
      ) STRICT;
      -- Access keys. A space with at least one is private; only hashes are kept.
      CREATE TABLE IF NOT EXISTS space_keys (
        space      TEXT    NOT NULL,
        hash       TEXT    NOT NULL,
        id         TEXT    NOT NULL,
        role       TEXT    NOT NULL CHECK (role IN ('viewer', 'editor', 'owner')),
        label      TEXT    NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (space, hash),
        UNIQUE (space, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS docs (
        space      TEXT NOT NULL,
        collection TEXT NOT NULL,
        id         TEXT NOT NULL,
        state      TEXT NOT NULL,
        PRIMARY KEY (space, collection, id)
      ) STRICT;
      -- Compacted log prefix: documents as of position \`at\` and the version
      -- vector of every operation folded into them.
      CREATE TABLE IF NOT EXISTS snapshots (
        space  TEXT    PRIMARY KEY,
        at     INTEGER NOT NULL,
        vv     TEXT    NOT NULL,
        folded INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS snapshot_docs (
        space      TEXT NOT NULL,
        collection TEXT NOT NULL,
        id         TEXT NOT NULL,
        state      TEXT NOT NULL,
        PRIMARY KEY (space, collection, id)
      ) STRICT;
    `);
  }

  push(space: string, replica: string, items: readonly PushItem[]): AppendResult {
    const now = Date.now();
    const accepted: string[] = [];
    const rejected: RejectedOp[] = [];
    const repairDocs = new Map<string, { collection: string; id: string }>();
    let appended = 0;
    let duplicates = 0;

    const getSeq = this.db.prepare('SELECT seq FROM replicas WHERE space = ? AND replica = ?');
    const upsertSeq = this.db.prepare(
      `INSERT INTO replicas (space, replica, seq, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (space, replica) DO UPDATE SET seq = excluded.seq, last_seen = excluded.last_seen`,
    );
    const getOp = this.db.prepare('SELECT body FROM ops WHERE space = ? AND replica = ? AND seq = ?');
    const getRejected = this.db.prepare('SELECT reason FROM rejected WHERE space = ? AND replica = ? AND seq = ?');
    const insertOp = this.db.prepare(
      'INSERT INTO ops (space, id, replica, seq, collection, doc_id, body, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertRejected = this.db.prepare(
      'INSERT INTO rejected (space, replica, seq, reason, body, at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const getDoc = this.db.prepare('SELECT state FROM docs WHERE space = ? AND collection = ? AND id = ?');
    const putDoc = this.db.prepare(
      `INSERT INTO docs (space, collection, id, state) VALUES (?, ?, ?, ?)
       ON CONFLICT (space, collection, id) DO UPDATE SET state = excluded.state`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = getSeq.get(space, replica) as { seq: number } | undefined;
      let known = row?.seq ?? 0;
      for (const item of items) {
        const seq = item.kind === 'op' ? item.op.seq : item.refusal.seq;
        const id = item.kind === 'op' ? item.op.id : item.refusal.id;
        if (seq <= known) {
          // Already decided: report the original decision again.
          const prev = getRejected.get(space, replica, seq) as { reason: string } | undefined;
          if (prev) rejected.push({ id, reason: prev.reason });
          else {
            // A folded (compacted) operation is gone from the log; its sequence
            // number is still known, so acknowledge it.
            const stored = getOp.get(space, replica, seq) as { body: string } | undefined;
            if (item.kind === 'op' && stored && stored.body !== JSON.stringify(item.op)) {
              rejected.push({ id, reason: 'a different operation with this sequence number was already accepted' });
            } else accepted.push(id);
          }
          duplicates++;
          continue;
        }
        if (seq !== known + 1) {
          rejected.push({ id, reason: `out of order: expected seq ${known + 1}` });
          continue; // not consumed; the client may resend once the gap is filled
        }
        if (item.kind === 'refuse') {
          insertRejected.run(space, replica, seq, item.refusal.reason, safeJson(item.refusal.raw), now);
          rejected.push({ id, reason: item.refusal.reason });
          const target = docTarget(item.refusal.raw);
          if (target) repairDocs.set(`${target.collection}/${target.id}`, target);
        } else {
          const op = item.op;
          insertOp.run(space, op.id, replica, seq, op.collection, op.docId, JSON.stringify(op), now);
          const cur = getDoc.get(space, op.collection, op.docId) as { state: string } | undefined;
          const next = applyOp(cur ? (JSON.parse(cur.state) as DocState) : undefined, op).doc;
          putDoc.run(space, op.collection, op.docId, JSON.stringify(next));
          accepted.push(op.id);
          appended++;
        }
        known = seq;
      }
      if (items.length > 0) upsertSeq.run(space, replica, known, now, now);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const repairs: DocState[] = [];
    for (const t of repairDocs.values()) {
      const cur = getDoc.get(space, t.collection, t.id) as { state: string } | undefined;
      repairs.push(cur ? (JSON.parse(cur.state) as DocState) : { collection: t.collection, id: t.id, fields: {} });
    }
    return { accepted, rejected, appended, duplicates, repairs };
  }

  since(space: string, cursor: number, excludeReplica: string | null, limit: number): LogEntry[] {
    const rows = (
      excludeReplica === null
        ? this.db
            .prepare('SELECT pos, body FROM ops WHERE space = ? AND pos > ? ORDER BY pos LIMIT ?')
            .all(space, cursor, limit)
        : this.db
            .prepare('SELECT pos, body FROM ops WHERE space = ? AND pos > ? AND replica <> ? ORDER BY pos LIMIT ?')
            .all(space, cursor, excludeReplica, limit)
    ) as { pos: number; body: string }[];
    return rows.map((r) => ({ pos: r.pos, op: JSON.parse(r.body) as Op }));
  }

  head(space: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(COALESCE((SELECT MAX(pos) FROM ops WHERE space = ?1), 0),
                    COALESCE((SELECT at FROM snapshots WHERE space = ?1), 0)) AS head`,
      )
      .get(space) as { head: number };
    return row.head;
  }

  compactedAt(space: string): number {
    const row = this.db.prepare('SELECT at FROM snapshots WHERE space = ?').get(space) as { at: number } | undefined;
    return row?.at ?? 0;
  }

  compact(space: string, upTo: number): CompactResult {
    const getSnap = this.db.prepare('SELECT at, vv, folded FROM snapshots WHERE space = ?');
    const putSnap = this.db.prepare(
      `INSERT INTO snapshots (space, at, vv, folded) VALUES (?, ?, ?, ?)
       ON CONFLICT (space) DO UPDATE SET at = excluded.at, vv = excluded.vv, folded = excluded.folded`,
    );
    const getDoc = this.db.prepare('SELECT state FROM snapshot_docs WHERE space = ? AND collection = ? AND id = ?');
    const putDoc = this.db.prepare(
      `INSERT INTO snapshot_docs (space, collection, id, state) VALUES (?, ?, ?, ?)
       ON CONFLICT (space, collection, id) DO UPDATE SET state = excluded.state`,
    );
    const countDocs = this.db.prepare('SELECT COUNT(*) AS n FROM snapshot_docs WHERE space = ?');

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snap = getSnap.get(space) as { at: number; vv: string; folded: number } | undefined;
      const prevAt = snap?.at ?? 0;
      const limit = Math.min(upTo, this.head(space));
      let folded = 0;
      let at = prevAt;
      if (limit > prevAt) {
        let vv = (snap ? JSON.parse(snap.vv) : {}) as VersionVector;
        const docs = new Map<string, DocState>();
        const rows = this.db
          .prepare('SELECT body FROM ops WHERE space = ? AND pos <= ? ORDER BY pos')
          .all(space, limit) as { body: string }[];
        for (const { body } of rows) {
          const op = JSON.parse(body) as Op;
          const key = encodeSnapshotKey(op.collection, op.docId);
          let cur = docs.get(key);
          if (!cur) {
            const row = getDoc.get(space, op.collection, op.docId) as { state: string } | undefined;
            cur = row ? (JSON.parse(row.state) as DocState) : undefined;
          }
          docs.set(key, applyOp(cur, op).doc);
          vv = vvSet(vv, op.replica, op.seq);
        }
        for (const doc of docs.values()) putDoc.run(space, doc.collection, doc.id, JSON.stringify(doc));
        this.db.prepare('DELETE FROM ops WHERE space = ? AND pos <= ?').run(space, limit);
        folded = rows.length;
        at = limit;
        putSnap.run(space, at, JSON.stringify(vv), (snap?.folded ?? 0) + folded);
      }
      const docCount = (countDocs.get(space) as { n: number }).n;
      this.db.exec('COMMIT');
      return { space, at, folded, docs: docCount };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  snapshotPage(space: string, after: string | null, limit: number): SnapshotPage {
    // One read transaction, so the page and the snapshot header agree.
    this.db.exec('BEGIN');
    try {
      const snap = this.db.prepare('SELECT at, vv FROM snapshots WHERE space = ?').get(space) as
        { at: number; vv: string } | undefined;
      const from = after === null ? null : decodeSnapshotKey(after);
      const rows = (
        from === null
          ? this.db
              .prepare(
                'SELECT collection, id, state FROM snapshot_docs WHERE space = ? ORDER BY collection, id LIMIT ?',
              )
              .all(space, limit + 1)
          : this.db
              .prepare(
                `SELECT collection, id, state FROM snapshot_docs
                 WHERE space = ? AND (collection, id) > (?, ?) ORDER BY collection, id LIMIT ?`,
              )
              .all(space, from[0], from[1], limit + 1)
      ) as { collection: string; id: string; state: string }[];
      this.db.exec('COMMIT');
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        at: snap?.at ?? 0,
        vv: snap ? (JSON.parse(snap.vv) as VersionVector) : {},
        docs: page.map((r) => JSON.parse(r.state) as DocState),
        next: rows.length > limit && last ? encodeSnapshotKey(last.collection, last.id) : null,
      };
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  spaces(): SpaceInfo[] {
    const rows = this.db
      .prepare(
        `SELECT s.space AS space,
                (SELECT COUNT(*) FROM ops o WHERE o.space = s.space) AS ops,
                COALESCE((SELECT at FROM snapshots n WHERE n.space = s.space), 0) AS compactedAt
         FROM (SELECT DISTINCT space FROM ops UNION SELECT space FROM snapshots) s ORDER BY s.space`,
      )
      .all() as { space: string; ops: number; compactedAt: number }[];
    return rows.map((r) => ({ ...r, head: this.head(r.space) }));
  }

  positionBefore(space: string, keep: number): number | null {
    const row = this.db
      .prepare('SELECT pos FROM ops WHERE space = ? ORDER BY pos DESC LIMIT 1 OFFSET ?')
      .get(space, keep) as { pos: number } | undefined;
    return row?.pos ?? null;
  }

  recordPresence(updates: readonly PresenceUpdate[]): void {
    if (updates.length === 0) return;
    const upsert = this.db.prepare(
      `INSERT INTO presence (space, replica, first_seen, last_seen, cursor) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (space, replica) DO UPDATE SET
         first_seen = MIN(first_seen, excluded.first_seen),
         last_seen  = MAX(last_seen, excluded.last_seen),
         cursor     = MAX(cursor, excluded.cursor)`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const u of updates) upsert.run(u.space, u.replica, u.at, u.at, u.cursor);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  presence(space: string, limit: number): StoredPresence[] {
    return this.db
      .prepare(
        `SELECT p.replica AS replica, p.first_seen AS firstSeenAt, p.last_seen AS lastSeenAt, p.cursor AS cursor,
                (SELECT COUNT(*) FROM ops o
                  WHERE o.space = p.space AND o.pos > p.cursor AND o.replica <> p.replica) AS pending,
                COALESCE(r.seq, 0) AS pushed
         FROM presence p LEFT JOIN replicas r ON r.space = p.space AND r.replica = p.replica
         WHERE p.space = ? ORDER BY p.last_seen DESC, p.replica LIMIT ?`,
      )
      .all(space, limit) as unknown as StoredPresence[];
  }

  oldestActiveCursor(space: string, seenSince: number): number | null {
    const row = this.db
      .prepare('SELECT MIN(cursor) AS c FROM presence WHERE space = ? AND last_seen >= ?')
      .get(space, seenSince) as { c: number | null } | undefined;
    return row?.c ?? null;
  }

  opsUpTo(space: string, pos: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ops WHERE space = ? AND pos <= ?').get(space, pos) as {
      n: number;
    };
    return row.n;
  }

  forgetDevice(space: string, replica: string): boolean {
    const r = this.db.prepare('DELETE FROM presence WHERE space = ? AND replica = ?').run(space, replica);
    return Number(r.changes) > 0;
  }

  isPrivate(space: string): boolean {
    return this.db.prepare('SELECT 1 FROM space_keys WHERE space = ? LIMIT 1').get(space) !== undefined;
  }

  findKey(space: string, hash: string): SpaceKeyInfo | null {
    const row = this.db
      .prepare('SELECT id, role, label, created_at AS createdAt FROM space_keys WHERE space = ? AND hash = ?')
      .get(space, hash) as SpaceKeyInfo | undefined;
    return row ? { ...row } : null;
  }

  keys(space: string): SpaceKeyInfo[] {
    const rows = this.db
      .prepare(
        'SELECT id, role, label, created_at AS createdAt FROM space_keys WHERE space = ? ORDER BY created_at, rowid',
      )
      .all(space) as unknown as SpaceKeyInfo[];
    return rows.map((r) => ({ ...r }));
  }

  addKey(space: string, hash: string, info: SpaceKeyInfo): void {
    this.db
      .prepare('INSERT INTO space_keys (space, hash, id, role, label, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(space, hash, info.id, info.role, info.label, info.createdAt);
  }

  removeKey(space: string, id: string): boolean {
    return Number(this.db.prepare('DELETE FROM space_keys WHERE space = ? AND id = ?').run(space, id).changes) > 0;
  }

  replicaSeq(space: string, replica: string): number {
    const row = this.db.prepare('SELECT seq FROM replicas WHERE space = ? AND replica = ?').get(space, replica) as
      { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  docs(space: string, collection: string): DocState[] {
    const rows = this.db
      .prepare('SELECT state FROM docs WHERE space = ? AND collection = ? ORDER BY id LIMIT ?')
      .all(space, collection, MAX_SQLITE_VARS * 20) as { state: string }[];
    return rows.map((r) => JSON.parse(r.state) as DocState);
  }

  stats(): StoreStats {
    const one = (sql: string) => (this.db.prepare(sql).get() as { n: number | null }).n ?? 0;
    return {
      ops: one('SELECT COUNT(*) AS n FROM ops'),
      replicas: one('SELECT COUNT(*) AS n FROM replicas'),
      docs: one('SELECT COUNT(*) AS n FROM docs'),
      rejected: one('SELECT COUNT(*) AS n FROM rejected'),
      head: one(
        'SELECT MAX(COALESCE((SELECT MAX(pos) FROM ops), 0), COALESCE((SELECT MAX(at) FROM snapshots), 0)) AS n',
      ),
      compacted: one('SELECT SUM(folded) AS n FROM snapshots'),
    };
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return 'null';
  }
}

function docTarget(raw: unknown): { collection: string; id: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { collection, docId } = raw as Record<string, unknown>;
  if (typeof collection !== 'string' || typeof docId !== 'string') return null;
  if (collection.length > 64 || docId.length > 64) return null;
  return { collection, id: docId };
}
