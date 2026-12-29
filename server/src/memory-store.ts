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
  type StoredPresence,
  type SpaceInfo,
  type StoreStats,
} from './store-types.ts';

interface Snapshot {
  at: number;
  vv: VersionVector;
  docs: Map<string, DocState>; // by (collection, id) key
  folded: number;
}

interface Space {
  log: { pos: number; op: Op }[];
  seqs: Map<string, number>;
  ops: Map<string, Op>; // by id
  rejected: Map<string, string>; // id -> reason
  docs: Map<string, DocState>;
  snapshot: Snapshot;
  presence: Map<string, { firstSeenAt: number; lastSeenAt: number; cursor: number }>;
  keys: Map<string, SpaceKeyInfo>; // by hash
}

/**
 * In-memory OpStore with the same semantics as SqliteStore. Used by tests and
 * by the browser-side tests that run the real sync service in-process.
 */
export class MemoryStore implements OpStore {
  private readonly bySpace = new Map<string, Space>();
  private pos = 0;

  private space(name: string): Space {
    let s = this.bySpace.get(name);
    if (!s) {
      s = {
        log: [],
        seqs: new Map(),
        ops: new Map(),
        rejected: new Map(),
        docs: new Map(),
        snapshot: { at: 0, vv: {}, docs: new Map(), folded: 0 },
        presence: new Map(),
        keys: new Map(),
      };
      this.bySpace.set(name, s);
    }
    return s;
  }

  push(spaceName: string, replica: string, items: readonly PushItem[]): AppendResult {
    const space = this.space(spaceName);
    // Validate serializability up front so a failure leaves nothing half-applied.
    const bodies = items.map((i) => (i.kind === 'op' ? JSON.stringify(i.op) : null));
    const accepted: string[] = [];
    const rejected: RejectedOp[] = [];
    const repairKeys = new Map<string, { collection: string; id: string }>();
    let appended = 0;
    let duplicates = 0;
    let known = space.seqs.get(replica) ?? 0;

    items.forEach((item, i) => {
      const seq = item.kind === 'op' ? item.op.seq : item.refusal.seq;
      const id = item.kind === 'op' ? item.op.id : item.refusal.id;
      if (seq <= known) {
        const reason = space.rejected.get(id);
        if (reason !== undefined) rejected.push({ id, reason });
        else if (item.kind === 'op' && space.ops.has(id) && JSON.stringify(space.ops.get(id)) !== bodies[i]) {
          // (A folded, compacted operation is no longer kept; it is acknowledged.)
          rejected.push({ id, reason: 'a different operation with this sequence number was already accepted' });
        } else accepted.push(id);
        duplicates++;
        return;
      }
      if (seq !== known + 1) {
        rejected.push({ id, reason: `out of order: expected seq ${known + 1}` });
        return;
      }
      if (item.kind === 'refuse') {
        space.rejected.set(id, item.refusal.reason);
        rejected.push({ id, reason: item.refusal.reason });
        const raw = item.refusal.raw as { collection?: unknown; docId?: unknown } | null;
        if (raw && typeof raw.collection === 'string' && typeof raw.docId === 'string') {
          repairKeys.set(`${raw.collection}/${raw.docId}`, { collection: raw.collection, id: raw.docId });
        }
      } else {
        const op = JSON.parse(bodies[i]!) as Op;
        this.pos++;
        space.log.push({ pos: this.pos, op });
        space.ops.set(op.id, op);
        const key = `${op.collection}/${op.docId}`;
        space.docs.set(key, applyOp(space.docs.get(key), op).doc);
        accepted.push(op.id);
        appended++;
      }
      known = seq;
    });
    if (items.length > 0) space.seqs.set(replica, known);
    const repairs = [...repairKeys.entries()].map(
      ([key, t]) => space.docs.get(key) ?? { collection: t.collection, id: t.id, fields: {} },
    );
    return { accepted, rejected, appended, duplicates, repairs };
  }

  since(space: string, cursor: number, excludeReplica: string | null, limit: number): LogEntry[] {
    const out: LogEntry[] = [];
    for (const e of this.space(space).log) {
      if (out.length >= limit) break;
      if (e.pos > cursor && e.op.replica !== excludeReplica) out.push({ pos: e.pos, op: e.op });
    }
    return out;
  }

  head(name: string): number {
    const space = this.space(name);
    return Math.max(space.log.at(-1)?.pos ?? 0, space.snapshot.at);
  }

  compactedAt(space: string): number {
    return this.space(space).snapshot.at;
  }

