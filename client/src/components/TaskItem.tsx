import { useEffect, useRef, useState } from 'react';
import { NOTES_MAX, PRIORITIES, TITLE_MAX, type Priority, type TextState } from '@ofs/core';
import type { DeviceNames } from '../lib/devices.ts';
import type { TaskPatch, TaskView } from '../lib/tasks.ts';
import { NotesAuthors } from './NotesAuthors.tsx';

/**
 * One task. Text fields keep a local draft while focused, so a remote update
 * arriving mid-edit does not yank the text from under the cursor; the draft is
 * written (only if it changed) on blur or Enter. Notes are collaborative text:
 * the draft is turned into an edit of the notes as they were on focus, so
 * another device's changes that arrive while typing are merged, not undone.
 */
export function TaskItem({
  task,
  onUpdate,
  replica = '',
  names = new Map(),
  readOnly = false,
}: {
  task: TaskView;
  onUpdate: (patch: TaskPatch) => Promise<void>;
  /** This device's replica id and the device names, to say who typed which part of the notes. */
  replica?: string;
  names?: DeviceNames;
  /** View-only access to the space. */
  readOnly?: boolean;
}) {
  const fixed = readOnly || task.deleted;
  const [title, setTitle] = useState(task.title);
  const [editingTitle, setEditingTitle] = useState(false);
  const [notes, setNotes] = useState(task.notes);
  const [editingNotes, setEditingNotes] = useState(false);
  const notesBase = useRef<{ text: string; state: TextState } | null>(null);
  const [showNotes, setShowNotes] = useState(task.notes !== '');
  const [showAuthors, setShowAuthors] = useState(false);
  // Optimistic values: shown immediately, replaced by the stored value once the
  // write (or a remote change) lands.
  const [done, setDone] = useState(task.done);
  const [priority, setPriority] = useState(task.priority);
  useEffect(() => setDone(task.done), [task.done]);
  useEffect(() => setPriority(task.priority), [task.priority]);

  useEffect(() => {
    if (!editingTitle) setTitle(task.title);
  }, [task.title, editingTitle]);
  useEffect(() => {
    if (!editingNotes) setNotes(task.notes);
  }, [task.notes, editingNotes]);

  async function commitTitle() {
    setEditingTitle(false);
    const next = title.trim();
    if (!next) setTitle(task.title);
    else if (next !== task.title) await onUpdate({ title: next });
  }

  async function commitNotes() {
    setEditingNotes(false);
    const base = notesBase.current ?? { text: task.notes, state: task.notesState };
    notesBase.current = null;
    if (notes !== base.text) await onUpdate({ notes, notesBase: base.state });
  }

  return (
    <li
      className={`task ${task.done ? 'done' : ''} prio-${task.priority}`}
      data-testid="task"
      data-task-id={task.id}
      data-title={task.title}
    >
      <div className="row">
        <input
          type="checkbox"
          checked={done}
          aria-label={`Done: ${task.title}`}
          onChange={(e) => {
            setDone(e.target.checked);
            void onUpdate({ done: e.target.checked });
          }}
          disabled={fixed}
          data-testid="task-done"
        />
        <input
          className="title"
          aria-label="Title"
          value={title}
          maxLength={TITLE_MAX}
          disabled={fixed}
          onFocus={() => setEditingTitle(true)}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => void commitTitle()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              setTitle(task.title);
              setEditingTitle(false);
            }
          }}
          data-testid="task-title"
        />
        <select
          aria-label="Priority"
          value={priority}
          disabled={fixed}
          onChange={(e) => {
            const next = e.target.value as Priority;
            setPriority(next);
            void onUpdate({ priority: next });
          }}
          data-testid="task-priority"
        >
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <button type="button" className="ghost" onClick={() => setShowNotes((s) => !s)} data-testid="task-notes-toggle">
          Notes
        </button>
        {readOnly ? null : task.deleted ? (
          <button type="button" onClick={() => void onUpdate({ deleted: false })} data-testid="task-restore">
            Restore
          </button>
        ) : (
          <button
            type="button"
            className="danger"
            onClick={() => void onUpdate({ deleted: true })}
            data-testid="task-delete"
          >
            Delete
          </button>
        )}
      </div>
      {showNotes && task.notes !== '' && !editingNotes && (
        <button
          type="button"
          className="ghost authors-toggle"
          aria-pressed={showAuthors}
          onClick={() => setShowAuthors((s) => !s)}
          data-testid="task-authors-toggle"
        >
          {showAuthors ? (readOnly ? 'Show notes' : 'Edit notes') : 'Who wrote what'}
        </button>
      )}
      {showNotes && showAuthors && task.notes !== '' && (
        <NotesAuthors state={task.notesState} replica={replica} names={names} />
      )}
      {showNotes && !(showAuthors && task.notes !== '') && (
        <textarea
          aria-label="Notes"
          value={notes}
          maxLength={NOTES_MAX}
          rows={3}
          disabled={fixed}
          onFocus={() => {
            notesBase.current = { text: task.notes, state: task.notesState };
            setEditingNotes(true);
          }}
          onChange={(e) => setNotes(e.target.value)}
          onBlur={() => void commitNotes()}
          data-testid="task-notes"
        />
      )}
    </li>
  );
}
