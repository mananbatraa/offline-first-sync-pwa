import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  applyOp,
  compareHlc,
  decodeHlc,
  mergeDocState,
  encodeHlc,
  isTextField,
  opId,
  textDelta,
  toTextState,
  receive,
  tick,
  vvCovers,
  vvMerge,
  vvSet,
  zeroHlc,
  type Conflict,
  type DocState,
  type FieldState,
  type Hlc,
  type JsonValue,
  type Op,
  type RejectedOp,
  type Role,
  type SnapshotCursor,
  type SyncResponse,
  type VersionVector,
} from '@ofs/core';

/** Per-device sync state, stored as one record so it always changes atomically. */
export interface Meta {
  /** This device's replica id (one per browser profile and space). */
  readonly replica: string;
  readonly clock: Hlc;
  /** Sequence number of the last local operation. */
  readonly seq: number;
  /** Operations applied, per replica (causal context of the next write). */
  readonly vv: VersionVector;
  /** Position in the server log up to which this device has pulled. */
  readonly cursor: number;
  readonly lastSyncAt: number | null;
  /** Progress through a server snapshot that is being downloaded in pages. */
  readonly snapshot?: SnapshotCursor;
  /** This device's key for a private space. */
  readonly key?: string;
  /** What the server last said the key allows; absent in an open space. */
  readonly access?: Role;
}

export interface StoredConflict extends Conflict {
  readonly key?: number;
  readonly at: number;
}

export interface StoredRejection {
  readonly key?: number;
  readonly op: Op;
  readonly reason: string;
  readonly at: number;
}

interface Schema extends DBSchema {
  meta: { key: 'meta'; value: Meta };
  docs: { key: string; value: DocState };
  outbox: { key: number; value: Op };
  conflicts: { key: number; value: StoredConflict };
  rejected: { key: number; value: StoredRejection };
}

export interface ApplySummary {
  /** Remote operations merged (not counting duplicates), plus snapshot documents merged. */
  readonly applied: number;
  /** Local operations the server accepted (removed from the outbox). */
  readonly acked: number;
  /** Local operations the server refused for good (moved to `rejected`). */
  readonly refused: number;
  readonly conflicts: readonly Conflict[];
  readonly rejected: readonly RejectedOp[];
  /** Whether any document (or this device's access) changed. */
  readonly changed: boolean;
}

const MAX_CONFLICTS_KEPT = 200;

export function dbNameFor(space: string): string {
  return `ofs:${space}`;
}

export function newReplicaId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

const docKey = (collection: string, id: string) => `${collection}/${id}`;

/**
 * The device's local database. Every method is one IndexedDB transaction, so
 * several tabs (and the service worker) can use the same database safely:
 * IndexedDB runs read-write transactions on overlapping stores one at a time.
 *
 * A local write updates the document, appends the operation to the outbox and
 * advances the clock in a single transaction: the UI never shows a change that
 * could be lost, and the outbox never holds a change the UI does not show.
 */
export class LocalStore {
  private constructor(private readonly db: IDBPDatabase<Schema>) {}

  static async open(name: string, makeReplicaId: () => string = newReplicaId): Promise<LocalStore> {
    const db = await openDB<Schema>(name, 1, {
      upgrade(database) {
        database.createObjectStore('meta');
        database.createObjectStore('docs');
        database.createObjectStore('outbox', { keyPath: 'seq' });
        database.createObjectStore('conflicts', { keyPath: 'key', autoIncrement: true });
        database.createObjectStore('rejected', { keyPath: 'key', autoIncrement: true });
      },
      blocking() {
        // A newer version of the app wants to upgrade the schema: let it.
        db.close();
      },
    });
    const tx = db.transaction('meta', 'readwrite');
    if (!(await tx.store.get('meta'))) {
      const replica = makeReplicaId();
      await tx.store.put(
        { replica, clock: zeroHlc(replica), seq: 0, vv: {}, cursor: 0, lastSyncAt: null } satisfies Meta,
        'meta',
      );
    }
    await tx.done;
    return new LocalStore(db);
  }

  close(): void {
    this.db.close();
  }

  async meta(): Promise<Meta> {
    const meta = await this.db.get('meta', 'meta');
    if (!meta) throw new Error('local store is not initialized');
    return meta;
  }

  /** Store this device's key (null forgets it). What it allows is learned on the next sync. */
  async setKey(key: string | null): Promise<void> {
    await this.patchMeta((meta) => {
      const { key: _key, access: _access, ...rest } = meta;
      void _key;
      void _access;
      return key === null ? rest : { ...rest, key };
    });
  }

  /** Remember that the server only lets this device read. */
  async setViewOnly(): Promise<void> {
    await this.patchMeta((meta) => ({ ...meta, access: 'viewer' }));
  }

  private async patchMeta(patch: (meta: Meta) => Meta): Promise<void> {
    const tx = this.db.transaction('meta', 'readwrite');
    await tx.store.put(patch((await tx.store.get('meta'))!), 'meta');
    await tx.done;
  }

