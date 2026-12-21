// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTextDelta, EMPTY_TEXT, encodeHlc, textDelta, textValue, type TextState } from '@ofs/core';
import { NotesAuthors } from '../src/components/NotesAuthors.tsx';
import { TaskItem } from '../src/components/TaskItem.tsx';
import type { TaskView } from '../src/lib/tasks.ts';

const at = (wall: number, node: string) => encodeHlc({ wall, counter: 0, node });

function edit(state: TextState, next: string, hlc: string): TextState {
  return applyTextDelta(state, hlc, textDelta(state, next)!);
}

// Typed on this device, then a phone and a third, unnamed device added to it.
let notes = edit(EMPTY_TEXT, 'buy milk', at(1, 'me'));
notes = edit(notes, 'buy oat milk', at(2, 'phone-1'));
notes = edit(notes, 'buy oat milk today', at(3, 'tablet-9'));
const names = new Map([['phone-1', 'Phone']]);

function task(state: TextState): TaskView {
  return {
    id: 't1',
    title: 'Groceries',
    done: false,
    priority: 'normal',
    deleted: false,
    notes: textValue(state as never),
    createdAt: 0,
    notesState: state,
  };
}

describe('NotesAuthors', () => {
  afterEach(cleanup);

  it('tints each stretch by its device and lists every device with its share', () => {
    render(<NotesAuthors state={notes} replica="me" names={names} />);
    const spans = [...screen.getByTestId('notes-authors').querySelectorAll('.author')];
    expect(spans.map((s) => [s.textContent, s.getAttribute('title'), s.className])).toEqual([
      ['buy ', 'Typed on this device', 'author author-0'],
      ['oat ', 'Typed on Phone', 'author author-1'],
      ['milk', 'Typed on this device', 'author author-0'],
      [' today', 'Typed on device tablet', 'author author-2'],
    ]);
    expect(screen.getAllByTestId('author-legend-item').map((li) => li.textContent)).toEqual([
      'this device · 8 characters',
      'Phone · 4 characters',
      'device tablet · 6 characters',
    ]);
  });

  it('counts an emoji as one character and says when there is nothing to show', () => {
    render(<NotesAuthors state={edit(EMPTY_TEXT, '😀', at(1, 'me'))} replica="me" names={names} />);
    expect(screen.getByTestId('author-legend-item').textContent).toBe('this device · 1 character');
    cleanup();
    render(<NotesAuthors state={EMPTY_TEXT} replica="me" names={names} />);
    expect(screen.getByText('No notes yet.')).toBeTruthy();
  });
});

describe('TaskItem notes authors', () => {
  afterEach(cleanup);

  it('switches between the notes box and the authors view', async () => {
    const user = userEvent.setup();
    render(<TaskItem task={task(notes)} onUpdate={vi.fn()} replica="me" names={names} />);
    expect(screen.queryByTestId('notes-authors')).toBeNull();
    await user.click(screen.getByTestId('task-authors-toggle'));
    expect(screen.getByTestId('notes-authors').textContent).toContain('buy oat milk today');
    expect(screen.queryByTestId('task-notes')).toBeNull();
    expect(screen.getByTestId('task-authors-toggle').getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByTestId('task-authors-toggle'));
    expect((screen.getByTestId('task-notes') as HTMLTextAreaElement).value).toBe('buy oat milk today');
  });

  it('offers no authors view for empty notes', () => {
    render(<TaskItem task={task(EMPTY_TEXT)} onUpdate={vi.fn()} />);
    expect(screen.queryByTestId('task-authors-toggle')).toBeNull();
  });
});
