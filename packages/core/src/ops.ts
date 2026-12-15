import { compareHlc } from './hlc.ts';
import { vvCovers, type VersionVector } from './version-vector.ts';
import { isTextField } from './schema.ts';
import { applyTextDelta, checkTextDelta, joinText, textValue, toTextState, type TextDelta } from './text.ts';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * One local write: set one or more fields of one document. Operations are the
 * only thing that is ever synced; document state is derived by merging them.
 */
export interface Op {
  /** `${replica}:${seq}`, globally unique. */
  readonly id: string;
  /** The device (browser profile / IndexedDB database) that made the write. */
  readonly replica: string;
  /** Per-replica counter: 1, 2, 3, ... with no gaps. */
  readonly seq: number;
  /** Encoded hybrid logical clock timestamp of the write. */
  readonly hlc: string;
  readonly collection: string;
  readonly docId: string;
  readonly fields: Readonly<Record<string, JsonValue>>;
  /** Version vector of the author just before this write (its causal context). */
  readonly deps: VersionVector;
}

/** The current winning write for one field of one document. */
export interface FieldState {
  readonly value: JsonValue;
  readonly hlc: string;
  readonly replica: string;
  readonly seq: number;
}

export interface DocState {
  readonly collection: string;
  readonly id: string;
  readonly fields: Readonly<Record<string, FieldState>>;
}

export interface ConflictSide {
  readonly value: JsonValue;
  readonly hlc: string;
  readonly replica: string;
}

/**
 * Two concurrent writes to the same field: neither author had seen the other's
 * write. Last-writer-wins keeps the one with the larger HLC timestamp; the other
 * is reported so the UI can show (and let the user restore) what was overwritten.
 */
export interface Conflict {
  readonly collection: string;
  readonly docId: string;
  readonly field: string;
  readonly kept: ConflictSide;
  readonly discarded: ConflictSide;
}

export interface ApplyResult {
  readonly doc: DocState;
  /** Fields whose value changed. Empty if the operation lost every field. */
  readonly changed: readonly string[];
  readonly conflicts: readonly Conflict[];
}

export function opId(replica: string, seq: number): string {
  return `${replica}:${seq}`;
}

/** True when `op` was made by a replica that had already seen write `field`. */
export function causallyAfter(op: Pick<Op, 'deps'>, field: Pick<FieldState, 'replica' | 'seq'>): boolean {
  return vvCovers(op.deps, field.replica, field.seq);
}

/**
 * Merge one operation into a document (per-field last-writer-wins register map).
 *
 * The winner of each field is the write with the largest HLC timestamp. HLCs
 * respect causality, so a write made after seeing another always wins over it;
 * between concurrent writes the larger timestamp (node id breaks exact ties)
 * wins. Taking a maximum is commutative, associative and idempotent, so every
 * replica converges to the same state no matter in which order or how many
 * times it receives operations.
 *
 * The causal context (`deps`) is used only to *classify* an overwrite as a real
 * conflict (concurrent writes) rather than an ordinary edit.
 */
export function applyOp(doc: DocState | undefined, op: Op): ApplyResult {
  if (doc && (doc.collection !== op.collection || doc.id !== op.docId)) {
    throw new Error(`operation ${op.id} targets ${op.collection}/${op.docId}, not ${doc.collection}/${doc.id}`);
  }
  const fields: Record<string, FieldState> = { ...doc?.fields };
  const changed: string[] = [];
  const conflicts: Conflict[] = [];

  for (const [field, value] of Object.entries(op.fields)) {
    const current = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (isTextField(op.collection, field)) {
      const next = applyTextOp(current, op, value);
      if (next) {
        setOwn(fields, field, next);
        if (textValue(next.value) !== textValue(current?.value)) changed.push(field);
      }
      continue;
    }
    const incoming: FieldState = { value, hlc: op.hlc, replica: op.replica, seq: op.seq };
    if (!current) {
      setOwn(fields, field, incoming);
      changed.push(field);
      continue;
    }
    const order = compareHlc(op.hlc, current.hlc);
    if (order === 0) continue; // the same write delivered again
    const concurrent = order > 0 ? !causallyAfter(op, current) : !isAncestor(current, op);
    if (order > 0) {
      if (concurrent && !jsonEqual(current.value, value)) {
        conflicts.push(conflict(op, field, incoming, current));
      }
      setOwn(fields, field, incoming);
      if (!jsonEqual(current.value, value)) changed.push(field);
    } else if (concurrent && !jsonEqual(current.value, value)) {
      conflicts.push(conflict(op, field, current, incoming));
    }
  }

  return { doc: { collection: op.collection, id: op.docId, fields }, changed, conflicts };
}

/**
 * A text field merges edits instead of picking a winner, so it never conflicts.
 * Its metadata names the newest operation that touched it (the largest HLC).
 * Null when the value is not a valid edit (the server refuses those).
 */
