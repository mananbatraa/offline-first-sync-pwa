import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeHlc, receive, tick, zeroHlc, decodeHlc, type Hlc } from '../src/hlc.ts';
import { applyOp, docValues, mergeDocState, opId, type DocState, type JsonValue, type Op } from '../src/ops.ts';
import { toTask, validateFields } from '../src/schema.ts';
import {
  applyTextDelta,
  checkTextDelta,
  EMPTY_TEXT,
  joinText,
  textAuthors,
  textDelta,
  textValue,
  toTextState,
  type TextDelta,
  type TextState,
} from '../src/text.ts';
import { vvCovers, vvMerge, vvSet, type VersionVector } from '../src/version-vector.ts';

const hlc = (wall: number, node: string, counter = 0) => encodeHlc({ wall, counter, node });

/** Edit `state` to read `next`, as a write stamped `at` would. */
function edit(state: TextState, next: string, at: string): TextState {
  const delta = textDelta(state, next);
  return delta ? applyTextDelta(state, at, delta) : state;
}

describe('text delta', () => {
  it('turns typing into inserts and deletes by character id', () => {
    let s = edit(EMPTY_TEXT, 'buy milk', hlc(1, 'a'));
    expect(textValue(s as unknown as JsonValue)).toBe('buy milk');
    s = edit(s, 'buy oat milk', hlc(2, 'a'));
    expect(textValue(s as unknown as JsonValue)).toBe('buy oat milk');
    const delta = textDelta(s, 'buy milk')!;
    expect(delta.ins).toBeUndefined();
    expect(delta.del).toEqual([[hlc(2, 'a'), 0, 4]]);
    expect(textDelta(s, 'buy oat milk')).toBeNull();
  });

  it('keeps an edit as a few spans, not one entry per character', () => {
    let s = edit(EMPTY_TEXT, 'hello world', hlc(1, 'a'));
    s = edit(s, 'hello brave world', hlc(2, 'a'));
    s = edit(s, 'hello world', hlc(3, 'a'));
    expect(s.spans).toEqual([
      { h: hlc(1, 'a'), o: 0, t: 'hello ', p: null },
      { h: hlc(2, 'a'), o: 0, n: 6, p: [hlc(1, 'a'), 5] },
      { h: hlc(1, 'a'), o: 6, t: 'world' },
    ]);
  });

  it('never splits a surrogate pair', () => {
    let s = edit(EMPTY_TEXT, 'a😀b', hlc(1, 'a'));
    s = edit(s, 'a😃b', hlc(2, 'a')); // same high surrogate
    expect(textValue(s as unknown as JsonValue)).toBe('a😃b');
    const delta = textDelta(edit(EMPTY_TEXT, '😀', hlc(1, 'a')), '😃')!;
    expect(delta.ins?.[0]?.s).toBe('😃');
  });

  it('reaches any target string', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ unit: 'binary', maxLength: 12 }), { minLength: 1, maxLength: 8 }), (texts) => {
        let s = EMPTY_TEXT;
        texts.forEach((t, i) => {
          s = edit(s, t, hlc(i + 1, 'a'));
          expect(textValue(s as unknown as JsonValue)).toBe(t);
        });
      }),
      { numRuns: 300 },
    );
  });

  it('is idempotent: applying an operation twice changes nothing', () => {
    const s = edit(EMPTY_TEXT, 'abc', hlc(1, 'a'));
    const delta = textDelta(s, 'aXbc')!;
    const once = applyTextDelta(s, hlc(2, 'a'), delta);
    expect(applyTextDelta(once, hlc(2, 'a'), delta)).toEqual(once);
  });
});

