import { useCallback, useEffect, useState } from 'react';
import type { Task } from '@ofs/core';
import type { SyncStatus } from './lib/controller.ts';
import type { StoredConflict, StoredRejection } from './lib/local-store.ts';
import { listTasks } from './lib/tasks.ts';
import type { Runtime } from './runtime.ts';

export interface AppData {
  readonly tasks: Task[];
  readonly conflicts: StoredConflict[];
  readonly rejections: StoredRejection[];
  readonly status: SyncStatus;
  readonly reload: () => Promise<void>;
}

/** Live view of the local database: re-reads whenever any tab or the service worker reports a change. */
export function useAppData(rt: Runtime): AppData {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [conflicts, setConflicts] = useState<StoredConflict[]>([]);
  const [rejections, setRejections] = useState<StoredRejection[]>([]);
  const [status, setStatus] = useState<SyncStatus>(rt.controller.current);

  const reload = useCallback(async () => {
    const [t, c, r] = await Promise.all([listTasks(rt.store), rt.store.conflicts(), rt.store.rejections()]);
    setTasks(t);
    setConflicts(c);
    setRejections(r);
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

  return { tasks, conflicts, rejections, status, reload };
}