  /**
   * Record a local edit: returns the operation that now waits in the outbox, or
   * null when nothing changed (every field was a text field already at that text).
   */
  async write(
    collection: string,
    docId: string,
    fields: Readonly<Record<string, JsonValue>>,
    now = Date.now(),
  ): Promise<Op | null> {
    const tx = this.db.transaction(['meta', 'docs', 'outbox'], 'readwrite');
    const meta = (await tx.objectStore('meta').get('meta'))!;
    if (meta.access === 'viewer') throw new Error('This device has view-only access to this space.');
    const docs = tx.objectStore('docs');
    const key = docKey(collection, docId);
    const current = await docs.get(key);
    // Text fields are given as the new full text; the operation carries only the
    // edit, by character id, computed against the text this device has now.
    const opFields: Record<string, JsonValue> = {};
    for (const [name, value] of Object.entries(fields)) {
      if (!isTextField(collection, name) || typeof value !== 'string') {
        opFields[name] = value;
        continue;
      }
      const field = current && Object.hasOwn(current.fields, name) ? current.fields[name] : undefined;
      const delta = textDelta(toTextState(field?.value, field?.hlc ?? ''), value);
      if (delta) opFields[name] = delta as JsonValue;
    }
    if (Object.keys(opFields).length === 0) {
      await tx.done;
      return null;
    }
    const clock = tick(meta.clock, now);
    const seq = meta.seq + 1;
    const op: Op = {
      id: opId(meta.replica, seq),
      replica: meta.replica,
      seq,
      hlc: encodeHlc(clock),
      collection,
      docId,
      fields: opFields,
      deps: meta.vv,
    };
    const { doc } = applyOp(current, op);
    await Promise.all([
      docs.put(doc, key),
      tx.objectStore('outbox').put(op),
      tx.objectStore('meta').put({ ...meta, clock, seq, vv: vvSet(meta.vv, meta.replica, seq) }, 'meta'),
    ]);
    await tx.done;
    return op;
  }

  /** The oldest unacknowledged local operations, in sequence order. */
  async pending(limit = Infinity): Promise<Op[]> {
    const ops: Op[] = [];
    let cursor = await this.db.transaction('outbox').store.openCursor();
    while (cursor && ops.length < limit) {
      ops.push(cursor.value);
      cursor = await cursor.continue();
    }
    return ops;
  }

  async pendingCount(): Promise<number> {
    return this.db.count('outbox');
  }

