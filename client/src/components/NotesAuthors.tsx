import { textAuthors, type TextState } from '@ofs/core';
import { describeDevice, type DeviceNames } from '../lib/devices.ts';

/** Distinct tints, assigned in order of first appearance; they repeat after this many devices. */
export const AUTHOR_COLORS = 6;

/**
 * Notes with each stretch of text tinted by the device that typed it (character
 * ids carry the author's replica id), plus a legend with each device's share.
 * Read-only: it replaces the notes box while "Authors" is on.
 */
export function NotesAuthors({ state, replica, names }: { state: TextState; replica: string; names: DeviceNames }) {
  const runs = textAuthors(state);
  const order: string[] = [];
  const chars = new Map<string, number>();
  for (const r of runs) {
    if (!chars.has(r.author)) order.push(r.author);
    chars.set(r.author, (chars.get(r.author) ?? 0) + [...r.text].length);
  }
  const color = (author: string) => order.indexOf(author) % AUTHOR_COLORS;
  const label = (author: string) => (author === '' ? 'an unknown device' : describeDevice(author, replica, names));

  if (runs.length === 0) return <p className="hint notes-authors">No notes yet.</p>;
  return (
    <div className="notes-authors" data-testid="notes-authors">
      <p className="authored-text">
        {runs.map((r, i) => (
          <span
            key={i}
            className={`author author-${color(r.author)}`}
            title={`Typed on ${label(r.author)}`}
            data-author={r.author}
          >
            {r.text}
          </span>
        ))}
      </p>
      <ul className="author-legend" aria-label="Who wrote these notes">
        {order.map((author) => (
          <li key={author} data-testid="author-legend-item">
            <span className={`swatch author-${color(author)}`} aria-hidden="true" />
            {label(author)} · {chars.get(author)} {chars.get(author) === 1 ? 'character' : 'characters'}
          </li>
        ))}
      </ul>
    </div>
  );
}