describe('concurrent text edits', () => {
  const base = edit(EMPTY_TEXT, 'Call the plumber. Pay rent.', hlc(1, 'a'));

  it('edits to different parts of the text both survive, in either order', () => {
    const laptop = textDelta(base, 'Call the plumber at 9. Pay rent.')!;
    const phone = textDelta(base, 'Call the plumber. Pay rent by Friday.')!;
    const ab = applyTextDelta(applyTextDelta(base, hlc(2, 'a'), laptop), hlc(3, 'b'), phone);
    const ba = applyTextDelta(applyTextDelta(base, hlc(3, 'b'), phone), hlc(2, 'a'), laptop);
    expect(ab).toEqual(ba);
    expect(textValue(ab as unknown as JsonValue)).toBe('Call the plumber at 9. Pay rent by Friday.');
  });

  it('two inserts at the same place are not interleaved; the newer comes first', () => {
    const x = textDelta(base, 'Call the plumber. Pay rent. Water plants.')!;
    const y = textDelta(base, 'Call the plumber. Pay rent. Buy bread.')!;
    const s = applyTextDelta(applyTextDelta(base, hlc(2, 'a'), x), hlc(3, 'b'), y);
    expect(textValue(s as unknown as JsonValue)).toBe('Call the plumber. Pay rent. Buy bread. Water plants.');
  });

  it('a delete and a concurrent insert inside the deleted range keep the insert', () => {
    const del = textDelta(base, 'Pay rent.')!;
    const ins = textDelta(base, 'Call the (good) plumber. Pay rent.')!;
    const s = applyTextDelta(applyTextDelta(base, hlc(2, 'a'), del), hlc(3, 'b'), ins);
    expect(textValue(s as unknown as JsonValue)).toBe('(good) Pay rent.');
  });

  it('an insert after a character this replica never got goes to the start, the same everywhere', () => {
    const delta: TextDelta = { ins: [{ a: [hlc(9, 'z'), 0], s: 'orphan ' }] };
    expect(textValue(applyTextDelta(base, hlc(10, 'b'), delta) as unknown as JsonValue)).toBe(
      'orphan Call the plumber. Pay rent.',
    );
  });
});

describe('joinText', () => {
  it('a plain string from before text fields converts the same on every replica', () => {
    expect(toTextState('old notes', hlc(5, 'a'))).toEqual({
      $text: 1,
      spans: [{ h: hlc(5, 'a'), o: 0, t: 'old notes', p: null }],
    });
    expect(toTextState('', hlc(5, 'a'))).toEqual(EMPTY_TEXT);
    expect(textValue(toTextState(undefined, hlc(5, 'a')) as unknown as JsonValue)).toBe('');
  });

  it('a deletion on either side wins over the character', () => {
    const a = edit(base(), 'Pay rent.', hlc(2, 'a'));
    const b = edit(base(), 'Call the plumber. Pay rent!', hlc(3, 'b'));
    expect(textValue(joinText(a, b) as unknown as JsonValue)).toBe('Pay rent!');
    expect(joinText(a, b)).toEqual(joinText(b, a));
  });

  function base(): TextState {
    return edit(EMPTY_TEXT, 'Call the plumber. Pay rent.', hlc(1, 'a'));
  }
});

/**
 * A simulation like the per-field one in ops.test.ts, for one text field:
 * replicas edit their copy at random positions and exchange operations in
 * random causal order. At the end every replica, a fresh replica fed the log in
 * another order, and the join of all states must agree.
 */
interface TextOp {
  replica: string;
  seq: number;
  hlc: string;
  delta: TextDelta;
  deps: VersionVector;
}
interface Replica {
  name: string;
  clock: Hlc;
  vv: VersionVector;
  seq: number;
  state: TextState;
}

const step = fc.oneof(
  fc.record({
    kind: fc.constant('edit' as const),
    replica: fc.integer({ min: 0, max: 2 }),
    at: fc.double({ min: 0, max: 1, noNaN: true }),
    remove: fc.integer({ min: 0, max: 4 }),
    insert: fc.string({ unit: fc.constantFrom('a', 'b', 'c', ' ', '😀'), maxLength: 4 }),
    clock: fc.integer({ min: 0, max: 30 }),
  }),
  fc.record({
    kind: fc.constant('deliver' as const),
    replica: fc.integer({ min: 0, max: 2 }),
    pick: fc.nat(),
    clock: fc.integer({ min: 0, max: 30 }),
  }),
);

