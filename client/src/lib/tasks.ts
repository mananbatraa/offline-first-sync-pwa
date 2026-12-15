import {
  docValues,
  textDelta,
  toTask,
  toTextState,
  type JsonValue,
  type Priority,
  type Task,
  type TextState,
} from '@ofs/core';
import { newReplicaId, type LocalStore } from './local-store.ts';

export const TASKS = 'tasks';

/** A task plus the collaborative text state of its notes (character ids), for editing. */
export interface TaskView extends Task {
  readonly notesState: TextState;
}

export type TaskPatch = Partial<Pick<Task, 'title' | 'notes' | 'done' | 'priority' | 'deleted'>> & {
  /**
   * The notes as they were when editing began. The edit is computed against
   * them, so changes another device made in the meantime are kept rather than
   * undone by the draft (their characters are not in the base, so the edit
   * neither deletes nor moves them).
   */
  readonly notesBase?: TextState;
};

export async function listTasks(store: LocalStore): Promise<TaskView[]> {
  const docs = await store.docs(TASKS);
  return docs
    .map((d) => {
      const notes = d.fields.notes;
      return { ...toTask(d.id, docValues(d)), notesState: toTextState(notes?.value, notes?.hlc ?? '') };
    })
    .sort(compareTasks);
}

/** Open tasks first, then by priority, then oldest first (stable across devices). */
export function compareTasks(a: Task, b: Task): number {
  const rank: Record<Priority, number> = { high: 0, normal: 1, low: 2 };
  return (
    Number(a.done) - Number(b.done) ||
    rank[a.priority] - rank[b.priority] ||
    a.createdAt - b.createdAt ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

export async function createTask(
  store: LocalStore,
  title: string,
  priority: Priority = 'normal',
  now = Date.now(),
): Promise<string> {
  const trimmed = title.trim();
  if (!trimmed) throw new Error('a task needs a title');
  const id = `t${now.toString(36)}${newReplicaId().slice(0, 6)}`;
  await store.write(TASKS, id, { title: trimmed, done: false, priority, deleted: false, createdAt: now });
  return id;
}

/** Writes only the fields given: concurrent edits to other fields are kept. */
export async function updateTask(store: LocalStore, id: string, patch: TaskPatch): Promise<void> {
  const { notesBase, ...rest } = patch;
  const fields: Record<string, JsonValue> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (notesBase && typeof fields.notes === 'string') {
    const delta = textDelta(notesBase, fields.notes);
    if (delta) fields.notes = delta as JsonValue;
    else delete fields.notes;
  }
  if (Object.keys(fields).length === 0) return;
  if (typeof fields.title === 'string') {
    fields.title = fields.title.trim();
    if (!fields.title) throw new Error('a task needs a title');
  }
  await store.write(TASKS, id, fields);
}
