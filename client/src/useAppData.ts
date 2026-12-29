import { useCallback, useEffect, useState } from 'react';
import type { Role } from '@ofs/core';
import type { SyncStatus } from './lib/controller.ts';
import type { StoredConflict, StoredRejection } from './lib/local-store.ts';
import { listDeviceNames, type DeviceNames } from './lib/devices.ts';
import { listTasks, type TaskView } from './lib/tasks.ts';
import type { Runtime } from './runtime.ts';

export interface AppData {
  readonly tasks: TaskView[];
  readonly conflicts: StoredConflict[];
  readonly rejections: StoredRejection[];
  /** Friendly names of the devices in this space, by replica id. */
  readonly devices: DeviceNames;
  /** What this device's key allows; null in an open space. */
  readonly role: Role | null;
  readonly status: SyncStatus;
  readonly reload: () => Promise<void>;
}

/** Live view of the local database: re-reads whenever any tab or the service worker reports a change. */
export function useAppData(rt: Runtime): AppData {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [conflicts, setConflicts] = useState<StoredConflict[]>([]);
  const [rejections, setRejections] = useState<StoredRejection[]>([]);
  const [devices, setDevices] = useState<DeviceNames>(new Map());
  const [role, setRole] = useState<Role | null>(null);
  const [status, setStatus] = useState<SyncStatus>(rt.controller.current);

  const reload = useCallback(async () => {
    const [t, c, r, d, meta] = await Promise.all([
      listTasks(rt.store),
      rt.store.conflicts(),
      rt.store.rejections(),
      listDeviceNames(rt.store),
      rt.store.meta(),
    ]);
    setTasks(t);
    setConflicts(c);
    setRejections(r);
    setDevices(d);
    setRole(meta.access ?? null);
  }, [rt]);

  useEffect(() => {
    void reload();
    const unsubscribe = rt.channel.subscribe(() => void reload());
    const unsubscribeStatus = rt.controller.subscribe(setStatus);
    return () => {
      unsubscribe();
      unsubscribeStatus();
    };
  }, [rt, reload]);

  return { tasks, conflicts, rejections, devices, role, status, reload };
}