  /**
   * Merge a server response: drop acknowledged operations from the outbox,
   * record refusals and repair what they touched, then apply other replicas'
   * operations in log order and advance the cursor. All in one transaction, so
   * a crash half-way leaves the previous consistent state (and the next sync
   * simply repeats the exchange, which is idempotent).
   */
  async applyResponse(res: SyncResponse, now = Date.now()): Promise<ApplySummary> {
    const tx = this.db.transaction(['meta', 'docs', 'outbox', 'conflicts', 'rejected'], 'readwrite');
    const metaStore = tx.objectStore('meta');
    const docs = tx.objectStore('docs');
    const outbox = tx.objectStore('outbox');
    let meta = (await metaStore.get('meta'))!;
    let acked = 0;
    let refused = 0;
    let changed = false;

    for (const id of res.accepted) {
      const seq = seqOf(id, meta.replica);
      if (seq !== null && (await outbox.get(seq))) {
        await outbox.delete(seq);
        acked++;
      }
    }

    const rejectedSeqs = new Set<number>();
    for (const r of res.rejected) {
      const seq = seqOf(r.id, meta.replica);
      if (seq === null) continue;
      const op = await outbox.get(seq);
      // "Out of order" refusals are transient (an earlier op is missing); keep those.
      if (!op || r.reason.startsWith('out of order')) continue;
      rejectedSeqs.add(seq);
      await tx.objectStore('rejected').add({ op, reason: r.reason, at: now });
      await outbox.delete(seq);
      refused++;
    }
    if (rejectedSeqs.size > 0) {
      const stillPending = res.repairs.some((r) => Object.keys(r.fields).some((n) => isTextField(r.collection, n)))
        ? await outbox.getAll()
        : [];
      for (const repair of res.repairs) {
        const key = docKey(repair.collection, repair.id);
        const local = await docs.get(key);
        if (!local) continue;
        const fields: Record<string, FieldState> = { ...local.fields };
        // A text field holds every write's characters, not just the newest
        // write's, so it is rebuilt: the server's text plus this device's
        // operations that are still waiting to be sent.
        const textNames = new Set(
          [...Object.keys(local.fields), ...Object.keys(repair.fields)].filter((n) =>
            isTextField(repair.collection, n),
          ),
        );
        if (textNames.size > 0) {
          let rebuilt: DocState = {
            collection: repair.collection,
            id: repair.id,
            fields: Object.fromEntries(
              [...textNames].filter((n) => Object.hasOwn(repair.fields, n)).map((n) => [n, repair.fields[n]!]),
            ),
          };
          for (const op of stillPending) {
            if (op.collection !== repair.collection || op.docId !== repair.id) continue;
            const textOnly = Object.fromEntries(Object.entries(op.fields).filter(([n]) => textNames.has(n)));
            if (Object.keys(textOnly).length > 0) rebuilt = applyOp(rebuilt, { ...op, fields: textOnly }).doc;
          }
          for (const name of textNames) {
            if (Object.hasOwn(rebuilt.fields, name)) fields[name] = rebuilt.fields[name]!;
            else delete fields[name];
            const f = rebuilt.fields[name];
            if (f) meta = { ...meta, clock: receive(meta.clock, decodeHlc(f.hlc), now) };
          }
          changed = true;
        }
        for (const [name, f] of Object.entries(local.fields)) {
          if (textNames.has(name)) continue;
          if (f.replica !== meta.replica || !rejectedSeqs.has(f.seq)) continue;
          const server = Object.hasOwn(repair.fields, name) ? repair.fields[name] : undefined;
          if (server) fields[name] = server;
          else delete fields[name];
          changed = true;
        }
        await docs.put({ ...local, fields }, key);
      }
    }

    let applied = 0;
    const conflicts: Conflict[] = [];
    for (const { op } of res.ops) {
      if (op.replica === meta.replica || vvCovers(meta.vv, op.replica, op.seq)) continue;
      const key = docKey(op.collection, op.docId);
      const result = applyOp(await docs.get(key), op);
      await docs.put(result.doc, key);
      if (result.changed.length > 0) changed = true;
      conflicts.push(...result.conflicts);
      meta = {
        ...meta,
        clock: receive(meta.clock, decodeHlc(op.hlc), now),
        vv: vvSet(meta.vv, op.replica, op.seq),
      };
      applied++;
    }

    let snapshot: SnapshotCursor | undefined;
    if (res.snapshot) {
      // The log before our cursor was compacted: merge the server's documents
      // page by page. Pending local writes stay in the outbox and in `docs`
      // (they win or lose per field exactly as their operations would).
      const page = res.snapshot;
      let maxHlc: string | null = null;
      for (const incoming of page.docs) {
        const key = docKey(incoming.collection, incoming.id);
        const result = mergeDocState(await docs.get(key), incoming, meta.vv, page.vv);
        await docs.put(result.doc, key);
        if (result.changed.length > 0) changed = true;
        conflicts.push(...result.conflicts);
        for (const f of Object.values(incoming.fields)) {
          if (maxHlc === null || compareHlc(f.hlc, maxHlc) > 0) maxHlc = f.hlc;
        }
        applied++;
      }
      if (maxHlc !== null) meta = { ...meta, clock: receive(meta.clock, decodeHlc(maxHlc), now) };
      // Only the last page makes the snapshot's version vector ours.
      if (page.next === null) meta = { ...meta, vv: vvMerge(meta.vv, page.vv) };
      snapshot = page.next === null ? undefined : { at: page.at, after: page.next };
    }

    const conflictStore = tx.objectStore('conflicts');
    for (const c of conflicts) await conflictStore.add({ ...c, at: now });
    if (conflicts.length > 0) {
      const count = await conflictStore.count();
      let cursor = count > MAX_CONFLICTS_KEPT ? await conflictStore.openCursor() : null;
      for (let extra = count - MAX_CONFLICTS_KEPT; cursor && extra > 0; extra--) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
    }

    const { snapshot: _done, access: before, ...rest } = meta;
    void _done;
    if (before !== res.access) changed = true;
    await metaStore.put(
      {
        ...rest,
        ...(snapshot ? { snapshot } : {}),
        ...(res.access ? { access: res.access } : {}),
        cursor: Math.max(meta.cursor, res.cursor),
        lastSyncAt: now,
      },
      'meta',
    );
    await tx.done;
    return { applied, acked, refused, conflicts, rejected: res.rejected, changed };
  }

  async docs(collection: string): Promise<DocState[]> {
    const range = IDBKeyRange.bound(`${collection}/`, `${collection}/￿`);
    return this.db.getAll('docs', range);
  }

  async doc(collection: string, id: string): Promise<DocState | undefined> {
    return this.db.get('docs', docKey(collection, id));
  }

  /** Most recent conflicts first. */
  async conflicts(limit = 50): Promise<StoredConflict[]> {
    const out: StoredConflict[] = [];
    let cursor = await this.db.transaction('conflicts').store.openCursor(null, 'prev');
    while (cursor && out.length < limit) {
      out.push(cursor.value);
      cursor = await cursor.continue();
    }
    return out;
  }

  async dismissConflict(key: number): Promise<void> {
    await this.db.delete('conflicts', key);
  }

  async clearConflicts(): Promise<void> {
    await this.db.clear('conflicts');
  }

  async rejections(): Promise<StoredRejection[]> {
    return this.db.getAll('rejected');
  }
}

function seqOf(id: string, replica: string): number | null {
  const prefix = `${replica}:`;
  if (!id.startsWith(prefix)) return null;
  const seq = Number(id.slice(prefix.length));
  return Number.isSafeInteger(seq) && seq > 0 ? seq : null;
}
