import { docValues, toTask, type Priority, type Task } from '@ofs/core';
import { newReplicaId, type LocalStore } from './local-store.ts';

export const TASKS = 'tasks';

export type TaskPatch = Partial<Pick<Task, 'title' | 'notes' | 'done' | 'priority' | 'deleted'>>;

export async function listTasks(store: LocalStore): Promise<Task[]> {
  const docs = await store.docs(TASKS);
  return docs.map((d) => toTask(d.id, docValues(d))).sort(compareTasks);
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
  await store.write(TASKS, id, { title: trimmed, notes: '', done: false, priority, deleted: false, createdAt: now });
  return id;
}

/** Writes only the fields given: concurrent edits to other fields are kept. */
export async function updateTask(store: LocalStore, id: string, patch: TaskPatch): Promise<void> {
  const fields = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if (Object.keys(fields).length === 0) return;
  if (typeof fields.title === 'string') {
    fields.title = fields.title.trim();
    if (!fields.title) throw new Error('a task needs a title');
  }
  await store.write(TASKS, id, fields);
}