function deliverable(r: Replica, log: readonly TextOp[]): TextOp[] {
  return log.filter(
    (o) =>
      !vvCovers(r.vv, o.replica, o.seq) &&
      (r.vv[o.replica] ?? 0) === o.seq - 1 &&
      Object.entries(o.deps).every(([k, v]) => (r.vv[k] ?? 0) >= v),
  );
}

function receiveOp(r: Replica, o: TextOp, now: number): void {
  r.state = applyTextDelta(r.state, o.hlc, o.delta);
  r.vv = vvSet(r.vv, o.replica, o.seq);
  r.clock = receive(r.clock, decodeHlc(o.hlc), now);
}

it('replicas converge whatever the delivery order (RGA properties)', () => {
  fc.assert(
    fc.property(fc.array(step, { maxLength: 50 }), fc.nat(), (steps, seed) => {
      const replicas: Replica[] = ['a', 'b', 'c'].map((name) => ({
        name,
        clock: zeroHlc(name),
        vv: {},
        seq: 0,
        state: EMPTY_TEXT,
      }));
      const log: TextOp[] = [];
      for (const s of steps) {
        const r = replicas[s.replica]!;
        if (s.kind === 'edit') {
          const text = textValue(r.state as unknown as JsonValue);
          const at = Math.floor(s.at * text.length);
          const next = text.slice(0, at) + s.insert + text.slice(at + s.remove);
          const delta = textDelta(r.state, next);
          if (!delta) continue;
          r.clock = tick(r.clock, s.clock);
          r.seq++;
          const o: TextOp = { replica: r.name, seq: r.seq, hlc: encodeHlc(r.clock), delta, deps: r.vv };
          r.state = applyTextDelta(r.state, o.hlc, delta);
          expect(textValue(r.state as unknown as JsonValue)).toBe(next);
          r.vv = vvSet(r.vv, r.name, r.seq);
          log.push(o);
        } else {
          const ready = deliverable(r, log);
          if (ready.length > 0) receiveOp(r, ready[s.pick % ready.length]!, s.clock);
        }
      }
      // Everyone catches up, in log order for some and a shuffled causal order for a newcomer.
      for (const r of replicas)
        for (let ready = deliverable(r, log); ready.length > 0; ready = deliverable(r, log)) {
          receiveOp(r, ready[0]!, 0);
        }
      const fresh: Replica = { name: 'd', clock: zeroHlc('d'), vv: {}, seq: 0, state: EMPTY_TEXT };
      let pick = seed;
      for (let ready = deliverable(fresh, log); ready.length > 0; ready = deliverable(fresh, log)) {
        receiveOp(fresh, ready[pick % ready.length]!, 0);
        pick = (pick * 1103515245 + 12345) % 2 ** 31;
      }
      for (const r of replicas) expect(r.state).toEqual(fresh.state);
      // State-based: joining the replicas' states gives the same.
      expect(joinText(joinText(replicas[0]!.state, replicas[1]!.state), replicas[2]!.state)).toEqual(fresh.state);
    }),
    { numRuns: 400 },
  );
});

