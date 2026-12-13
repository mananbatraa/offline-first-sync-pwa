import { DatabaseSync } from 'node:sqlite';
import { applyOp, type DocState, type LogEntry, type Op, type RejectedOp } from '@ofs/core';

import type { AppendResult, OpStore, PushItem, StoreStats } from './store-types.ts';

export type { AppendResult, OpStore, PushItem, Refusal, StoreStats } from './store-types.ts';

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
      CREATE TABLE IF NOT EXISTS rejected (
        space   TEXT    NOT NULL,
        replica TEXT    NOT NULL,
        seq     INTEGER NOT NULL,
        reason  TEXT    NOT NULL,
        body    TEXT    NOT NULL,
        at      INTEGER NOT NULL,
        PRIMARY KEY (space, replica, seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS docs (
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
    const row = this.db.prepare('SELECT MAX(pos) AS head FROM ops WHERE space = ?').get(space) as {
      head: number | null;
    };
    return row.head ?? 0;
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
      head: one('SELECT MAX(pos) AS n FROM ops'),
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
