/**
 * Service worker update flow.
 *
 * A new deploy installs its service worker in the background, but the new
 * worker waits instead of taking over the open tabs: swapping the code under a
 * running page (and the precache it reads from) mid-session is how PWAs end up
 * with a page from version N talking to a worker or IndexedDB schema from N+1.
 * Instead the page shows "a new version is available"; the user picks the
 * moment, the page asks the waiting worker to activate (`SKIP_WAITING`), and
 * reloads once it controls the page. Nothing is lost by reloading: unsent
 * writes live in the IndexedDB outbox, not in memory.
 *
 * The first install is different: there is no old version to protect, so the
 * worker activates right away and claims the page (see `sw.ts`).
 */

/** The parts of `ServiceWorker` this module uses. */
export interface WorkerLike {
  readonly state: string;
  postMessage(message: unknown): void;
  addEventListener(type: 'statechange', listener: () => void): void;
}

/** The parts of `ServiceWorkerRegistration` this module uses. */
export interface RegistrationLike {
  readonly waiting: WorkerLike | null;
  readonly installing: WorkerLike | null;
  update(): Promise<unknown>;
  addEventListener(type: 'updatefound', listener: () => void): void;
}

/** The parts of `ServiceWorkerContainer` this module uses. */
export interface ContainerLike {
  readonly controller: unknown;
  addEventListener(type: 'controllerchange', listener: () => void): void;
}

export type UpdateState =
  /** Running the current version (or no service worker at all). */
  | 'current'
  /** A new version is installed and waiting for the user. */
  | 'available'
  /** The user asked for it; waiting for the new worker to take over. */
  | 'activating';

export interface UpdateWatcherOptions {
  readonly container: ContainerLike;
  readonly registration: RegistrationLike;
  /** Reloads the page (location.reload in the browser). */
  readonly reload: () => void;
  readonly onChange: (state: UpdateState) => void;
}

export const SKIP_WAITING = { type: 'SKIP_WAITING' } as const;

export class UpdateWatcher {
  private state: UpdateState = 'current';
  private waiting: WorkerLike | null = null;
  private reloading = false;
  /**
   * Whether a worker controls this page. A page opened before any worker was
   * installed becomes controlled when the first one claims it; only after that
   * is a newly installed worker an update.
   */
  private controlled: boolean;

  constructor(private readonly opts: UpdateWatcherOptions) {
    const { registration, container } = opts;
    this.controlled = container.controller != null;
    // A worker that finished installing before this page loaded (e.g. the
    // update was found in another tab) is already waiting.
    if (registration.waiting && this.controlled) this.offer(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (worker) this.track(worker);
    });
    if (registration.installing) this.track(registration.installing);
    container.addEventListener('controllerchange', () => this.onControllerChange());
  }

  get current(): UpdateState {
    return this.state;
  }

  /** Ask the server for a newer service worker (the browser also checks on navigation). */
  async check(): Promise<void> {
    try {
      await this.opts.registration.update();
    } catch {
      // Offline or the server is down: the next check will try again.
    }
  }

  /** Activate the waiting version and reload into it. */
  apply(): void {
    const worker = this.waiting ?? this.opts.registration.waiting;
    if (!worker) {
      // Another tab already activated it; this page just needs the new code.
      this.reloadOnce();
      return;
    }
    this.set('activating');
    worker.postMessage(SKIP_WAITING);
  }

  private track(worker: WorkerLike): void {
    const check = () => {
      // With no controller this is the first install, which activates itself.
      if (worker.state === 'installed' && this.isControlled()) this.offer(worker);
    };
    worker.addEventListener('statechange', check);
    check();
  }

  private isControlled(): boolean {
    return this.controlled || this.opts.container.controller != null;
  }

  private offer(worker: WorkerLike): void {
    this.waiting = worker;
    if (this.state === 'current') this.set('available');
  }

  private onControllerChange(): void {
    if (!this.controlled) {
      this.controlled = true; // the first install claiming the page
      return;
    }
    if (this.state === 'activating') {
      this.reloadOnce();
      return;
    }
    // Another tab applied the update. This page still runs the old code, so keep
    // offering a reload rather than reloading under the user (they may be typing).
    this.waiting = null;
    this.set('available');
  }

  private reloadOnce(): void {
    if (this.reloading) return;
    this.reloading = true;
    this.opts.reload();
  }

  private set(state: UpdateState): void {
    if (state === this.state) return;
    this.state = state;
    this.opts.onChange(state);
  }
}

/**
 * Holds the update state for React (`useSyncExternalStore`). The service worker
 * is registered after the first render, so the watcher is attached later.
 */
export class UpdateStore {
  private watcher: UpdateWatcher | null = null;
  private state: UpdateState = 'current';
  private readonly listeners = new Set<() => void>();

  attach(options: Omit<UpdateWatcherOptions, 'onChange'>): UpdateWatcher {
    this.watcher = new UpdateWatcher({ ...options, onChange: (state) => this.set(state) });
    this.set(this.watcher.current);
    return this.watcher;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): UpdateState => this.state;

  apply(): void {
    this.watcher?.apply();
  }

  private set(state: UpdateState): void {
    if (state === this.state) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
