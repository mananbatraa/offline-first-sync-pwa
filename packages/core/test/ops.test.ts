import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeHlc, receive, tick, zeroHlc, decodeHlc, type Hlc } from '../src/hlc.ts';
import {
  applyOp,
  docValues,
  jsonEqual,
  opId,
  type Conflict,
  type DocState,
  type JsonValue,
  type Op,
} from '../src/ops.ts';
import { vvSet, type VersionVector } from '../src/version-vector.ts';

function op(
  replica: string,
  seq: number,
  wall: number,
  fields: Record<string, JsonValue>,
  deps: VersionVector = {},
): Op {
  return {
    id: opId(replica, seq),
    replica,
    seq,
    hlc: encodeHlc({ wall, counter: 0, node: replica }),
    collection: 'tasks',
    docId: 't1',
    fields,
    deps: { ...deps, [replica]: seq - 1 },
  };
}

function applyAll(ops: readonly Op[]): { doc: DocState | undefined; conflicts: Conflict[] } {
  let doc: DocState | undefined;
  const conflicts: Conflict[] = [];
  for (const o of ops) {
    const r = applyOp(doc, o);
    doc = r.doc;
    conflicts.push(...r.conflicts);
  }
  return { doc, conflicts };
}

describe('applyOp', () => {
  it('creates a document from the first write', () => {
    const r = applyOp(undefined, op('a', 1, 100, { title: 'milk', done: false }));
    expect(docValues(r.doc)).toEqual({ title: 'milk', done: false });
    expect(r.changed).toEqual(['title', 'done']);
    expect(r.conflicts).toEqual([]);
  });

  it('a later causal edit overwrites without a conflict', () => {
    const first = op('a', 1, 100, { title: 'milk' });
    const second = op('b', 1, 200, { title: 'oat milk' }, { a: 1 });
    const { doc, conflicts } = applyAll([first, second]);
    expect(docValues(doc!)).toEqual({ title: 'oat milk' });
    expect(conflicts).toEqual([]);
  });

  it('concurrent writes to the same field: larger HLC wins and a conflict is reported', () => {
    const base = op('a', 1, 100, { title: 'milk' });
    const fromA = op('a', 2, 300, { title: 'whole milk' });
    const fromB = op('b', 1, 200, { title: 'oat milk' }, { a: 1 });
    for (const order of [
      [base, fromA, fromB],
      [base, fromB, fromA],
    ]) {
      const { doc, conflicts } = applyAll(order);
      expect(docValues(doc!).title).toBe('whole milk');
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({
        field: 'title',
        kept: { value: 'whole milk', replica: 'a' },
        discarded: { value: 'oat milk', replica: 'b' },
      });
    }
  });

  it('concurrent writes to different fields both survive', () => {
    const base = op('a', 1, 100, { title: 'milk', done: false });
    const rename = op('a', 2, 300, { title: 'oat milk' });
    const finish = op('b', 1, 200, { done: true }, { a: 1 });
    const { doc, conflicts } = applyAll([base, finish, rename]);
    expect(docValues(doc!)).toEqual({ title: 'oat milk', done: true });
    expect(conflicts).toEqual([]);
  });

  it('concurrent writes of the same value are not a conflict', () => {
    const base = op('a', 1, 100, { done: false });
    const { conflicts } = applyAll([base, op('a', 2, 300, { done: true }), op('b', 1, 200, { done: true }, { a: 1 })]);
    expect(conflicts).toEqual([]);
  });

  it('exact wall/counter ties are broken by replica id', () => {
    const x = op('x', 1, 100, { title: 'from x' });
    const y = op('y', 1, 100, { title: 'from y' });
    expect(docValues(applyAll([x, y]).doc!).title).toBe('from y');
    expect(docValues(applyAll([y, x]).doc!).title).toBe('from y');
  });

  it('is idempotent: re-delivering an operation leaves the document unchanged', () => {
    // Replicas also drop duplicates before merging (version vector check), so a
    // re-delivery never reaches applyOp in practice; the state must not care.
    const a = op('a', 1, 100, { title: 'milk' });
    const b = op('b', 1, 200, { title: 'eggs' });
    const once = applyAll([a, b]);
    expect(applyAll([a, b, a, b]).doc).toEqual(once.doc);
    expect(applyAll([a, a]).conflicts).toEqual([]);
  });

  it('an old op of the same replica re-delivered late is not a conflict', () => {
    const a1 = op('a', 1, 100, { title: 'v1' });
    const a2 = op('a', 2, 200, { title: 'v2' });
    const { doc, conflicts } = applyAll([a1, a2, a1]);
    expect(docValues(doc!).title).toBe('v2');
    expect(conflicts).toEqual([]);
  });

  it('refuses an operation for another document', () => {
    const doc = applyOp(undefined, op('a', 1, 100, { title: 'x' })).doc;
    expect(() => applyOp(doc, { ...op('a', 2, 200, { title: 'y' }), docId: 'other' })).toThrow(/targets/);
  });

  it('does not treat __proto__ specially', () => {
    const o: Op = { ...op('a', 1, 100, {}), fields: JSON.parse('{"__proto__": "x", "title": "t"}') };
    const r = applyOp(undefined, o);
    expect(Object.keys(r.doc.fields).sort()).toEqual(['__proto__', 'title']);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('jsonEqual', () => {
  it('compares structurally', () => {
    expect(jsonEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toBe(true);
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonEqual([1], { 0: 1 })).toBe(false);
    expect(jsonEqual(null, {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Convergence: a randomized simulation of replicas that write while offline and
// sync through a server log in arbitrary interleavings.
// ---------------------------------------------------------------------------

interface SimReplica {
  id: string;
  clock: Hlc;
  seq: number;
  vv: VersionVector;
  docs: Map<string, DocState>;
  outbox: Op[];
  cursor: number;
  conflicts: Conflict[];
}

function newReplica(id: string): SimReplica {
  return { id, clock: zeroHlc(id), seq: 0, vv: {}, docs: new Map(), outbox: [], cursor: 0, conflicts: [] };
}

function apply(r: SimReplica, o: Op): void {
  const res = applyOp(r.docs.get(o.docId), o);
  r.docs.set(o.docId, res.doc);
  r.conflicts.push(...res.conflicts);
}

function localWrite(r: SimReplica, now: number, docId: string, fields: Record<string, JsonValue>): void {
  r.clock = tick(r.clock, now);
  r.seq += 1;
  const o: Op = {
    id: opId(r.id, r.seq),
    replica: r.id,
    seq: r.seq,
    hlc: encodeHlc(r.clock),
    collection: 'tasks',
    docId,
    fields,
    deps: r.vv,
  };
  r.vv = vvSet(r.vv, r.id, r.seq);
  r.outbox.push(o);
  apply(r, o);
}

function sync(r: SimReplica, log: Op[], now: number): void {
  for (const o of r.outbox) if (!log.some((l) => l.id === o.id)) log.push(o);
  r.outbox = [];
  for (; r.cursor < log.length; r.cursor++) {
    const o = log[r.cursor]!;
    if (o.replica === r.id) continue;
    r.clock = receive(r.clock, decodeHlc(o.hlc), now);
    r.vv = vvSet(r.vv, o.replica, o.seq);
    apply(r, o);
  }
}

function snapshot(docs: Map<string, DocState>): Record<string, Record<string, JsonValue>> {
  const out: Record<string, Record<string, JsonValue>> = {};
  for (const [id, d] of [...docs].sort(([a], [b]) => (a < b ? -1 : 1))) out[id] = docValues(d);
  return out;
}

const action = fc.oneof(
  fc.record({
    kind: fc.constant('write' as const),
    replica: fc.integer({ min: 0, max: 2 }),
    doc: fc.constantFrom('t1', 't2'),
    fields: fc.dictionary(
      fc.constantFrom('title', 'done', 'priority'),
      fc.oneof(fc.string({ maxLength: 3 }), fc.boolean()),
      {
        minKeys: 1,
      },
    ),
    // Clocks are deliberately skewed and may run backwards.
    clock: fc.integer({ min: 0, max: 50 }),
  }),
  fc.record({
    kind: fc.constant('sync' as const),
    replica: fc.integer({ min: 0, max: 2 }),
    clock: fc.integer({ min: 0, max: 50 }),
  }),
);

describe('convergence', () => {
  it('all replicas and the server agree after everyone syncs, for any interleaving', () => {
    fc.assert(
      fc.property(fc.array(action, { maxLength: 60 }), (actions) => {
        const replicas = ['r0', 'r1', 'r2'].map(newReplica);
        const log: Op[] = [];
        for (const a of actions) {
          const r = replicas[a.replica]!;
          if (a.kind === 'write') localWrite(r, a.clock, a.doc, a.fields);
          else sync(r, log, a.clock);
        }
        for (let round = 0; round < 2; round++) for (const r of replicas) sync(r, log, 100);

        const server = new Map<string, DocState>();
        for (const o of log) server.set(o.docId, applyOp(server.get(o.docId), o).doc);
        const expected = snapshot(server);
        for (const r of replicas) expect(snapshot(r.docs)).toEqual(expected);
      }),
      { numRuns: 300 },
    );
  });

  it('applying any set of operations in any order yields the same document', () => {
    const anyOp = fc
      .record({
        replica: fc.constantFrom('a', 'b', 'c'),
        seq: fc.integer({ min: 1, max: 5 }),
        wall: fc.integer({ min: 0, max: 10 }),
        fields: fc.dictionary(fc.constantFrom('title', 'done'), fc.integer({ min: 0, max: 3 }), { minKeys: 1 }),
      })
      .map(({ replica, seq, wall, fields }) => ({
        ...op(replica, seq, wall, fields),
        hlc: encodeHlc({ wall, counter: seq, node: replica }),
      }));
    fc.assert(
      fc.property(
        fc
          .uniqueArray(anyOp, { selector: (o) => o.id, minLength: 1, maxLength: 12 })
          .chain((ops) =>
            fc.tuple(fc.constant(ops), fc.shuffledSubarray(ops, { minLength: ops.length, maxLength: ops.length })),
          ),
        ([ops, shuffled]) => {
          expect(applyAll(shuffled).doc).toEqual(applyAll(ops).doc);
        },
      ),
    );
  });

  it('a write made after syncing never reports a conflict with what it saw', () => {
    const a = newReplica('a');
    const b = newReplica('b');
    const log: Op[] = [];
    localWrite(a, 10, 't1', { title: 'one' });
    sync(a, log, 10);
    sync(b, log, 5); // b's clock is behind a's
    localWrite(b, 5, 't1', { title: 'two' });
    sync(b, log, 5);
    sync(a, log, 20);
    expect(docValues(a.docs.get('t1')!).title).toBe('two');
    expect(a.conflicts).toEqual([]);
    expect(b.conflicts).toEqual([]);
  });
});
