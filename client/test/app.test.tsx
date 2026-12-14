// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { docValues } from '@ofs/core';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';
import { localChannel } from '../src/lib/channel.ts';
import { SyncController } from '../src/lib/controller.ts';
import type { Runtime } from '../src/runtime.ts';
import { engineFor, openDevice, testServer, type TestServer } from './helpers.ts';

async function runtime(name: string, server: TestServer): Promise<Runtime> {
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
  return { space: 'default', replica: name, store, channel, controller };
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
    await waitFor(() => expect(screen.getByTestId('pending-count').dataset.count).toBe('0'));
    await engineFor(other, server).sync();

    await user.click(screen.getByTestId('offline-toggle'));
    expect(screen.getByTestId('sync-status').dataset.state).toBe('offline');
    const title = screen.getByTestId<HTMLInputElement>('task-title');
    await user.clear(title);
    await user.type(title, 'Oat milk{Enter}');
    await waitFor(() => expect(screen.getByTestId('pending-count').dataset.count).toBe('1'));

    // Meanwhile another device renames it too, later.
    const [doc] = await other.docs('tasks');
    await other.write('tasks', doc!.id, { title: 'Soy milk' }, Date.now() + 1000);
    await engineFor(other, server).sync();

    await user.click(screen.getByTestId('offline-toggle'));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('task-title').value).toBe('Soy milk'));
    const conflict = await screen.findByTestId('conflict');
    expect(conflict.textContent).toContain('kept “Soy milk”');
    expect(conflict.textContent).toContain('overwrote “Oat milk”');

    await user.click(within(conflict).getByTestId('conflict-restore'));
    await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('task-title').value).toBe('Oat milk'));
    await waitFor(() => expect(screen.queryByTestId('conflict')).toBeNull());
    server.close();
  });
});
