// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localChannel } from '../src/lib/channel.ts';
import { SyncController, type SocketLike, type SyncStatus } from '../src/lib/controller.ts';
import type { LocalStore } from '../src/lib/local-store.ts';
import { SyncHttpError, type SyncEngine, type SyncSummary } from '../src/lib/sync-engine.ts';

const OK: SyncSummary = { pushed: 0, pulled: 0, conflicts: [], rejected: 0, changed: false, rounds: 1 };

class FakeSocket implements SocketLike {
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  close() {
    this.closed = true;
  }
}

function setup(overrides: Partial<ConstructorParameters<typeof SyncController>[0]> = {}) {
  let pending = 0;
  let cursor = 0;
  const store = {
    pendingCount: vi.fn(async () => pending),
    meta: vi.fn(async () => ({ cursor })),
  } as unknown as LocalStore;
  const sync = vi.fn(async (): Promise<SyncSummary> => OK);
  const engine = { sync } as unknown as SyncEngine;
  const sockets: FakeSocket[] = [];
  const registerBackgroundSync = vi.fn(async () => undefined);
  let online = true;
  const channel = localChannel();
  const controller = new SyncController({
    store,
    engine,
    channel,
    source: 'tab-1',
    socketUrl: 'ws://test/ws',
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    isNetworkOnline: () => online,
    registerBackgroundSync,
    debounceMs: 10,
    periodicMs: 0,
    random: () => 0.5,
    ...overrides,
  });
  const states: SyncStatus[] = [];
  controller.subscribe((s) => states.push(s));
  return {
    controller,
    sync,
    sockets,
    channel,
    registerBackgroundSync,
    states,
    setPending: (n: number) => (pending = n),
    setCursor: (n: number) => (cursor = n),
    setOnline: (v: boolean) => (online = v),
  };
}

