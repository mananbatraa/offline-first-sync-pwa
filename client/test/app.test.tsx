// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { docValues } from '@ofs/core';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';
import { localChannel } from '../src/lib/channel.ts';
import { setDeviceName } from '../src/lib/devices.ts';
import { SyncController } from '../src/lib/controller.ts';
import type { Runtime } from '../src/runtime.ts';
import { engineFor, openDevice, testServer, type TestServer } from './helpers.ts';

async function runtime(name: string, server: TestServer, withDevices = false): Promise<Runtime> {
  const store = await openDevice(name);
  const channel = localChannel();
  const controller = new SyncController({
    store,
    engine: engineFor(store, server),
    channel,
    source: name,
    isNetworkOnline: () => true,
    debounceMs: 1,
    periodicMs: 0,
  });
  const rt: Runtime = { space: 'default', replica: name, store, channel, controller };
  return withDevices ? { ...rt, fetchDevices: server.devices() } : rt;
}

describe('App', () => {
  afterEach(cleanup);

  it('adds, completes and syncs a task', async () => {
    const server = testServer();
    const rt = await runtime('laptop', server);
    const user = userEvent.setup();
    render(<App rt={rt} />);

    await user.type(screen.getByTestId('new-task-input'), 'Write README{Enter}');
    const item = await screen.findByTestId('task');
    expect(within(item).getByTestId<HTMLInputElement>('task-title').value).toBe('Write README');
    await user.click(within(item).getByTestId('task-done'));

    // The checkbox is optimistic: its write lands in IndexedDB (and the outbox)
    // a moment after the click, so "synced" alone can be observed before it.
    await waitFor(() => {
      expect(screen.getByText('0 open · 1 done')).toBeTruthy();
      expect(screen.getByTestId('pending-count').dataset.count).toBe('0');
      expect(screen.getByTestId('sync-status').dataset.state).toBe('idle');
    });
    expect(server.store.docs('default', 'tasks').map(docValues)).toEqual([
      expect.objectContaining({ title: 'Write README', done: true }),
    ]);
    server.close();
  });

  it('does not lose a task typed while the previous one is still being saved', async () => {
    const server = testServer();
    const rt = await runtime('laptop', server);
    const user = userEvent.setup();
    render(<App rt={rt} />);
    await user.type(screen.getByTestId('new-task-input'), 'First{Enter}Second{Enter}Third{Enter}');
    await waitFor(() => expect(screen.getAllByTestId('task')).toHaveLength(3));
    server.close();
  });

  it('keeps changes pending while working offline and shows a conflict after syncing', async () => {
    const server = testServer();
    const other = await openDevice('phone');
    const rt = await runtime('laptop', server);
    const user = userEvent.setup();
    render(<App rt={rt} />);

    await user.type(screen.getByTestId('new-task-input'), 'Milk{Enter}');
    // The pending count is already 0 before the write lands, so wait for the server to have it.
    await waitFor(() => expect(server.store.docs('default', 'tasks')).toHaveLength(1));
    await engineFor(other, server).sync();

    await user.click(screen.getByTestId('offline-toggle'));
    expect(screen.getByTestId('sync-status').dataset.state).toBe('offline');
    const title = screen.getByTestId<HTMLInputElement>('task-title');
    await user.clear(title);
    await user.type(title, 'Oat milk{Enter}');
    await waitFor(() => expect(screen.getByTestId('pending-count').dataset.count).toBe('1'));

    // Meanwhile another device, which has a name, renames it too, later.
    await setDeviceName(other, 'Pixel');
    const [doc] = await other.docs('tasks');
    await other.write('tasks', doc!.id, { title: 'Soy milk' }, Date.now() + 1000);
    await engineFor(other, server).sync();

    await user.click(screen.getByTestId('offline-toggle'));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('task-title').value).toBe('Soy milk'));
    const conflict = await screen.findByTestId('conflict');
    expect(conflict.textContent).toContain('kept “Soy milk” from Pixel');
    expect(conflict.textContent).toContain('from this device');
    expect(conflict.textContent).toContain('overwrote “Oat milk”');

    await user.click(within(conflict).getByTestId('conflict-restore'));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('task-title').value).toBe('Oat milk'));
    await waitFor(() => expect(screen.queryByTestId('conflict')).toBeNull());
    server.close();
  });

  it('names this device and syncs the name', async () => {
    const server = testServer();
    const rt = await runtime('laptop', server);
    const { replica } = await rt.store.meta();
    const user = userEvent.setup();
    render(<App rt={{ ...rt, replica }} />);

    expect(screen.queryByTestId('device-name')).toBeNull();
    await user.click(screen.getByTestId('device-rename'));
    await user.type(screen.getByTestId('device-name-input'), '  Work   laptop {Enter}');
    expect((await screen.findByTestId('device-name')).textContent).toBe('Work laptop');
    await waitFor(() =>
      expect(server.store.docs('default', 'devices').map((d) => [d.id, docValues(d)])).toEqual([
        [replica, { name: 'Work laptop' }],
      ]),
    );
    await waitFor(() => expect(screen.getByTestId('pending-count').dataset.count).toBe('0'));

    // Escape cancels; an unchanged name writes nothing.
    await user.click(screen.getByTestId('device-rename'));
    await user.type(screen.getByTestId('device-name-input'), ' 2{Escape}');
    expect(screen.getByTestId('device-name').textContent).toBe('Work laptop');
    await user.click(screen.getByTestId('device-rename'));
    await user.type(screen.getByTestId('device-name-input'), '{Enter}');
    expect(await rt.store.pendingCount()).toBe(0);
    expect(server.store.replicaSeq('default', replica)).toBe(1);
    server.close();
  });

  it('lists the space`s devices with what each has synced, and keeps the list while offline', async () => {
    const server = testServer();
    const rt = await runtime('laptop', server, true);
    const phone = await openDevice('phone');
    await setDeviceName(phone, 'Pixel');
    await engineFor(phone, server).sync();
    server.online.add('laptop');
    const user = userEvent.setup();
    render(<App rt={rt} />);

    await user.type(screen.getByTestId('new-task-input'), 'Pack{Enter}');
    await waitFor(() => expect(server.store.docs('default', 'tasks')).toHaveLength(1));
    await user.click(screen.getByText(/^Devices/));
    await waitFor(() => expect(screen.getAllByTestId('device-row')).toHaveLength(2));

    const row = (replica: string) => screen.getAllByTestId('device-row').find((r) => r.dataset.replica === replica)!;
    expect(row('laptop').textContent).toContain('This device');
    expect(row('laptop').textContent).toContain('online');
    expect(row('laptop').dataset.online).toBe('true');
    expect(within(row('laptop')).getByTestId('device-backlog').textContent).toBe('up to date');
    // The phone synced before the task existed: its next pull downloads it.
    expect(row('phone').textContent).toContain('Pixel');
    expect(row('phone').textContent).toContain('last synced just now');
    expect(within(row('phone')).getByTestId('device-backlog').textContent).toBe('1 change to download');
    expect(row('phone').textContent).toContain('1 change sent');

    // The phone catches up; the open panel refreshes after this device's next sync.
    await engineFor(phone, server).sync();
    await user.click(screen.getByTestId('sync-now'));
    await waitFor(() => expect(row('phone').dataset.pending).toBe('0'));

    // Offline: the last list stays, with a note, and nothing is fetched.
    server.offline = true;
    await user.click(screen.getByTestId('offline-toggle'));
    await screen.findByTestId('devices-offline');
    expect(screen.getAllByTestId('device-row')).toHaveLength(2);
    expect(screen.queryByTestId('devices-error')).toBeNull();
    server.close();
  });
});
