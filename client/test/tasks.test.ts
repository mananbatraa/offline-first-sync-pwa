import { describe, expect, it } from 'vitest';
import type { Task } from '@ofs/core';
import { compareTasks, createTask, listTasks, updateTask } from '../src/lib/tasks.ts';
import { spaceFromUrl } from '../src/lib/names.ts';
import { openDevice } from './helpers.ts';

describe('tasks', () => {
  it('creates, lists and updates tasks through the local store', async () => {
    const s = await openDevice('dev');
    const id = await createTask(s, '  buy milk  ', 'high', 1000);
    await createTask(s, 'call mom', 'normal', 2000);
    await updateTask(s, id, { done: true, notes: undefined });
    const tasks = await listTasks(s);
    expect(tasks.map((t) => [t.title, t.done, t.priority])).toEqual([
      ['call mom', false, 'normal'],
      ['buy milk', true, 'high'],
    ]);
    const ops = await s.pending();
    expect(ops.at(-1)!.fields).toEqual({ done: true }); // only the changed field is written
  });

  it('refuses empty titles', async () => {
    const s = await openDevice('dev');
    await expect(createTask(s, '   ')).rejects.toThrow(/needs a title/);
    const id = await createTask(s, 'x');
    await expect(updateTask(s, id, { title: ' ' })).rejects.toThrow(/needs a title/);
    await updateTask(s, id, {});
    expect(await s.pendingCount()).toBe(1);
  });

  it('orders open before done, then by priority, then by age', () => {
    const t = (id: string, p: Partial<Task>): Task => ({
      id,
      title: id,
      notes: '',
      done: false,
      priority: 'normal',
      deleted: false,
      createdAt: 0,
      ...p,
    });
    const sorted = [
      t('done-high', { done: true, priority: 'high' }),
      t('low', { priority: 'low' }),
      t('normal-new', { createdAt: 2 }),
      t('normal-old', { createdAt: 1 }),
      t('high', { priority: 'high' }),
    ].sort(compareTasks);
    expect(sorted.map((x) => x.id)).toEqual(['high', 'normal-old', 'normal-new', 'low', 'done-high']);
  });

  it('reads the space from the URL', () => {
    expect(spaceFromUrl('http://x/?space=Team-1')).toBe('team-1');
    expect(spaceFromUrl('http://x/?space=bad%20space')).toBe('default');
    expect(spaceFromUrl('http://x/')).toBe('default');
  });
});
