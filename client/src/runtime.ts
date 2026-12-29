import { httpAccess, keyFromInvite, SpaceAccess } from './lib/access.ts';
import { tabChannel, type ChangeChannel } from './lib/channel.ts';
import { SyncController } from './lib/controller.ts';
import { dbNameFor, LocalStore } from './lib/local-store.ts';
import { BACKGROUND_SYNC_PREFIX, lockName } from './lib/names.ts';
import { httpDevices, type DevicesFetcher } from './lib/presence.ts';
import { httpTransport, SyncEngine, webLock } from './lib/sync-engine.ts';

export interface Runtime {
  readonly space: string;
  readonly replica: string;
  readonly store: LocalStore;
  readonly channel: ChangeChannel;
  readonly controller: SyncController;
  /** The server's device list; absent where there is no server to ask (some tests). */
  readonly fetchDevices?: DevicesFetcher;
  /** This device's key for the space, and sharing; absent in some tests. */
  readonly access?: SpaceAccess;
}

const FORCED_OFFLINE_KEY = 'ofs:forced-offline';

interface SyncManagerLike {
  register(tag: string): Promise<void>;
}

async function registerBackgroundSync(space: string): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const reg = (await navigator.serviceWorker.getRegistration()) as
    (ServiceWorkerRegistration & { sync?: SyncManagerLike }) | undefined;
  await reg?.sync?.register(`${BACKGROUND_SYNC_PREFIX}${space}`);
}

export async function createRuntime(space: string): Promise<Runtime> {
  const store = await LocalStore.open(dbNameFor(space));
  const meta = await store.meta();
  const channel = tabChannel(space);
  const source = crypto.randomUUID();
  const access = await SpaceAccess.open(space, store, httpAccess(space), channel, source, () =>
    controller.keyChanged(),
  );
  const engine = new SyncEngine(store, httpTransport(), { space, withLock: webLock(lockName(space)) });
  // The replica id lets the server show this device as online in the devices list.
  const wsUrl = new URL(
    `/ws?space=${encodeURIComponent(space)}&replica=${encodeURIComponent(meta.replica)}`,
    location.href,
  );
  wsUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const controller: SyncController = new SyncController({
    store,
    engine,
    channel,
    source,
    socketUrl: wsUrl.href,
    socketProtocols: () => access.socketProtocols(),
    forcedOffline: localStorage.getItem(FORCED_OFFLINE_KEY) === '1',
    registerBackgroundSync: () => registerBackgroundSync(space),
  });
  return {
    space,
    replica: meta.replica,
    store,
    channel,
    controller,
    fetchDevices: httpDevices(space, '', async () => (await store.meta()).key),
    access,
  };
}

/**
 * The key of the invite link this page was opened with, removed from the address
 * bar so it does not end up in a screenshot, a bookmark or a copied URL.
 */
export function takeInviteKey(space: string): string | null {
  const key = keyFromInvite(location.href, space);
  if (key) history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  return key;
}

export function persistForcedOffline(forced: boolean): void {
  if (forced) localStorage.setItem(FORCED_OFFLINE_KEY, '1');
  else localStorage.removeItem(FORCED_OFFLINE_KEY);
}
