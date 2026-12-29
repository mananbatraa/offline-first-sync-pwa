/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { broadcastChannel } from './lib/channel.ts';
import { dbNameFor, LocalStore } from './lib/local-store.ts';
import { httpTransport, SyncEngine, SyncHttpError, webLock } from './lib/sync-engine.ts';
import { BACKGROUND_SYNC_PREFIX, lockName } from './lib/names.ts';

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (string | { url: string; revision: string | null })[] };

// The first install claims open tabs right away, so even the first visit works
// offline and can use Background Sync. A later version does not skip waiting:
// it waits until the user clicks Reload in the "new version" banner (the page
// posts SKIP_WAITING, below) or every tab of the old version is closed, so a
// running page never has its code and precache swapped underneath it.
// See src/lib/sw-update.ts.
clientsClaim();

// App shell: every build asset is precached, so the app opens with no network.
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/^\/api\//, /^\/ws/, /^\/metrics/, /^\/healthz/],
  }),
);

self.addEventListener('message', (event) => {
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting();
});

interface SyncEvent extends ExtendableEvent {
  readonly tag: string;
}

/**
 * Background Sync: a page registers `ofs-sync:<space>` when a write could not be
 * sent. The browser fires this event once connectivity returns, even if every
 * tab of the app has been closed, and retries it with its own backoff if the
 * promise rejects.
 */
self.addEventListener('sync', (event: Event) => {
  const e = event as SyncEvent;
  if (!e.tag.startsWith(BACKGROUND_SYNC_PREFIX)) return;
  const space = e.tag.slice(BACKGROUND_SYNC_PREFIX.length);
  e.waitUntil(backgroundSync(space));
});

async function backgroundSync(space: string): Promise<void> {
  const store = await LocalStore.open(dbNameFor(space));
  const channel = broadcastChannel(space);
  try {
    const engine = new SyncEngine(store, httpTransport(), { space, withLock: webLock(lockName(space)) });
    const summary = await engine.sync();
    channel.post({ type: 'synced', source: 'service-worker', at: Date.now() });
    if (summary.changed || summary.pushed > 0) channel.post({ type: 'changed', source: 'service-worker' });
  } catch (err) {
    // The key was revoked: the browser retrying would not help, the user needs a new link.
    if (!(err instanceof SyncHttpError && err.status === 401)) throw err;
  } finally {
    channel.close();
    store.close();
  }
}
