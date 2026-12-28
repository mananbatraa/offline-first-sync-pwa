import { compareHlc, decodeHlc, isValidHlc } from './hlc.ts';
import type { JsonValue } from './ops.ts';

/**
 * Collaborative text: a sequence CRDT (RGA, Roh et al. 2011) for fields where
 * last-writer-wins would throw work away. Two devices that edit different parts
 * of a task's notes offline both keep their edits; with a plain LWW register one
 * of them would be overwritten (and only offered back as a conflict).
 *
 * Every character inserted by an operation gets a unique id `(hlc, offset)`:
 * the operation's HLC timestamp and the character's index among the characters
 * that operation inserted. A character is inserted *after* another character
 * (its parent) or at the start. Siblings, characters inserted after the same
 * parent, are ordered by descending id, so the newest insert sits right after
 * its parent. Because an operation's HLC is larger than every timestamp its
 * author had seen, a character's id is always larger than its parent's, and the
 * document order can be built by scanning (see `integrate`). Deleted characters
 * stay as tombstones (without their text) so later inserts can still find their
 * parents; deletes only ever set a flag. The result is the same on every
 * replica, whatever order the operations arrive in, and states can be joined
 * (`joinText`) as well as built from operations, which is what log compaction
 * needs.
 *
 * Positions are UTF-16 code units, like a textarea's selection; `textDelta`
 * never splits a surrogate pair.
 */

/** A character id: the HLC of the operation that inserted it and its offset in it. */
export type CharId = readonly [hlc: string, offset: number];

/**
 * A run of characters `(h, o) … (h, o + len - 1)`, each one inserted after the
 * previous. `p` is the parent of the first one: omitted when it is `(h, o - 1)`,
 * `null` for the start of the text. Deleted runs keep only their length (`n`).
 */
export interface TextSpan {
  readonly h: string;
  readonly o: number;
  readonly t?: string;
  readonly n?: number;
  readonly p?: CharId | null;
}

/** The merged value of a text field, stored as a field value (plain JSON). */
export interface TextState {
  readonly $text: 1;
  readonly spans: readonly TextSpan[];
}

/**
 * What one operation does to a text field: delete ranges of existing characters
 * (`[hlc, offset, count]`), and insert strings, each after a character (`a`) or
 * at the start (`null`). Inserted characters take ids `(op hlc, k)` with `k`
 * counting from 0 across all inserts of the operation, in order, so a later
 * insert can name an earlier one's characters as its parent.
 */
export interface TextDelta {
  readonly ins?: readonly { readonly a: CharId | null; readonly s: string }[];
  readonly del?: readonly (readonly [hlc: string, offset: number, count: number])[];
}

export const EMPTY_TEXT: TextState = { $text: 1, spans: [] };

/** Limits for one operation's delta (the server refuses larger ones). */
export const MAX_TEXT_INSERTS = 64;
export const MAX_TEXT_DELETE_RANGES = 1024;

interface Char {
  h: string;
  o: number;
  ch: string;
  del: boolean;
  /** Effective parent (null = start); not used for ordering, kept so states can be joined. */
  p: CharId | null;
}

const key = (h: string, o: number): string => `${o}@${h}`;

function compareId(ah: string, ao: number, bh: string, bo: number): number {
  return compareHlc(ah, bh) || ao - bo;
}

export function isTextState(value: unknown): value is TextState {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && (value as TextState).$text === 1;
}

/** The visible text of a field value: a text state, a plain (legacy) string, or anything else as ''. */
export function textValue(value: JsonValue | undefined): string {
  if (typeof value === 'string') return value;
  if (!isTextState(value)) return '';
  let out = '';
  for (const span of value.spans) if (span.t !== undefined) out += span.t;
  return out;
}

/** A stretch of visible text typed by one device (its replica id; '' if unknown). */
export interface AuthorRun {
  readonly text: string;
  readonly author: string;
}

/**
 * Who typed what: the visible text split into runs by the device that inserted
 * each character. Character ids carry the HLC of the inserting operation, and
 * an HLC's node id is the replica id, so this needs no extra metadata. Deleted
 * characters are skipped, so neighbouring runs by the same device merge.
 */
export function textAuthors(state: TextState): AuthorRun[] {
  const runs: { text: string; author: string }[] = [];
  const nodes = new Map<string, string>();
  for (const span of state.spans) {
    if (span.t === undefined || span.t === '') continue;
    let author = nodes.get(span.h);
    if (author === undefined) {
      author = isValidHlc(span.h) ? decodeHlc(span.h).node : '';
      nodes.set(span.h, author);
    }
    const last = runs.at(-1);
    if (last && last.author === author) last.text += span.t;
    else runs.push({ text: span.t, author });
  }
  return runs;
}

