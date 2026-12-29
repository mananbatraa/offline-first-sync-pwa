import type { JsonValue, Task } from '@ofs/core';
import { describeDevice, type DeviceNames } from '../lib/devices.ts';
import type { StoredConflict, StoredRejection } from '../lib/local-store.ts';

const show = (v: JsonValue) => (typeof v === 'string' ? `“${v}”` : JSON.stringify(v));

export function ConflictsPanel({
  conflicts,
  rejections,
  tasks,
  replica,
  devices,
  readOnly = false,
  onRestore,
  onDismiss,
  onClear,
}: {
  conflicts: StoredConflict[];
  rejections: StoredRejection[];
  tasks: Task[];
  replica: string;
  devices: DeviceNames;
  /** View-only access: overwritten values are shown, but cannot be restored. */
  readOnly?: boolean;
  onRestore: (c: StoredConflict) => Promise<void>;
  onDismiss: (c: StoredConflict) => Promise<void>;
  onClear: () => Promise<void>;
}) {
  if (conflicts.length === 0 && rejections.length === 0) return null;
  const titleOf = (id: string) => tasks.find((t) => t.id === id)?.title ?? id;
  const who = (r: string) => describeDevice(r, replica, devices);
  return (
    <aside className="conflicts" data-testid="conflicts">
      {conflicts.length > 0 && (
        <>
          <div className="conflicts-head">
            <h2>Resolved conflicts ({conflicts.length})</h2>
            <button type="button" className="ghost" onClick={() => void onClear()} data-testid="conflicts-clear">
              Clear
            </button>
          </div>
          <p className="hint">
            These fields were edited on two devices at the same time. The later edit was kept; you can bring back the
            other one.
          </p>
          <ul>
            {conflicts.map((c) => (
              <li key={c.key} data-testid="conflict" data-field={c.field} data-doc={c.docId}>
                <strong>{titleOf(c.docId)}</strong> · <em>{c.field}</em>: kept {show(c.kept.value)} from{' '}
                {who(c.kept.replica)}, overwrote {show(c.discarded.value)} from {who(c.discarded.replica)}
                <span className="actions">
                  {!readOnly && (
                    <button type="button" onClick={() => void onRestore(c)} data-testid="conflict-restore">
                      Use {show(c.discarded.value)}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void onDismiss(c)}
                    data-testid="conflict-dismiss"
                  >
                    Dismiss
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {rejections.length > 0 && (
        <>
          <h2>Changes the server refused ({rejections.length})</h2>
          <ul>
            {rejections.map((r) => (
              <li key={r.key} data-testid="rejection">
                {titleOf(r.op.docId)}: {Object.keys(r.op.fields).join(', ')} — {r.reason}
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}
