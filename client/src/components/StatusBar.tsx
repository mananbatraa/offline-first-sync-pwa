import type { SyncStatus } from '../lib/controller.ts';

const LABELS: Record<SyncStatus['state'], string> = {
  offline: 'Offline',
  idle: 'Synced',
  syncing: 'Syncing…',
  error: 'Retrying',
};

export function StatusBar({
  status,
  replica,
  space,
  onToggleOffline,
  onSyncNow,
}: {
  status: SyncStatus;
  replica: string;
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
          space <code data-testid="space">{space}</code> · device <code data-testid="replica">{replica}</code>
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
