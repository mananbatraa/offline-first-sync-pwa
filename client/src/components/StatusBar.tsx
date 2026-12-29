import { useRef, useState, type FormEvent } from 'react';
import type { SyncStatus } from '../lib/controller.ts';
import { DEVICE_NAME_MAX } from '../lib/devices.ts';

const LABELS: Record<SyncStatus['state'], string> = {
  offline: 'Offline',
  idle: 'Synced',
  syncing: 'Syncing…',
  error: 'Retrying',
  locked: 'Locked',
};

export function StatusBar({
  status,
  replica,
  deviceName,
  onRename,
  readOnly = false,
  space,
  onToggleOffline,
  onSyncNow,
}: {
  status: SyncStatus;
  replica: string;
  /** This device's friendly name, if it has one. */
  deviceName: string | null;
  onRename: (name: string) => Promise<void>;
  /** View-only access: a device name is an edit too. */
  readOnly?: boolean;
  space: string;
  onToggleOffline: (offline: boolean) => void;
  onSyncNow: () => void;
}) {
  const label = status.state === 'idle' && status.pending > 0 ? 'Pending' : LABELS[status.state];
  const title = status.lastError
    ? `Last error: ${status.lastError}`
    : status.lastSyncAt
      ? `Last synced ${new Date(status.lastSyncAt).toLocaleTimeString()}`
      : 'Not synced yet';
  return (
    <header className="statusbar">
      <div className="brand">
        <h1>Offline Tasks</h1>
        <span className="meta">
          space <code data-testid="space">{space}</code> · device{' '}
          <DeviceName replica={replica} name={deviceName} onRename={onRename} readOnly={readOnly} />
        </span>
      </div>
      <div className="sync">
        <span className={`pill pill-${status.state}`} data-testid="sync-status" data-state={status.state} title={title}>
          <span className={`dot ${status.live ? 'dot-live' : ''}`} aria-hidden />
          {label}
        </span>
        <span className="pending" data-testid="pending-count" data-count={status.pending}>
          {status.pending === 0
            ? 'all changes saved'
            : `${status.pending} unsynced change${status.pending === 1 ? '' : 's'}`}
        </span>
        <button type="button" onClick={onSyncNow} disabled={status.state === 'offline'} data-testid="sync-now">
          Sync now
        </button>
        <label className="switch" title="Stop talking to the server, as if the device lost its connection">
          <input
            type="checkbox"
            checked={status.forcedOffline}
            onChange={(e) => onToggleOffline(e.target.checked)}
            data-testid="offline-toggle"
          />
          Work offline
        </label>
      </div>
      {!status.networkOnline && (
        <p className="banner" role="status">
          No network connection. Changes are saved on this device and will sync when you are back online.
        </p>
      )}
    </header>
  );
}

/** This device's name (or replica id), editable in place. */
function DeviceName({
  replica,
  name,
  onRename,
  readOnly,
}: {
  replica: string;
  name: string | null;
  onRename: (name: string) => Promise<void>;
  readOnly: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  // Enter submits and unmounts the input, which can also fire blur: save once.
  const closed = useRef(false);

  if (editing) {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      if (closed.current) return;
      closed.current = true;
      setEditing(false);
      if (draft.trim() && draft.trim() !== name) void onRename(draft);
    };
    return (
      <form className="device-form" onSubmit={submit}>
        <input
          aria-label="Device name"
          value={draft}
          maxLength={DEVICE_NAME_MAX}
          placeholder="e.g. Work laptop"
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={submit}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              closed.current = true;
              setEditing(false);
            }
          }}
          data-testid="device-name-input"
        />
      </form>
    );
  }
  return (
    <>
      {name !== null && <strong data-testid="device-name">{name}</strong>}{' '}
      <code data-testid="replica" title="Replica id: this browser profile's identity in the operation log">
        {replica}
      </code>{' '}
      {!readOnly && (
        <button
          type="button"
          className="link"
          onClick={() => {
            setDraft(name ?? '');
            closed.current = false;
            setEditing(true);
          }}
          data-testid="device-rename"
        >
          {name === null ? 'name this device' : 'rename'}
        </button>
      )}
    </>
  );
}
