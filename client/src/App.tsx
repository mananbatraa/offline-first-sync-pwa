import { useEffect, useState } from 'react';
import type { Priority } from '@ofs/core';
import { AccessPanel, LockedBanner } from './components/AccessPanel.tsx';
import { ConflictsPanel } from './components/ConflictsPanel.tsx';
import { DevicesPanel } from './components/DevicesPanel.tsx';
import { NewTask } from './components/NewTask.tsx';
import { StatusBar } from './components/StatusBar.tsx';
import { TaskItem } from './components/TaskItem.tsx';
import { UpdateBanner } from './components/UpdateBanner.tsx';
import { setDeviceName } from './lib/devices.ts';
import type { StoredConflict } from './lib/local-store.ts';
import type { UpdateStore } from './lib/sw-update.ts';
import { createTask, TASKS, updateTask, type TaskPatch, type TaskView } from './lib/tasks.ts';
import { persistForcedOffline, takeInviteKey, type Runtime } from './runtime.ts';
import { useAppData } from './useAppData.ts';

type Filter = 'all' | 'open' | 'done' | 'trash';
const FILTERS: Filter[] = ['all', 'open', 'done', 'trash'];

function visible(tasks: TaskView[], filter: Filter): TaskView[] {
  switch (filter) {
    case 'trash':
      return tasks.filter((t) => t.deleted);
    case 'open':
      return tasks.filter((t) => !t.deleted && !t.done);
    case 'done':
      return tasks.filter((t) => !t.deleted && t.done);
    default:
      return tasks.filter((t) => !t.deleted);
  }
}

export function App({ rt, updates }: { rt: Runtime; updates?: UpdateStore }) {
  const { tasks, conflicts, rejections, devices, role, status, reload } = useAppData(rt);
  const [filter, setFilter] = useState<Filter>('all');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const readOnly = role === 'viewer';

  useEffect(() => {
    rt.controller.start();
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'ofs:forced-offline') rt.controller.setForcedOffline(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      rt.controller.stop();
    };
  }, [rt]);

  // Opening an invite link for this space in a tab that already shows it only changes the fragment.
  useEffect(() => {
    const { access } = rt;
    if (!access) return;
    const onHash = () => {
      const key = takeInviteKey(rt.space);
      if (!key) return;
      access.join(key).then(
        (result) =>
          setNotice(
            result === 'kept'
              ? 'This device already has at least the access this link gives, so it kept its own.'
              : null,
          ),
        (err: unknown) =>
          setNotice(`The invite link could not be used: ${err instanceof Error ? err.message : String(err)}`),
      );
    };
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [rt]);

  async function run(action: () => Promise<unknown>) {
    try {
      setError(null);
      await action();
      await rt.controller.notifyLocalWrite();
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const shown = visible(tasks, filter);
  const counts = { open: visible(tasks, 'open').length, done: visible(tasks, 'done').length };

  return (
    <div className="app">
      <StatusBar
        status={status}
        replica={rt.replica}
        deviceName={devices.get(rt.replica) ?? null}
        onRename={(name: string) => run(() => setDeviceName(rt.store, name))}
        readOnly={readOnly}
        space={rt.space}
        onToggleOffline={(offline) => {
          persistForcedOffline(offline);
          rt.controller.setForcedOffline(offline);
        }}
        onSyncNow={() => void rt.controller.syncNow()}
      />
      <main>
        {status.state === 'locked' && rt.access && <LockedBanner access={rt.access} pending={status.pending} />}
        {notice && (
          <p className="banner" role="status" data-testid="notice">
            {notice}{' '}
            <button type="button" className="link" onClick={() => setNotice(null)}>
              OK
            </button>
          </p>
        )}
        {readOnly ? (
          <p className="banner" data-testid="view-only">
            You have view-only access to this space.
            {status.pending > 0 &&
              ` ${status.pending} change${status.pending === 1 ? '' : 's'} made on this device before cannot be sent; ask an owner for an edit link.`}
          </p>
        ) : (
          <NewTask onCreate={(title: string, priority: Priority) => run(() => createTask(rt.store, title, priority))} />
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <nav className="filters" aria-label="Filter tasks">
          {FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={f === filter ? 'active' : ''}
              aria-pressed={f === filter}
              onClick={() => setFilter(f)}
              data-testid={`filter-${f}`}
            >
              {f}
            </button>
          ))}
          <span className="counts">
            {counts.open} open · {counts.done} done
          </span>
        </nav>
        <ul className="tasks" data-testid="task-list">
          {shown.map((t) => (
            <TaskItem
              key={t.id}
              task={t}
              replica={rt.replica}
              names={devices}
              readOnly={readOnly}
              onUpdate={(patch: TaskPatch) => run(() => updateTask(rt.store, t.id, patch))}
            />
          ))}
          {shown.length === 0 && <li className="empty">Nothing here.</li>}
        </ul>
        <ConflictsPanel
          conflicts={conflicts}
          rejections={rejections}
          tasks={tasks}
          replica={rt.replica}
          devices={devices}
          readOnly={readOnly}
          onRestore={(c: StoredConflict) =>
            run(async () => {
              await rt.store.write(TASKS, c.docId, { [c.field]: c.discarded.value });
              if (c.key !== undefined) await rt.store.dismissConflict(c.key);
            })
          }
          onDismiss={async (c: StoredConflict) => {
            if (c.key !== undefined) await rt.store.dismissConflict(c.key);
            await reload();
          }}
          onClear={async () => {
            await rt.store.clearConflicts();
            await reload();
          }}
        />
        {rt.access && status.state !== 'locked' && (
          <AccessPanel
            access={rt.access}
            role={role}
            deviceName={devices.get(rt.replica) ?? null}
            canReach={status.state !== 'offline'}
          />
        )}
        {rt.fetchDevices && status.state !== 'locked' && (
          <DevicesPanel
            fetchDevices={rt.fetchDevices}
            replica={rt.replica}
            names={devices}
            refreshKey={status.lastSyncAt}
            canReach={status.state !== 'offline'}
          />
        )}
      </main>
      {updates && <UpdateBanner updates={updates} />}
      <footer>
        Changes are stored on this device first and synced through an operation log. Open this page in another browser
        or device with the same <code>?space=</code> to see them sync.
      </footer>
    </div>
  );
}
