// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessControl, AccessError } from '@ofs/server/portable';
import type { SyncResponse } from '@ofs/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import {
  AccessHttpError,
  inviteLink,
  keyFromInvite,
  newSpaceKey,
  SpaceAccess,
  type AccessApi,
} from '../src/lib/access.ts';
import { localChannel } from '../src/lib/channel.ts';
import { SyncController } from '../src/lib/controller.ts';
import { SyncEngine, SyncHttpError, type Transport } from '../src/lib/sync-engine.ts';
import { createTask, listTasks } from '../src/lib/tasks.ts';
import type { Runtime } from '../src/runtime.ts';
import { openDevice, testServer, type TestServer } from './helpers.ts';

const SPACE = 'team';
const HREF = 'https://tasks.example/';

/** The real sync service and access control, in process, behind the client's two interfaces. */
function privateServer() {
  const server: TestServer = testServer();
  const control = new AccessControl(server.store);
  let loseNextCreate = false;
  const guard = <T,>(fn: () => T): T => {
    if (server.offline) throw new TypeError('Failed to fetch');
    try {
      return fn();
    } catch (err) {
      if (err instanceof AccessError) throw new AccessHttpError(err.status, err.message);
      throw err;
    }
  };
  const transport: Transport = {
    async sync(req, _signal, key) {
      if (server.offline) throw new TypeError('Failed to fetch');
      try {
        const { response } = server.service.sync(
          JSON.parse(JSON.stringify(req)),
          (space, pushes) => control.check(space, key ?? null, pushes ? 'editor' : 'viewer').role,
        );
        return JSON.parse(JSON.stringify(response)) as SyncResponse;
      } catch (err) {
        if (err instanceof AccessError) throw new SyncHttpError(err.status, err.message);
        throw err;
      }
    },
  };
  const api: AccessApi = {
    async role(key) {
      try {
        return guard(() => control.check(SPACE, key, 'viewer').role) ?? 'open';
      } catch (err) {
        if (err instanceof AccessHttpError) return null;
        throw err;
      }
    },
    async list(key) {
      return guard(() => ({
        space: SPACE,
        current: control.check(SPACE, key, 'owner').keyId,
        keys: server.store.keys(SPACE),
      }));
    },
    async create(newKey, role, label, key) {
      guard(() => control.create({ space: SPACE, role, label, key: newKey }, key));
      if (loseNextCreate) {
        loseNextCreate = false;
        throw new TypeError('network error after the server processed the request');
      }
    },
    async revoke(id, key) {
      guard(() => {
        control.check(SPACE, key, 'owner');
        control.revoke(SPACE, id);
      });
    },
  };
  return { server, control, transport, api, loseCreate: () => (loseNextCreate = true) };
}

type Server = ReturnType<typeof privateServer>;

async function device(name: string, s: Server) {
  const store = await openDevice(name);
  const channel = localChannel();
  const engine = new SyncEngine(store, s.transport, { space: SPACE });
  const controller: SyncController = new SyncController({
    store,
    engine,
    channel,
    source: name,
    isNetworkOnline: () => true,
    debounceMs: 1,
    periodicMs: 0,
  });
  const access = await SpaceAccess.open(SPACE, store, s.api, channel, name, () => controller.keyChanged());
  const rt: Runtime = { space: SPACE, replica: name, store, channel, controller, access };
  return { store, engine, access, rt, channel };
}

const keyOf = (link: string) => keyFromInvite(link, SPACE)!;

describe('invite links', () => {
  it('carry the key in the fragment and round-trip', () => {
    const key = newSpaceKey();
    const link = inviteLink(`${HREF}?space=other#x`, SPACE, key);
    expect(link).toBe(`${HREF}?space=team#key=${key}`);
    expect(new URL(link).search).not.toContain(key);
    expect(keyFromInvite(` ${link} `, SPACE)).toBe(key);
    expect(keyFromInvite(key, SPACE)).toBe(key);
  });

  it.each(['', 'hello', `${HREF}?space=team`, `${HREF}?space=team#key=short`])('ignores %j', (text) =>
    expect(keyFromInvite(text, SPACE)).toBeNull(),
  );

  it('does not take a key meant for another space', () =>
    expect(keyFromInvite(inviteLink(HREF, 'other', newSpaceKey()), SPACE)).toBeNull());

  it('are different every time', () => expect(newSpaceKey()).not.toBe(newSpaceKey()));
});

