import { useCallback, useEffect, useRef, useState } from 'react';
import type { DevicesResponse } from '@ofs/core';
import { describeDevice, type DeviceNames } from '../lib/devices.ts';
import { backlogLabel, lastSeenLabel, type DevicesFetcher } from '../lib/presence.ts';

/** While the panel is open, refresh this often (others' devices come and go without telling us). */
const REFRESH_MS = 15_000;

export function DevicesPanel({
  fetchDevices,
  replica,
  names,
  refreshKey,
  canReach,
}: {
  fetchDevices: DevicesFetcher;
  replica: string;
  names: DeviceNames;
  /** Changes whenever this device synced, so an open panel refreshes after each sync. */
  refreshKey: unknown;
  /** False while offline: keep showing the last list instead of failing. */
  canReach: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<DevicesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    inFlight.current?.abort();
    const ctrl = new AbortController();
    inFlight.current = ctrl;
    try {
      const next = await fetchDevices(ctrl.signal);
      if (ctrl.signal.aborted) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [fetchDevices]);

  useEffect(() => {
    if (!open || !canReach) return;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => {
      clearInterval(timer);
      inFlight.current?.abort();
    };
  }, [open, canReach, load, refreshKey]);

  const devices = data?.devices ?? [];
  return (
    <details
      className="devices"
      data-testid="devices"
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        Devices{data ? ` (${devices.length})` : ''}
        <span className="hint"> · what each device has synced, from the server&apos;s point of view</span>
      </summary>
      {!canReach && (
        <p className="hint" data-testid="devices-offline">
          Offline: showing the last list fetched.
        </p>
      )}
      {error && canReach && (
        <p className="error" role="alert" data-testid="devices-error">
          {error}
        </p>
      )}
      {data && devices.length === 0 && <p className="hint">No device has synced in this space yet.</p>}
      {devices.length > 0 && (
        <ul>
          {devices.map((d) => (
            <li
              key={d.replica}
              data-testid="device-row"
              data-replica={d.replica}
              data-online={d.online}
              data-pending={d.pending}
            >
              <span className={`dot ${d.online ? 'dot-live' : ''}`} aria-hidden />
              <strong>{d.replica === replica ? 'This device' : describeDevice(d.replica, replica, names)}</strong>
              <span className="device-detail">
                {d.online ? 'online' : `last synced ${lastSeenLabel(d.lastSeenAt, data!.serverTime)}`} ·{' '}
                <span data-testid="device-backlog">{backlogLabel(d)}</span> · {d.pushed} change
                {d.pushed === 1 ? '' : 's'} sent
              </span>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