/**
 * A field value as a text state. A plain string (a value written before the
 * field became collaborative text) becomes one run inserted at the start by the
 * write that set it, so every replica converts it to the same state.
 */
export function toTextState(value: JsonValue | undefined, hlc: string): TextState {
  if (isTextState(value)) return value;
  if (typeof value === 'string' && value !== '') return { $text: 1, spans: [{ h: hlc, o: 0, t: value, p: null }] };
  return EMPTY_TEXT;
}

/** A mutable, expanded copy of a state: one entry per character, in document order. */
class Doc {
  readonly chars: Char[] = [];
  private readonly ids = new Set<string>();

  constructor(state: TextState) {
    for (const span of state.spans) {
      const len = span.t !== undefined ? span.t.length : (span.n ?? 0);
      for (let i = 0; i < len; i++) {
        const p: CharId | null = i > 0 || span.p === undefined ? [span.h, span.o + i - 1] : span.p;
        this.chars.push({ h: span.h, o: span.o + i, ch: span.t?.[i] ?? '', del: span.t === undefined, p });
        this.ids.add(key(span.h, span.o + i));
      }
    }
  }

  has(h: string, o: number): boolean {
    return this.ids.has(key(h, o));
  }

  private indexOf(h: string, o: number): number {
    if (!this.has(h, o)) return -1;
    return this.chars.findIndex((c) => c.h === h && c.o === o);
  }

  /**
   * Insert characters `(h, o) … (h, o + text.length - 1)` as a chain after
   * `parent`. Skipping every following character with a larger id passes the
   * parent's newer children and everything inside them (descendants always have
   * larger ids than their ancestors) and stops at the first older sibling or at
   * the end of the parent's subtree. A parent this replica does not have (its
   * operation was refused by the server) counts as the start, the same on every
   * replica that lacks it.
   */
  integrate(h: string, o: number, text: string, parent: CharId | null, deleted = false): void {
    let pos = 0;
    let p = parent;
    if (p) {
      const at = this.indexOf(p[0], p[1]);
      if (at < 0) p = null;
      else pos = at + 1;
    }
    while (pos < this.chars.length && compareId(this.chars[pos]!.h, this.chars[pos]!.o, h, o) > 0) pos++;
    const run: Char[] = [];
    for (let i = 0; i < text.length; i++) {
      run.push({ h, o: o + i, ch: deleted ? '' : text[i]!, del: deleted, p: i === 0 ? p : [h, o + i - 1] });
      this.ids.add(key(h, o + i));
    }
    this.chars.splice(pos, 0, ...run);
  }

  delete(h: string, o: number, count: number): boolean {
    let changed = false;
    const end = o + count;
    for (const c of this.chars) {
      if (c.h === h && c.o >= o && c.o < end && !c.del) {
        c.del = true;
        c.ch = '';
        changed = true;
      }
    }
    return changed;
  }

  state(): TextState {
    const spans: TextSpan[] = [];
    let cur: { h: string; o: number; t: string; n: number; del: boolean; p?: CharId | null } | null = null;
    const flush = () => {
      if (!cur) return;
      const span: TextSpan = cur.del ? { h: cur.h, o: cur.o, n: cur.n } : { h: cur.h, o: cur.o, t: cur.t };
      spans.push(cur.p === undefined ? span : { ...span, p: cur.p });
    };
    for (const c of this.chars) {
      const implied = c.p !== null && c.p[0] === c.h && c.p[1] === c.o - 1;
      if (cur && implied && c.h === cur.h && c.o === cur.o + cur.n && c.del === cur.del) {
        cur.t += c.ch;
        cur.n++;
        continue;
      }
      flush();
      cur = { h: c.h, o: c.o, t: c.ch, n: 1, del: c.del, ...(implied ? {} : { p: c.p }) };
    }
    flush();
    return { $text: 1, spans };
  }
}

/** Apply one operation's delta. Idempotent: characters already present are not inserted again. */
export function applyTextDelta(state: TextState, hlc: string, delta: TextDelta): TextState {
  const doc = new Doc(state);
  for (const [h, o, n] of delta.del ?? []) doc.delete(h, o, n);
  let offset = 0;
  for (const { a, s } of delta.ins ?? []) {
    if (!doc.has(hlc, offset)) doc.integrate(hlc, offset, s, a);
    offset += s.length;
  }
  return doc.state();
}

