import { DEVICE_NAME_MAX, DEVICES, deviceName, docValues, validateFields } from '@ofs/core';
import type { LocalStore } from './local-store.ts';

/**
 * Friendly device names, synced like any other document: each device writes
 * `devices/<its replica id>` (the server refuses a write to another device's
 * document), and every device reads all of them to label conflicts.
 */

export type DeviceNames = ReadonlyMap<string, string>;

export async function listDeviceNames(store: LocalStore): Promise<DeviceNames> {
  const names = new Map<string, string>();
  for (const doc of await store.docs(DEVICES)) {
    const name = deviceName(docValues(doc));
    if (name !== null) names.set(doc.id, name);
  }
  return names;
}

/** Name this device. Whitespace is collapsed; throws on a name the server would refuse. */
export async function setDeviceName(store: LocalStore, name: string): Promise<void> {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('a device name cannot be empty');
  const problems = validateFields(DEVICES, { name: clean });
  if (problems.length > 0) throw new Error(`device ${problems[0]}`);
  const { replica } = await store.meta();
  await store.write(DEVICES, replica, { name: clean });
}

/** How the UI refers to a replica: "this device", its name, or a short id. */
export function describeDevice(replica: string, self: string, names: DeviceNames): string {
  if (replica === self) return 'this device';
  return names.get(replica) ?? `device ${replica.slice(0, 6)}`;
}

export { DEVICE_NAME_MAX };