describe('SyncController', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('syncs on start and goes idle', async () => {
    const t = setup();
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sync).toHaveBeenCalledTimes(1);
    expect(t.controller.current.state).toBe('idle');
    expect(t.states.map((s) => s.state)).toContain('syncing');
    t.controller.stop();
  });

  it('coalesces a burst of writes into one sync', async () => {
    const t = setup();
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    t.sync.mockClear();
    for (let i = 0; i < 5; i++) await t.controller.notifyLocalWrite();
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sync).toHaveBeenCalledTimes(1);
    t.controller.stop();
  });

  it('runs once more if a trigger arrives during a sync', async () => {
    const t = setup();
    let release!: () => void;
    t.sync.mockImplementationOnce(() => new Promise((r) => (release = () => r(OK))));
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    void t.controller.syncNow();
    void t.controller.syncNow();
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sync).toHaveBeenCalledTimes(2);
    t.controller.stop();
  });

  it('backs off exponentially with jitter after failures and resets on success', async () => {
    const t = setup({ backoffBaseMs: 1000, backoffMaxMs: 8000 });
    t.sync.mockRejectedValue(new TypeError('Failed to fetch'));
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.controller.current).toMatchObject({ state: 'error', lastError: 'Failed to fetch' });
    expect(t.registerBackgroundSync).toHaveBeenCalled();
    const times: number[] = [];
    t.sync.mockImplementation(async () => {
      times.push(Date.now());
      throw new TypeError('Failed to fetch');
    });
    await vi.advanceTimersByTimeAsync(20_000);
    // random 0.5 -> delay = 0.75 * min(8000, 1000 * 2^(n-1)): 750, 1500, 3000, 6000, 6000 ...
    // (the first retry, 750 ms, is already scheduled before we start recording)
    const gaps = times.slice(1).map((x, i) => x - times[i]!);
    expect(gaps.slice(0, 4)).toEqual([1500, 3000, 6000, 6000]);
    t.sync.mockResolvedValue(OK);
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.controller.current).toMatchObject({ state: 'idle', lastError: null });
    expect(t.controller.backoff(1)).toBe(750);
    t.controller.stop();
  });

  it('waits at least 30 s after a permanent (4xx) error', async () => {
    const t = setup();
    t.sync.mockRejectedValue(new SyncHttpError(400, 'bad request'));
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(t.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.sync).toHaveBeenCalledTimes(2);
    t.controller.stop();
  });

  it('does not sync while working offline and registers background sync on writes', async () => {
    const t = setup({ forcedOffline: true });
    t.controller.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.sync).not.toHaveBeenCalled();
    expect(t.sockets).toHaveLength(0);
    expect(t.controller.current.state).toBe('offline');
    t.setPending(1);
    await t.controller.notifyLocalWrite();
    expect(t.registerBackgroundSync).toHaveBeenCalledTimes(1);
    expect(t.controller.current.pending).toBe(1);

    t.controller.setForcedOffline(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sync).toHaveBeenCalledTimes(1);
    expect(t.sockets).toHaveLength(1);
    t.controller.setForcedOffline(true);
    expect(t.sockets[0]!.closed).toBe(true);
    t.controller.stop();
  });

  it('pulls when the server pokes with a head beyond our cursor', async () => {
    const t = setup();
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    const socket = t.sockets[0]!;
    socket.onopen?.({});
    expect(t.controller.current.live).toBe(true);
    t.setCursor(5);
    t.sync.mockClear();
    socket.onmessage?.({ data: JSON.stringify({ type: 'poke', head: 5 }) });
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sync).not.toHaveBeenCalled();
    socket.onmessage?.({ data: JSON.stringify({ type: 'poke', head: 6 }) });
    socket.onmessage?.({ data: 'garbage' });
    socket.onmessage?.({ data: JSON.stringify({ type: 'evil' }) });
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sync).toHaveBeenCalledTimes(1);
    t.controller.stop();
  });

  it('reconnects a dropped socket with backoff and catches up', async () => {
    const t = setup();
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    t.sockets[0]!.onopen?.({});
    t.sync.mockClear();
    t.sockets[0]!.onclose?.({});
    expect(t.controller.current.live).toBe(false);
    await vi.advanceTimersByTimeAsync(749);
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sync).toHaveBeenCalledTimes(1);
    t.controller.stop();
  });

  it('reacts to the browser going offline and online', async () => {
    const t = setup();
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    t.setOnline(false);
    window.dispatchEvent(new Event('offline'));
    expect(t.controller.current).toMatchObject({ state: 'offline', networkOnline: false, live: false });
    t.sync.mockClear();
    t.setOnline(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sync).toHaveBeenCalledTimes(1);
    expect(t.controller.current.state).toBe('idle');
    t.controller.stop();
  });

  it('announces changes to other tabs and refreshes pending counts from them', async () => {
    const t = setup();
    const seen: unknown[] = [];
    t.channel.subscribe((m) => seen.push(m));
    t.sync.mockResolvedValue({ ...OK, changed: true });
    t.controller.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toContainEqual({ type: 'changed', source: 'tab-1' });
    t.setPending(3);
    t.channel.post({ type: 'changed', source: 'tab-2' });
    await vi.advanceTimersByTimeAsync(1);
    expect(t.controller.current.pending).toBe(3);
    t.controller.stop();
  });

  it('locks on 401: closes the socket and stops retrying until the key changes', async () => {
    const t = setup();
    t.sync.mockRejectedValue(new SyncHttpError(401, 'a key is needed'));
    t.controller.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(t.controller.current).toMatchObject({ state: 'locked', nextRetryAt: null, live: false });
    expect(t.sockets.every((s) => s.closed)).toBe(true);
    expect(t.registerBackgroundSync).not.toHaveBeenCalled();
    const [calls, sockets] = [t.sync.mock.calls.length, t.sockets.length];
    await t.controller.notifyLocalWrite();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(t.sync).toHaveBeenCalledTimes(calls);
    expect(t.sockets).toHaveLength(sockets);

    t.sync.mockResolvedValue(OK);
    t.controller.keyChanged();
    await vi.advanceTimersByTimeAsync(50);
    expect(t.controller.current.state).toBe('idle');
    expect(t.sockets).toHaveLength(sockets + 1);
    t.controller.stop();
  });

  it('a key that arrives while a refused sync is still running is tried right after it', async () => {
    const t = setup();
    let refuse!: (err: Error) => void;
    t.sync.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
    t.controller.start();
    await vi.advanceTimersByTimeAsync(20);
    t.controller.keyChanged();
    await vi.advanceTimersByTimeAsync(20);
    refuse(new SyncHttpError(401, 'old key'));
    await vi.advanceTimersByTimeAsync(20);
    expect(t.sync).toHaveBeenCalledTimes(2);
    expect(t.controller.current.state).toBe('idle');
    t.controller.stop();
  });
});