function applyTextOp(current: FieldState | undefined, op: Op, value: JsonValue): FieldState | null {
  if (checkTextDelta(value, Infinity) !== null) return null;
  const state = toTextState(current?.value, current?.hlc ?? op.hlc);
  const next = applyTextDelta(state, op.hlc, value as TextDelta) as unknown as JsonValue;
  if (current && compareHlc(current.hlc, op.hlc) >= 0) return { ...current, value: next };
  return { value: next, hlc: op.hlc, replica: op.replica, seq: op.seq };
}

/** State-based join of two text fields (see `joinText`). */
function joinTextFields(ours: FieldState, theirs: FieldState): FieldState {
  const value = joinText(
    toTextState(ours.value, ours.hlc),
    toTextState(theirs.value, theirs.hlc),
  ) as unknown as JsonValue;
  const newest = compareHlc(theirs.hlc, ours.hlc) > 0 ? theirs : ours;
  return { ...newest, value };
}

/**
 * Whether the stored winner was made after seeing `op`. Fields do not keep the
 * winner's causal context (that would cost a version vector per field), so this
 * relies on causal delivery, which the server's operation log guarantees: a
 * replica only receives a write after everything its author had seen. Under
 * causal delivery a late, smaller-timestamped op can only be concurrent with the
 * winner, except for an old op of the winner's own replica being re-delivered.
 */
function isAncestor(current: FieldState, op: Op): boolean {
  return current.replica === op.replica && current.seq > op.seq;
}

/** Assignment that cannot hit the `__proto__` setter. */
function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function conflict(op: Op, field: string, kept: FieldState, discarded: FieldState): Conflict {
  return sideConflict({ collection: op.collection, docId: op.docId }, field, kept, discarded);
}

export function jsonEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]!));
  }
  const ao = a as Record<string, JsonValue>;
  const bo = b as Record<string, JsonValue>;
  const keys = Object.keys(ao);
  if (keys.length !== Object.keys(bo).length) return false;
  return keys.every((k) => Object.hasOwn(bo, k) && jsonEqual(ao[k]!, bo[k]!));
}

/**
 * Merge a whole document state (from a server snapshot) into a local one: the
 * state-based form of `applyOp`. For each field the write with the larger HLC
 * wins, so merging is commutative, associative and idempotent, and gives the
 * same result as applying the operations the snapshot was folded from.
 *
 * A snapshot carries no per-operation causal context, only the version vector
 * of everything folded into it (`incomingVv`). An overwrite is a real conflict
 * when the losing write was not known to the other side: a local field the
 * snapshot does not cover (a pending or newer local write that loses), or a
 * snapshot field the local replica has not seen (`localVv`).
 */
export function mergeDocState(
  local: DocState | undefined,
  incoming: DocState,
  localVv: VersionVector,
  incomingVv: VersionVector,
): ApplyResult {
  if (local && (local.collection !== incoming.collection || local.id !== incoming.id)) {
    throw new Error(`cannot merge ${incoming.collection}/${incoming.id} into ${local.collection}/${local.id}`);
  }
  const fields: Record<string, FieldState> = { ...local?.fields };
  const changed: string[] = [];
  const conflicts: Conflict[] = [];
  const meta = { collection: incoming.collection, docId: incoming.id };

  for (const [field, theirs] of Object.entries(incoming.fields)) {
    const ours = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (!ours) {
      setOwn(fields, field, theirs);
      changed.push(field);
      continue;
    }
    if (isTextField(incoming.collection, field)) {
      const joined = joinTextFields(ours, theirs);
      setOwn(fields, field, joined);
      if (textValue(joined.value) !== textValue(ours.value)) changed.push(field);
      continue;
    }
    const order = compareHlc(theirs.hlc, ours.hlc);
    if (order === 0) continue;
    const differ = !jsonEqual(ours.value, theirs.value);
    if (order > 0) {
      if (differ && !vvCovers(incomingVv, ours.replica, ours.seq)) {
        conflicts.push(sideConflict(meta, field, theirs, ours));
      }
      setOwn(fields, field, theirs);
      if (differ) changed.push(field);
    } else if (differ && !vvCovers(localVv, theirs.replica, theirs.seq)) {
      conflicts.push(sideConflict(meta, field, ours, theirs));
    }
  }
  return { doc: { collection: incoming.collection, id: incoming.id, fields }, changed, conflicts };
}

function sideConflict(
  doc: { collection: string; docId: string },
  field: string,
  kept: FieldState,
  discarded: FieldState,
): Conflict {
  return {
    ...doc,
    field,
    kept: { value: kept.value, hlc: kept.hlc, replica: kept.replica },
    discarded: { value: discarded.value, hlc: discarded.hlc, replica: discarded.replica },
  };
}

/** Plain values of a document, without the per-field metadata (text fields as their visible text). */
export function docValues(doc: DocState): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [k, f] of Object.entries(doc.fields)) {
    setOwn(out, k, isTextField(doc.collection, k) ? textValue(f.value) : f.value);
  }
  return out;
}
