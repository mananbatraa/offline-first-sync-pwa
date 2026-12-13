import { useState, type FormEvent } from 'react';
import { PRIORITIES, TITLE_MAX, type Priority } from '@ofs/core';

export function NewTask({ onCreate }: { onCreate: (title: string, priority: Priority) => Promise<void> }) {
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<Priority>('normal');

  async function submit(e: FormEvent) {
    e.preventDefault();
    const value = title;
    if (!value.trim()) return;
    // Clear right away so quick typing of the next task is not wiped when this
    // write finishes.
    setTitle('');
    try {
      await onCreate(value, priority);
    } catch (err) {
      setTitle((current) => current || value);
      throw err;
    }
  }

  return (
    <form className="new-task" onSubmit={submit}>
      <input
        aria-label="New task"
        placeholder="Add a task…"
        value={title}
        maxLength={TITLE_MAX}
        onChange={(e) => setTitle(e.target.value)}
        data-testid="new-task-input"
      />
      <select
        aria-label="Priority"
        value={priority}
        onChange={(e) => setPriority(e.target.value as Priority)}
        data-testid="new-task-priority"
      >
        {PRIORITIES.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <button type="submit" disabled={!title.trim()} data-testid="new-task-submit">
        Add
      </button>
    </form>
  );
}
