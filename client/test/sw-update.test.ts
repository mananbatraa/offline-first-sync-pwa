import { describe, expect, it, vi } from 'vitest';
import {
  SKIP_WAITING,
  UpdateStore,
  UpdateWatcher,
  type ContainerLike,
  type RegistrationLike,
  type UpdateState,
  type WorkerLike,
} from '../src/lib/sw-update.ts';

class FakeWorker implements WorkerLike {
  state = 'installing';
  readonly messages: unknown[] = [];
  private readonly listeners: (() => void)[] = [];
  postMessage(message: unknown): void {
    this.messages.push(message);
  }
  addEventListener(_type: 'statechange', listener: () => void): void {
    this.listeners.push(listener);
  }
  setState(state: string): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}

class FakeRegistration implements RegistrationLike {
  waiting: FakeWorker | null = null;
  installing: FakeWorker | null = null;
  update = vi.fn(async () => undefined);
  private readonly listeners: (() => void)[] = [];
  addEventListener(_type: 'updatefound', listener: () => void): void {
    this.listeners.push(listener);
  }
  /** The browser found a new script and started installing it. */
  found(): FakeWorker {
    const worker = new FakeWorker();
    this.installing = worker;
    for (const l of this.listeners) l();
    return worker;
  }
  /** Installation finished; with an active worker it now waits. */
  installed(worker: FakeWorker): void {
    this.installing = null;
    this.waiting = worker;
    worker.setState('installed');
  }
}

class FakeContainer implements ContainerLike {
  private readonly listeners: (() => void)[] = [];
  constructor(public controller: unknown) {}
  addEventListener(_type: 'controllerchange', listener: () => void): void {
    this.listeners.push(listener);
  }
  changeController(next: unknown): void {
    this.controller = next;
    for (const l of this.listeners) l();
  }
}

function setup({ controlled = true } = {}) {
  const container = new FakeContainer(controlled ? new FakeWorker() : null);
  const registration = new FakeRegistration();
  const reload = vi.fn();
  const states: UpdateState[] = [];
  const make = () => new UpdateWatcher({ container, registration, reload, onChange: (s) => states.push(s) });
  return { container, registration, reload, states, make };
}

describe('UpdateWatcher', () => {
  it('starts current when there is no update', () => {
    const { make, states } = setup();
    expect(make().current).toBe('current');
    expect(states).toEqual([]);
  });

  it('offers a version that finishes installing while the page is open', () => {
    const { make, registration, states } = setup();
    const watcher = make();
    const worker = registration.found();
    expect(watcher.current).toBe('current');
    registration.installed(worker);
    expect(watcher.current).toBe('available');
    expect(states).toEqual(['available']);
  });

  it('offers a version that was already waiting when the page loaded', () => {
    const { make, registration } = setup();
    registration.waiting = new FakeWorker();
    registration.waiting.state = 'installed';
    expect(make().current).toBe('available');
  });

  it('picks up an install already in progress when the page loaded', () => {
    const { make, registration } = setup();
    const worker = new FakeWorker();
    registration.installing = worker;
    const watcher = make();
    registration.installed(worker);
    expect(watcher.current).toBe('available');
  });

  it('does not offer the first install, which activates and claims the page itself', () => {
    const { make, registration, container, reload } = setup({ controlled: false });
    const watcher = make();
    const worker = registration.found();
    worker.setState('installed');
    worker.setState('activated');
    container.changeController(worker);
    expect(watcher.current).toBe('current');
    expect(reload).not.toHaveBeenCalled();
  });

  it('offers a later version to a page that the first install claimed', () => {
    const { make, registration, container } = setup({ controlled: false });
    const watcher = make();
    container.changeController(new FakeWorker()); // first install claims the page
    const next = registration.found();
    registration.installed(next);
    expect(watcher.current).toBe('available');
  });

  it('apply asks the waiting worker to activate, then reloads once it controls the page', () => {
    const { make, registration, container, reload, states } = setup();
    const watcher = make();
    const worker = registration.found();
    registration.installed(worker);

    watcher.apply();
    expect(worker.messages).toEqual([SKIP_WAITING]);
    expect(watcher.current).toBe('activating');
    expect(reload).not.toHaveBeenCalled();

    container.changeController(worker);
    container.changeController(worker); // a duplicate event must not reload twice
    expect(reload).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['available', 'activating']);
  });

  it('keeps offering a reload when another tab applied the update', () => {
    const { make, registration, container, reload } = setup();
    const watcher = make();
    const worker = registration.found();
    registration.installed(worker);

    // The other tab's SKIP_WAITING activates the worker for every tab.
    registration.waiting = null;
    container.changeController(worker);
    expect(reload).not.toHaveBeenCalled();
    expect(watcher.current).toBe('available');

    watcher.apply();
    expect(worker.messages).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('check asks the registration for an update and swallows network errors', async () => {
    const { make, registration } = setup();
    const watcher = make();
    await watcher.check();
    registration.update.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(watcher.check()).resolves.toBeUndefined();
    expect(registration.update).toHaveBeenCalledTimes(2);
  });
});

describe('UpdateStore', () => {
  it('notifies subscribers and forwards apply to the attached watcher', () => {
    const { container, registration, reload } = setup();
    const store = new UpdateStore();
    store.apply(); // nothing attached yet: a no-op
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    expect(store.getSnapshot()).toBe('current');

    store.attach({ container, registration, reload });
    const worker = registration.found();
    registration.installed(worker);
    expect(store.getSnapshot()).toBe('available');
    expect(listener).toHaveBeenCalledTimes(1);

    store.apply();
    expect(store.getSnapshot()).toBe('activating');
    expect(worker.messages).toEqual([SKIP_WAITING]);

    unsubscribe();
    container.changeController(worker);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reports a version that was already waiting when it is attached', () => {
    const { container, registration, reload } = setup();
    registration.waiting = new FakeWorker();
    registration.waiting.state = 'installed';
    const store = new UpdateStore();
    store.attach({ container, registration, reload });
    expect(store.getSnapshot()).toBe('available');
  });
});