/**
 * Join two states (the state-based form of `applyTextDelta`): every character
 * either side has, deleted if either side deleted it. Commutative, associative
 * and idempotent, and equal to applying both sides' operations.
 */
export function joinText(a: TextState, b: TextState): TextState {
  const doc = new Doc(a);
  // b's document order puts every parent before its children.
  for (const c of new Doc(b).chars) {
    if (doc.has(c.h, c.o)) {
      if (c.del) doc.delete(c.h, c.o, 1);
    } else doc.integrate(c.h, c.o, c.del ? ' ' : c.ch, c.p, c.del);
  }
  return doc.state();
}

/**
 * The delta that turns the visible text of `state` into `next`: the changed
 * region between the common prefix and suffix becomes one delete (by character
 * id) and one insert after the last unchanged character before it. Null when
 * nothing changed. The region is widened so it never splits a surrogate pair.
 */
export function textDelta(state: TextState, next: string): TextDelta | null {
  const visible = new Doc(state).chars.filter((c) => !c.del);
  const prev = visible.map((c) => c.ch).join('');
  if (prev === next) return null;
  let start = 0;
  const max = Math.min(prev.length, next.length);
  while (start < max && prev.charCodeAt(start) === next.charCodeAt(start)) start++;
  let end = 0; // common suffix length
  while (end < max - start && prev.charCodeAt(prev.length - 1 - end) === next.charCodeAt(next.length - 1 - end)) end++;
  if (start > 0 && isHighSurrogate(prev.charCodeAt(start - 1))) start--;
  if (end > 0 && isLowSurrogate(prev.charCodeAt(prev.length - end))) end--;

  const del: [string, number, number][] = [];
  for (const c of visible.slice(start, prev.length - end)) {
    const last = del.at(-1);
    if (last && last[0] === c.h && last[1] + last[2] === c.o) last[2]++;
    else del.push([c.h, c.o, 1]);
  }
  const inserted = next.slice(start, next.length - end);
  const before = start > 0 ? visible[start - 1]! : null;
  const delta: { ins?: TextDelta['ins']; del?: TextDelta['del'] } = {};
  if (inserted !== '') delta.ins = [{ a: before ? [before.h, before.o] : null, s: inserted }];
  if (del.length > 0) delta.del = del;
  return delta;
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

const isCharId = (v: unknown): v is CharId =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === 'string' &&
  isValidHlc(v[0]) &&
  Number.isSafeInteger(v[1]) &&
  (v[1] as number) >= 0;

/** Why a value is not a valid delta (with at most `maxInserted` inserted code units), or null. */
export function checkTextDelta(value: JsonValue, maxInserted: number): string | null {
  if (typeof value === 'string') return 'must be a text edit ({ins, del}), not a whole string';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'must be a text edit ({ins, del})';
  for (const k of Object.keys(value)) if (k !== 'ins' && k !== 'del') return `has an unknown key ${JSON.stringify(k)}`;
  const { ins, del } = value as { ins?: JsonValue; del?: JsonValue };
  let inserted = 0;
  let count = 0;
  if (ins !== undefined) {
    if (!Array.isArray(ins) || ins.length > MAX_TEXT_INSERTS) {
      return `ins must be an array of at most ${MAX_TEXT_INSERTS} inserts`;
    }
    for (const item of ins) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return 'each insert must be {a, s}';
      if (Object.keys(item).some((k) => k !== 'a' && k !== 's')) return 'each insert must be {a, s}';
      if (item.a !== null && !isCharId(item.a)) return 'insert position must be null or [hlc, offset]';
      if (typeof item.s !== 'string' || item.s === '') return 'insert text must be a non-empty string';
      inserted += item.s.length;
      count++;
    }
  }
  if (del !== undefined) {
    if (!Array.isArray(del) || del.length > MAX_TEXT_DELETE_RANGES) {
      return `del must be an array of at most ${MAX_TEXT_DELETE_RANGES} ranges`;
    }
    for (const r of del) {
      if (!Array.isArray(r) || r.length !== 3 || !isCharId([r[0], r[1]]))
        return 'each delete must be [hlc, offset, count]';
      if (!Number.isSafeInteger(r[2]) || (r[2] as number) < 1) return 'each delete must be [hlc, offset, count]';
      count++;
    }
  }
  if (count === 0) return 'must insert or delete something';
  if (inserted > maxInserted) return `must insert at most ${maxInserted} characters`;
  return null;
}
