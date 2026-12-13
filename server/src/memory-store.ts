import { applyOp, type DocState, type LogEntry, type Op, type RejectedOp } from '@ofs/core';
import type { AppendResult, OpStore, PushItem, StoreStats } from './store-types.ts';

interface Space {
  log: { pos: number; op: Op }[];
  seqs: Map<string, number>;
  ops: Map<string, Op>; // by id
  rejected: Map<string, string>; // id -> reason
  docs: Map<string, DocState>;
}

/**
 * In-memory OpStore with the same semantics as SqliteStore. Used by tests and
 * by the browser-side tests that run the real sync service in-process.
 */
export class MemoryStore implements OpStore {
  private readonly spaces = new Map<string, Space>();
  private pos = 0;

  private space(name: string): Space {
    let s = this.spaces.get(name);
    if (!s) {
      s = { log: [], seqs: new Map(), ops: new Map(), rejected: new Map(), docs: new Map() };
      this.spaces.set(name, s);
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
        else if (item.kind === 'op' && JSON.stringify(space.ops.get(id)) !== bodies[i]) {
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

  head(space: string): number {
    return this.space(space).log.at(-1)?.pos ?? 0;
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
    for (const s of this.spaces.values()) {
      ops += s.log.length;
      replicas += s.seqs.size;
      docs += s.docs.size;
      rejected += s.rejected.size;
    }
    return { ops, replicas, docs, rejected, head: this.pos };
  }

  close(): void {
    this.spaces.clear();
  }
}
