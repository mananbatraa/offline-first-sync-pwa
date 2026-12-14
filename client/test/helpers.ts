import { MemoryStore, SyncService } from '@ofs/server/portable';
import type { DevicesResponse, SyncRequest, SyncResponse } from '@ofs/core';
import { LocalStore } from '../src/lib/local-store.ts';
import type { DevicesFetcher } from '../src/lib/presence.ts';
import { SyncEngine, SyncHttpError, type Transport } from '../src/lib/sync-engine.ts';

let dbCounter = 0;

/** A fresh device: its own IndexedDB database (fake-indexeddb) and replica id. */
export async function openDevice(name: string): Promise<LocalStore> {
  dbCounter++;
  return LocalStore.open(`test-${dbCounter}-${name}`, () => name);
}

export interface TestServer {
  readonly store: MemoryStore;
  readonly service: SyncService;
  /** Set to make the network fail before the request reaches the server. */
  offline: boolean;
  /** Set to make the next N responses get lost after the server handled them. */
  dropResponses: number;
  requests: number;
  transport(): Transport;
  /** GET /api/devices, answered from the store the way the HTTP app does it. */
  devices(space?: string): DevicesFetcher;
  /** Replicas the test says have a live socket open. */
  online: Set<string>;
  close(): void;
}

export function testServer(now: () => number = Date.now): TestServer {
  const store = new MemoryStore();
  const service = new SyncService(store, { maxClockSkewMs: 60_000, now });
  const server: TestServer = {
    store,
    service,
    offline: false,
    dropResponses: 0,
    requests: 0,
    online: new Set(),
    transport: () => ({
      async sync(req: SyncRequest): Promise<SyncResponse> {
        if (server.offline) throw new TypeError('Failed to fetch');
        server.requests++;
        // JSON round trip, like the wire.
        let res: SyncResponse;
        try {
          const outcome = service.sync(JSON.parse(JSON.stringify(req)));
          res = outcome.response;
          store.recordPresence([
            { space: outcome.space, replica: outcome.replica, at: res.serverTime, cursor: res.cursor },
          ]);
        } catch (err) {
          throw new SyncHttpError(400, err instanceof Error ? err.message : String(err));
        }
        if (server.dropResponses > 0) {
          server.dropResponses--;
          throw new TypeError('network error after the server processed the request');
        }
        return JSON.parse(JSON.stringify(res)) as SyncResponse;
      },
    }),
    devices:
      (space = 'default') =>
      async (): Promise<DevicesResponse> => {
        if (server.offline) throw new TypeError('Failed to fetch');
        const compactedAt = store.compactedAt(space);
        return JSON.parse(
          JSON.stringify({
            space,
            head: store.head(space),
            serverTime: now(),
            devices: store
              .presence(space, 200)
              .map((p) => ({ ...p, needsSnapshot: p.cursor < compactedAt, online: server.online.has(p.replica) })),
          }),
        ) as DevicesResponse;
      },
    close: () => store.close(),
  };
  return server;
}

export function engineFor(store: LocalStore, server: TestServer, space = 'default', batchSize?: number): SyncEngine {
  return new SyncEngine(store, server.transport(), { space, ...(batchSize ? { batchSize } : {}) });
}
