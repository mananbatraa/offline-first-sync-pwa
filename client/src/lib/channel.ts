/**
 * Cross-context notifications for one space. Tabs share one IndexedDB database,
 * so a message only says "something changed, re-read"; the data itself never
 * travels over the channel. The service worker posts here after a background
 * sync, too.
 */
export type ChannelMessage =
  | { type: 'changed'; source: string }
  | { type: 'synced'; source: string; at: number }
  /** This device's key for the space changed: read it again. */
  | { type: 'key'; source: string };

export interface ChangeChannel {
  post(msg: ChannelMessage): void;
  subscribe(listener: (msg: ChannelMessage) => void): () => void;
  close(): void;
}

export function channelName(space: string): string {
  return `ofs:${space}`;
}

export function broadcastChannel(space: string): ChangeChannel {
  if (typeof BroadcastChannel === 'undefined') return localChannel();
  const bc = new BroadcastChannel(channelName(space));
  const listeners = new Set<(msg: ChannelMessage) => void>();
  bc.onmessage = (e: MessageEvent<ChannelMessage>) => listeners.forEach((l) => l(e.data));
  return {
    post: (msg) => bc.postMessage(msg),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => bc.close(),
  };
}

/** In-process fallback (and test double): delivers to other subscribers only. */
export function localChannel(): ChangeChannel {
  const listeners = new Set<(msg: ChannelMessage) => void>();
  return {
    post: (msg) => listeners.forEach((l) => l(msg)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => listeners.clear(),
  };
}

/**
 * The channel a tab uses: messages reach other tabs (BroadcastChannel never
 * echoes to the sender) and this tab's own subscribers.
 */
export function tabChannel(space: string): ChangeChannel {
  const remote = broadcastChannel(space);
  const local = localChannel();
  return {
    post(msg) {
      remote.post(msg);
      local.post(msg);
    },
    subscribe(listener) {
      const a = remote.subscribe(listener);
      const b = local.subscribe(listener);
      return () => {
        a();
        b();
      };
    },
    close() {
      remote.close();
      local.close();
    },
  };
}