it('joinText is commutative, associative and idempotent over states built from one log', () => {
  fc.assert(
    fc.property(
      fc.array(fc.tuple(fc.nat(3), fc.string({ maxLength: 5 }), fc.double({ min: 0, max: 1, noNaN: true })), {
        maxLength: 12,
      }),
      fc.array(fc.nat(), { minLength: 3, maxLength: 3 }),
      (edits, cuts) => {
        // One causal history; prefixes of it stand in for replicas at different points.
        const states: TextState[] = [EMPTY_TEXT];
        edits.forEach(([, ins, at], i) => {
          const prev = states.at(-1)!;
          const text = textValue(prev as unknown as JsonValue);
          const pos = Math.floor(at * text.length);
          states.push(edit(prev, text.slice(0, pos) + ins + text.slice(pos + 1), hlc(i + 1, 'a')));
        });
        const [x, y, z] = cuts.map((c) => states[c % states.length]!) as [TextState, TextState, TextState];
        expect(joinText(x, y)).toEqual(joinText(y, x));
        expect(joinText(joinText(x, y), z)).toEqual(joinText(x, joinText(y, z)));
        expect(joinText(x, x)).toEqual(x);
        expect(joinText(x, states.at(-1)!)).toEqual(states.at(-1)!);
      },
    ),
    { numRuns: 300 },
  );
});

describe('text fields in documents', () => {
  function op(replica: string, seq: number, wall: number, fields: Record<string, JsonValue>, deps = {}): Op {
    return {
      id: opId(replica, seq),
      replica,
      seq,
      hlc: hlc(wall, replica),
      collection: 'tasks',
      docId: 't1',
      fields,
      deps: { ...deps, [replica]: seq - 1 },
    };
  }
  const notes = (doc: DocState) => toTask('t1', docValues(doc)).notes;
  const create = op('a', 1, 1, { title: 'chores', notes: { ins: [{ a: null, s: 'plumber, rent' }] } });
  const doc1 = applyOp(undefined, create).doc;
  const state1 = doc1.fields.notes!.value as unknown as TextState;

  it('merge concurrent notes edits instead of reporting a conflict', () => {
    const laptop = op('a', 2, 5, { notes: textDelta(state1, 'plumber at 9, rent') as JsonValue }, { a: 1 });
    const phone = op('b', 1, 4, { notes: textDelta(state1, 'plumber, rent, bread') as JsonValue }, { a: 1 });
    const one = applyOp(applyOp(doc1, laptop).doc, phone);
    const two = applyOp(applyOp(doc1, phone).doc, laptop);
    expect(one.conflicts).toEqual([]);
    expect(one.changed).toEqual(['notes']);
    expect(notes(one.doc)).toBe('plumber at 9, rent, bread');
    expect(one.doc).toEqual(two.doc);
    // The field's metadata names the newest write.
    expect(one.doc.fields.notes).toMatchObject({ hlc: hlc(5, 'a'), replica: 'a', seq: 2 });
    expect(docValues(one.doc).notes).toBe('plumber at 9, rent, bread');
  });

  it('a snapshot merge joins notes, also when the local side is an old plain string', () => {
    const local: DocState = {
      collection: 'tasks',
      id: 't1',
      fields: { notes: { value: 'plumber, rent', hlc: create.hlc, replica: 'a', seq: 1 } },
    };
    const edited = applyOp(
      doc1,
      op('b', 1, 4, { notes: textDelta(state1, 'plumber, rent, bread') as JsonValue }, { a: 1 }),
    );
    const merged = mergeDocState(local, edited.doc, vvMerge({}, { a: 1 }), { a: 1, b: 1 });
    expect(merged.conflicts).toEqual([]);
    expect(merged.changed).toEqual(['title', 'notes']);
    expect(notes(merged.doc)).toBe('plumber, rent, bread');
  });

  it('the schema accepts edits and refuses whole strings and malformed edits', () => {
    expect(validateFields('tasks', { notes: { ins: [{ a: null, s: 'x' }] } })).toEqual([]);
    expect(validateFields('tasks', { notes: { del: [[hlc(1, 'a'), 0, 3]] } })).toEqual([]);
    expect(validateFields('tasks', { notes: 'whole string' })).toEqual([
      'notes must be a text edit ({ins, del}), not a whole string',
    ]);
    const bad: JsonValue[] = [
      {},
      { ins: [] },
      { ins: [{ a: null, s: '' }] },
      { ins: [{ a: ['nope', 0], s: 'x' }] },
      { ins: [{ a: null, s: 'x', extra: 1 }] },
      { del: [[hlc(1, 'a'), 0, 0]] },
      { del: [[hlc(1, 'a'), -1, 1]] },
      { other: [] },
      { ins: [{ a: null, s: 'x'.repeat(4001) }] },
    ];
    for (const v of bad) expect(checkTextDelta(v, 4000)).not.toBeNull();
  });
});