describe('syncing a private space', () => {
  let s: Server;
  beforeEach(() => (s = privateServer()));
  afterEach(() => s.server.close());

  it('a device without a key keeps its edits and sends them once it joins', async () => {
    const owner = await device('owner', s);
    const phone = await device('phone', s);
    await owner.access.makePrivate('Owner');
    await createTask(phone.store, 'Made while locked out', 'normal');
    await expect(phone.engine.sync()).rejects.toMatchObject({ status: 401 });
    expect(await phone.store.pendingCount()).toBe(1);

    await phone.access.join(keyOf(await owner.access.invite('editor', 'Phone', HREF)));
    expect((await phone.engine.sync()).pushed).toBe(1);
    await owner.engine.sync();
    expect((await listTasks(owner.store)).map((t) => t.title)).toEqual(['Made while locked out']);
  });

  it('a downgraded device still pulls, holds its unsent edits, and sends them when upgraded', async () => {
    const owner = await device('owner', s);
    const phone = await device('phone', s);
    await createTask(phone.store, 'Offline edit', 'normal');
    await owner.access.makePrivate('Owner');
    await createTask(owner.store, 'From the owner', 'normal');
    await owner.engine.sync();

    await phone.access.join(keyOf(await owner.access.invite('viewer', '', HREF)));
    const summary = await phone.engine.sync();
    expect(summary).toMatchObject({ pushed: 0, pulled: 1, changed: true });
    expect((await phone.store.meta()).access).toBe('viewer');
    expect(await phone.store.pendingCount()).toBe(1);
    await expect(createTask(phone.store, 'Nope', 'normal')).rejects.toThrow(/view-only/);

    expect(await phone.access.join(keyOf(await owner.access.invite('editor', '', HREF)))).toBe('joined');
    expect((await phone.engine.sync()).pushed).toBe(1);
    expect((await phone.store.meta()).access).toBe('editor');
  });

  it('an owner who opens a weaker link keeps the owner key; a revoked key gives way', async () => {
    const owner = await device('owner', s);
    await owner.access.makePrivate('Owner');
    const mine = (await owner.store.meta()).key;
    const viewLink = await owner.access.invite('viewer', 'Guest', HREF);
    expect(await owner.access.join(keyOf(viewLink))).toBe('kept');
    expect((await owner.store.meta()).key).toBe(mine);

    const guest = await device('guest', s);
    await guest.access.join(keyOf(viewLink));
    const { keys } = await owner.access.list();
    await owner.access.revoke(keys.find((k) => k.label === 'Guest')!.id);
    await expect(guest.engine.sync()).rejects.toMatchObject({ status: 401 });
    expect(await guest.access.join(keyOf(await owner.access.invite('viewer', 'Again', HREF)))).toBe('joined');
    await expect(owner.access.join(keyOf(viewLink))).rejects.toThrow(/not valid/);
  });

  it('keeps the only copy of the owner key when the answer to "make private" is lost', async () => {
    const owner = await device('owner', s);
    s.loseCreate();
    await expect(owner.access.makePrivate('Owner')).rejects.toThrow(/network/);
    expect(s.server.store.isPrivate(SPACE)).toBe(true);
    await owner.engine.sync();
    expect((await owner.store.meta()).access).toBe('owner');
  });

  it('forgets the new key when the server says no', async () => {
    const [a, b] = [await device('a', s), await device('b', s)];
    await a.access.makePrivate('A');
    await expect(b.access.makePrivate('B')).rejects.toMatchObject({ status: 401 });
    expect((await b.store.meta()).key).toBeUndefined();
  });

  it('another tab of the device picks up the key', async () => {
    const owner = await device('owner', s);
    const changed = vi.fn();
    const tab = await SpaceAccess.open(SPACE, owner.store, s.api, owner.channel, 'tab-2', changed);
    await owner.access.makePrivate('Owner');
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(tab.socketProtocols()).toEqual(['ofs', (await owner.store.meta()).key]);
    tab.close();
  });
});

describe('sharing in the app', () => {
  let s: Server;
  beforeEach(() => (s = privateServer()));
  afterEach(() => {
    cleanup();
    s.server.close();
  });

  it('make private, create a link, revoke it', async () => {
    const user = userEvent.setup();
    const { rt } = await device('owner', s);
    render(<App rt={rt} />);
    await user.click(screen.getByText('Sharing'));
    await user.click(screen.getByTestId('make-private'));
    await user.type(await screen.findByTestId('invite-label'), 'Phone');
    await user.selectOptions(screen.getByTestId('invite-role'), 'viewer');
    await user.click(screen.getByTestId('invite-create'));
    const link = (await screen.findByTestId<HTMLInputElement>('invite-link')).value;
    expect(await s.api.role(keyOf(link))).toBe('viewer');
    await waitFor(() => expect(screen.getAllByTestId('key-row')).toHaveLength(2));
    expect(screen.getAllByTestId('key-revoke')).toHaveLength(1); // not the key this device uses
    await user.click(screen.getByTestId('key-revoke'));
    await waitFor(() => expect(screen.getAllByTestId('key-row')).toHaveLength(1));
    expect(await s.api.role(keyOf(link))).toBeNull();
  });

  it('locks without a key, says so for a wrong link, and unlocks into a view-only app', async () => {
    const user = userEvent.setup();
    const owner = await device('owner', s);
    await owner.access.makePrivate('Owner');
    await createTask(owner.store, 'Read me', 'normal');
    await owner.engine.sync();

    const { rt } = await device('guest', s);
    render(<App rt={rt} />);
    await screen.findByTestId('locked');
    expect(screen.getByTestId('sync-status').dataset.state).toBe('locked');
    await user.type(screen.getByTestId('unlock-input'), 'not a link');
    await user.click(screen.getByTestId('unlock-submit'));
    expect(screen.getByTestId('unlock-error').textContent).toMatch(/not an invite link/);

    await user.clear(screen.getByTestId('unlock-input'));
    await user.type(screen.getByTestId('unlock-input'), await owner.access.invite('viewer', '', HREF));
    await user.click(screen.getByTestId('unlock-submit'));
    await screen.findByTestId('view-only');
    expect((await screen.findByTestId<HTMLInputElement>('task-title')).disabled).toBe(true);
    expect(screen.queryByTestId('new-task-input')).toBeNull();
    expect(screen.queryByTestId('task-delete')).toBeNull();
    expect(screen.queryByTestId('device-rename')).toBeNull();
    expect(screen.queryByTestId('locked')).toBeNull();
  });
});
