import { afterEach, describe, expect, it, vi } from 'vitest';
import { backlogLabel, httpDevices, lastSeenLabel } from '../src/lib/presence.ts';

describe('lastSeenLabel', () => {
  const now = 1_800_000_000_000;
  it.each<[number, string]>([
    [0, 'just now'],
    [59_999, 'just now'],
    [60_000, '1 min ago'],
    [59 * 60_000, '59 min ago'],
    [3_600_000, '1 h ago'],
    [47 * 3_600_000, '47 h ago'],
    [48 * 3_600_000, '2 days ago'],
    [-5_000, 'just now'], // a later lastSeen than serverTime (race) is not "in the future"
  ])('%i ms ago -> %s', (ago, label) => {
    expect(lastSeenLabel(now - ago, now)).toBe(label);
  });
});

describe('backlogLabel', () => {
  it.each<[number, boolean, string]>([
    [0, false, 'up to date'],
    [1, false, '1 change to download'],
    [12, false, '12 changes to download'],
    [0, true, 'will catch up from a snapshot'],
  ])('pending %i, snapshot %s -> %s', (pending, needsSnapshot, label) => {
    expect(backlogLabel({ pending, needsSnapshot })).toBe(label);
  });
});

describe('httpDevices', () => {
  afterEach(() => vi.unstubAllGlobals());

  const body = {
    space: 'my-space',
    head: 3,
    serverTime: 10,
    devices: [
      {
        replica: 'a',
        firstSeenAt: 1,
        lastSeenAt: 2,
        cursor: 3,
        pending: 0,
        needsSnapshot: false,
        pushed: 3,
        online: true,
      },
    ],
  };

  it('asks for the space`s device list without caching and parses it', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await httpDevices('my-space', 'http://x')()).toEqual(body);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://x/api/devices?space=my-space',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('fails on an HTTP error or a malformed body', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 503, statusText: 'Service Unavailable' }));
    await expect(httpDevices('s')()).rejects.toThrow('device list: 503 Service Unavailable');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ ...body, devices: 'x' }), { status: 200 }));
    await expect(httpDevices('s')()).rejects.toThrow(/unexpected response/);
  });
});
