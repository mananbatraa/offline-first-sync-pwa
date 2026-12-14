import { describe, expect, it } from 'vitest';
import { describeDevice, listDeviceNames, setDeviceName } from '../src/lib/devices.ts';
import { openDevice } from './helpers.ts';

describe('device names', () => {
  it('names this device under its own replica id, collapsing whitespace', async () => {
    const store = await openDevice('names-1');
    await setDeviceName(store, '  Work \n laptop ');
    const { replica } = await store.meta();
    expect(await listDeviceNames(store)).toEqual(new Map([[replica, 'Work laptop']]));
    const [op] = await store.pending();
    expect(op).toMatchObject({ collection: 'devices', docId: replica, fields: { name: 'Work laptop' } });
  });

  it('refuses names the server would refuse, writing nothing', async () => {
    const store = await openDevice('names-2');
    await expect(setDeviceName(store, '   ')).rejects.toThrow(/cannot be empty/);
    await expect(setDeviceName(store, 'x'.repeat(41))).rejects.toThrow(/device name must be at most 40/);
    expect(await store.pendingCount()).toBe(0);
  });

  it('describes replicas for the conflicts panel', () => {
    const names = new Map([['phone123456', 'Pixel']]);
    expect(describeDevice('me', 'me', names)).toBe('this device');
    expect(describeDevice('phone123456', 'me', names)).toBe('Pixel');
    expect(describeDevice('tablet98765', 'me', names)).toBe('device tablet');
  });
});