  compact(name: string, upTo: number): CompactResult {
    const space = this.space(name);
    const snap = space.snapshot;
    const limit = Math.min(upTo, this.head(name));
    let folded = 0;
    if (limit > snap.at) {
      const keep: typeof space.log = [];
      for (const entry of space.log) {
        if (entry.pos > limit) {
          keep.push(entry);
          continue;
        }
        const { op } = entry;
        const key = encodeSnapshotKey(op.collection, op.docId);
        snap.docs.set(key, applyOp(snap.docs.get(key), op).doc);
        snap.vv = vvSet(snap.vv, op.replica, op.seq);
        space.ops.delete(op.id);
        folded++;
      }
      space.log = keep;
      snap.at = limit;
      snap.folded += folded;
    }
    return { space: name, at: snap.at, folded, docs: snap.docs.size };
  }

  snapshotPage(name: string, after: string | null, limit: number): SnapshotPage {
    const snap = this.space(name).snapshot;
    const from = after === null ? null : decodeSnapshotKey(after);
    const sorted = [...snap.docs.values()].sort(compareDocKey);
    const start =
      from === null ? 0 : sorted.findIndex((d) => compareDocKey(d, { collection: from[0], id: from[1] }) > 0);
    const rest = start < 0 ? [] : sorted.slice(start);
    const page = rest.slice(0, limit);
    const last = page.at(-1);
    return {
      at: snap.at,
      vv: snap.vv,
      docs: page,
      next: rest.length > limit && last ? encodeSnapshotKey(last.collection, last.id) : null,
    };
  }

  spaces(): SpaceInfo[] {
    return [...this.bySpace.keys()]
      .sort()
      .map((name) => ({
        space: name,
        ops: this.space(name).log.length,
        head: this.head(name),
        compactedAt: this.space(name).snapshot.at,
      }))
      .filter((s) => s.head > 0);
  }

  positionBefore(name: string, keep: number): number | null {
    const log = this.space(name).log;
    return log[log.length - 1 - keep]?.pos ?? null;
  }

  recordPresence(updates: readonly PresenceUpdate[]): void {
    for (const u of updates) {
      const presence = this.space(u.space).presence;
      const cur = presence.get(u.replica);
      presence.set(
        u.replica,
        cur
          ? {
              firstSeenAt: Math.min(cur.firstSeenAt, u.at),
              lastSeenAt: Math.max(cur.lastSeenAt, u.at),
              cursor: Math.max(cur.cursor, u.cursor),
            }
          : { firstSeenAt: u.at, lastSeenAt: u.at, cursor: u.cursor },
      );
    }
  }

  presence(name: string, limit: number): StoredPresence[] {
    const space = this.space(name);
    return [...space.presence.entries()]
      .map(([replica, p]) => ({
        replica,
        ...p,
        pending: space.log.filter((e) => e.pos > p.cursor && e.op.replica !== replica).length,
        pushed: space.seqs.get(replica) ?? 0,
      }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || (a.replica < b.replica ? -1 : a.replica > b.replica ? 1 : 0))
      .slice(0, limit);
  }

  oldestActiveCursor(name: string, seenSince: number): number | null {
    let min: number | null = null;
    for (const p of this.space(name).presence.values()) {
      if (p.lastSeenAt >= seenSince && (min === null || p.cursor < min)) min = p.cursor;
    }
    return min;
  }

  opsUpTo(name: string, pos: number): number {
    return this.space(name).log.filter((e) => e.pos <= pos).length;
  }

  forgetDevice(name: string, replica: string): boolean {
    return this.space(name).presence.delete(replica);
  }

  isPrivate(name: string): boolean {
    return this.space(name).keys.size > 0;
  }

  findKey(name: string, hash: string): SpaceKeyInfo | null {
    return this.space(name).keys.get(hash) ?? null;
  }

  keys(name: string): SpaceKeyInfo[] {
    return [...this.space(name).keys.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  addKey(name: string, hash: string, info: SpaceKeyInfo): void {
    this.space(name).keys.set(hash, info);
  }

  removeKey(name: string, id: string): boolean {
    const keys = this.space(name).keys;
    for (const [hash, k] of keys) if (k.id === id) return keys.delete(hash);
    return false;
  }

  replicaSeq(space: string, replica: string): number {
    return this.space(space).seqs.get(replica) ?? 0;
  }

  docs(space: string, collection: string): DocState[] {
    return [...this.space(space).docs.values()]
      .filter((d) => d.collection === collection)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  stats(): StoreStats {
    let ops = 0;
    let replicas = 0;
    let docs = 0;
    let rejected = 0;
    let compacted = 0;
    for (const s of this.bySpace.values()) {
      compacted += s.snapshot.folded;
      ops += s.log.length;
      replicas += s.seqs.size;
      docs += s.docs.size;
      rejected += s.rejected.size;
    }
    return { ops, replicas, docs, rejected, head: this.pos, compacted };
  }

  close(): void {
    this.bySpace.clear();
  }
}

function compareDocKey(a: { collection: string; id: string }, b: { collection: string; id: string }): number {
  if (a.collection !== b.collection) return a.collection < b.collection ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
