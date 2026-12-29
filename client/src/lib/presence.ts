import { parseDevicesResponse, type DevicePresence, type DevicesResponse } from '@ofs/core';

/**
 * The server's view of every device in the space (GET /api/devices): when it
 * last synced and whether it still has changes to download. This needs the
 * network; the rest of the app does not.
 */
export type DevicesFetcher = (signal?: AbortSignal) => Promise<DevicesResponse>;

export function httpDevices(
  space: string,
  baseUrl = '',
  key: () => Promise<string | undefined> = async () => undefined,
): DevicesFetcher {
  return async (signal) => {
    const bearer = await key();
    const res = await fetch(`${baseUrl}/api/devices?space=${encodeURIComponent(space)}`, {
      signal: signal ?? null,
      cache: 'no-store',
      ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
    });
    if (!res.ok) throw new Error(`device list: ${res.status} ${res.statusText}`);
    const parsed = parseDevicesResponse(await res.json());
    if (!parsed) throw new Error('device list: unexpected response from the server');
    return parsed;
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * "just now", "5 min ago", "3 h ago", "2 days ago". Measured against the
 * server's clock (both times come from it), so a device with a wrong clock
 * still shows the right age.
 */
export function lastSeenLabel(lastSeenAt: number, serverTime: number): string {
  const ago = Math.max(0, serverTime - lastSeenAt);
  if (ago < MINUTE) return 'just now';
  if (ago < HOUR) return `${Math.floor(ago / MINUTE)} min ago`;
  if (ago < 2 * DAY) return `${Math.floor(ago / HOUR)} h ago`;
  return `${Math.floor(ago / DAY)} days ago`;
}

/** What the device's next sync would download. */
export function backlogLabel(d: Pick<DevicePresence, 'pending' | 'needsSnapshot'>): string {
  if (d.needsSnapshot) return 'will catch up from a snapshot';
  if (d.pending === 0) return 'up to date';
  return `${d.pending} change${d.pending === 1 ? '' : 's'} to download`;
}
