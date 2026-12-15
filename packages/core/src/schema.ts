import type { JsonValue } from './ops.ts';
import { checkTextDelta, textValue } from './text.ts';

/**
 * Field-level schema for the documents the app syncs. The server validates every
 * incoming operation against it, so a buggy or malicious client cannot write
 * fields the app does not know about or values of the wrong type.
 */

export const PRIORITIES = ['low', 'normal', 'high'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface Task {
  id: string;
  title: string;
  notes: string;
  done: boolean;
  priority: Priority;
  deleted: boolean;
  /** Creation time in ms; used only for ordering the list. */
  createdAt: number;
}

export const TITLE_MAX = 200;
export const NOTES_MAX = 4000;
export const DEVICE_NAME_MAX = 40;

/**
 * Device names: one document per replica (document id = replica id) with a
 * `name` field, so the conflicts panel can say "kept from Work laptop" instead
 * of a replica id. Only the device itself may write its document.
 */
export const DEVICES = 'devices';

type FieldValidator = (value: JsonValue) => string | null;

const isString =
  (max: number): FieldValidator =>
  (v) =>
    typeof v !== 'string' ? 'must be a string' : v.length > max ? `must be at most ${max} characters` : null;
const isDeviceName: FieldValidator = (v) => {
  if (typeof v !== 'string') return 'must be a string';
  if (v.trim() !== v || v === '') return 'must be non-empty with no leading or trailing spaces';
  if ([...v].length > DEVICE_NAME_MAX) return `must be at most ${DEVICE_NAME_MAX} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return 'must not contain control characters';
  return null;
};
/** A collaborative text field: operations carry edits (see `./text.ts`), never whole strings. */
const isTextEdit =
  (max: number): FieldValidator =>
  (v) =>
    checkTextDelta(v, max);
const isBool: FieldValidator = (v) => (typeof v === 'boolean' ? null : 'must be a boolean');

export const COLLECTIONS: Readonly<Record<string, Readonly<Record<string, FieldValidator>>>> = {
  tasks: {
    title: isString(TITLE_MAX),
    notes: isTextEdit(NOTES_MAX),
    done: isBool,
    priority: (v) => (PRIORITIES.includes(v as Priority) ? null : `must be one of ${PRIORITIES.join(', ')}`),
    deleted: isBool,
    createdAt: (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? null : 'must be a timestamp in ms'),
  },
  [DEVICES]: {
    name: isDeviceName,
  },
};

/**
 * Fields merged as collaborative text (`./text.ts`) instead of last-writer-wins:
 * concurrent edits to different parts of a task's notes both survive.
 */
export const TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = { tasks: ['notes'] };

export function isTextField(collection: string, field: string): boolean {
  return Object.hasOwn(TEXT_FIELDS, collection) && TEXT_FIELDS[collection]!.includes(field);
}

/** Documents only one replica may write: a device names only itself. Null when allowed. */
export function validateAuthor(collection: string, docId: string, replica: string): string | null {
  if (collection === DEVICES && docId !== replica) return 'a device may only name itself';
  return null;
}

/** The device's name from its merged field values, or null when unset or invalid. */
export function deviceName(values: Readonly<Record<string, JsonValue>>): string | null {
  const name = values.name;
  return name !== undefined && isDeviceName(name) === null ? (name as string) : null;
}

/** Returns a list of human-readable problems; empty when the fields are valid. */
export function validateFields(collection: string, fields: Readonly<Record<string, JsonValue>>): string[] {
  const schema = Object.hasOwn(COLLECTIONS, collection) ? COLLECTIONS[collection] : undefined;
  if (!schema) return [`unknown collection ${JSON.stringify(collection)}`];
  const errors: string[] = [];
  const names = Object.keys(fields);
  if (names.length === 0) errors.push('an operation must set at least one field');
  for (const name of names) {
    const check = Object.hasOwn(schema, name) ? schema[name] : undefined;
    if (!check) {
      errors.push(`unknown field ${JSON.stringify(name)}`);
      continue;
    }
    const problem = check(fields[name]!);
    if (problem) errors.push(`${name} ${problem}`);
  }
  return errors;
}

const TASK_DEFAULTS: Omit<Task, 'id'> = {
  title: '',
  notes: '',
  done: false,
  priority: 'normal',
  deleted: false,
  createdAt: 0,
};

/** Build a typed task from merged field values, filling defaults for unset fields. */
export function toTask(id: string, values: Readonly<Record<string, JsonValue>>): Task {
  const task: Task = { id, ...TASK_DEFAULTS };
  for (const key of Object.keys(TASK_DEFAULTS) as (keyof typeof TASK_DEFAULTS)[]) {
    const value = values[key];
    if (value === undefined) continue;
    if (isTextField('tasks', key)) {
      (task as unknown as Record<string, JsonValue>)[key] = textValue(value);
      continue;
    }
    if (COLLECTIONS.tasks![key]!(value) === null) (task as unknown as Record<string, JsonValue>)[key] = value;
  }
  return task;
}