describe('textAuthors', () => {
  it('splits the visible text by the device that typed it', () => {
    const base = edit(EMPTY_TEXT, 'plumber, rent', hlc(1, 'laptop'));
    const laptop = applyTextDelta(base, hlc(3, 'laptop'), textDelta(base, 'plumber at 9, rent')!);
    const both = applyTextDelta(laptop, hlc(2, 'phone'), textDelta(base, 'plumber, rent, bread')!);
    expect(visible(both)).toBe('plumber at 9, rent, bread');
    expect(textAuthors(both)).toEqual([
      { text: 'plumber at 9, rent', author: 'laptop' },
      { text: ', bread', author: 'phone' },
    ]);
  });

  it('skips deleted text and merges what is left by the same device', () => {
    let s = edit(EMPTY_TEXT, 'call mum', hlc(1, 'a'));
    s = edit(s, 'call dad and mum', hlc(2, 'b'));
    expect(textAuthors(s).map((r) => r.author)).toEqual(['a', 'b', 'a']);
    s = edit(s, 'call mum', hlc(3, 'c'));
    expect(textAuthors(s)).toEqual([{ text: 'call mum', author: 'a' }]);
    expect(textAuthors(edit(s, '', hlc(4, 'c')))).toEqual([]);
  });

  it('credits a plain string from before text fields to its writer, and an unreadable id to nobody', () => {
    expect(textAuthors(toTextState('old notes', hlc(5, 'tablet')))).toEqual([{ text: 'old notes', author: 'tablet' }]);
    expect(textAuthors({ $text: 1, spans: [{ h: 'garbage', o: 0, t: 'x', p: null }] })).toEqual([
      { text: 'x', author: '' },
    ]);
  });

  it('always adds up to the visible text', () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        let s = EMPTY_TEXT;
        for (const o of randomLog(steps)) s = applyTextDelta(s, o.hlc, o.delta);
        const runs = textAuthors(s);
        expect(runs.map((r) => r.text).join('')).toBe(visible(s));
        for (let i = 1; i < runs.length; i++) expect(runs[i]!.author).not.toBe(runs[i - 1]!.author);
      }),
      { numRuns: 200 },
    );
  });
});

/** Run random steps (edits and causal deliveries between three replicas) and return the log. */
function randomLog(steps: readonly (typeof step extends fc.Arbitrary<infer T> ? T : never)[]): TextOp[] {
  const replicas: Replica[] = ['a', 'b', 'c'].map((name) => ({
    name,
    clock: zeroHlc(name),
    vv: {},
    seq: 0,
    state: EMPTY_TEXT,
  }));
  const log: TextOp[] = [];
  for (const s of steps) {
    const r = replicas[s.replica]!;
    if (s.kind === 'edit') {
      const text = visible(r.state);
      const at = Math.floor(s.at * text.length);
      const delta = textDelta(r.state, text.slice(0, at) + s.insert + text.slice(at + s.remove));
      if (!delta) continue;
      r.clock = tick(r.clock, s.clock);
      r.seq++;
      const o: TextOp = { replica: r.name, seq: r.seq, hlc: encodeHlc(r.clock), delta, deps: r.vv };
      r.state = applyTextDelta(r.state, o.hlc, delta);
      r.vv = vvSet(r.vv, r.name, r.seq);
      log.push(o);
    } else {
      const ready = deliverable(r, log);
      if (ready.length > 0) receiveOp(r, ready[s.pick % ready.length]!, s.clock);
    }
  }
  return log;
}

function visible(s: TextState): string {
  return textValue(s as unknown as JsonValue);
}
