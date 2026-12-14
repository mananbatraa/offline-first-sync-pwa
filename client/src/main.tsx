import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { spaceFromUrl } from './lib/names.ts';
import { UpdateStore } from './lib/sw-update.ts';
import { createRuntime } from './runtime.ts';
import './styles.css';

/** How often an open tab asks the server for a new version (it also checks when shown again). */
const UPDATE_CHECK_MS = 30 * 60 * 1000;

const updates = new UpdateStore();

async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const watcher = updates.attach({
      container: navigator.serviceWorker,
      registration,
      reload: () => location.reload(),
    });
    setInterval(() => void watcher.check(), UPDATE_CHECK_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void watcher.check();
    });
  } catch (err) {
    console.warn('service worker registration failed', err);
  }
}

const root = createRoot(document.getElementById('root')!);
createRuntime(spaceFromUrl(location.href))
  .then((rt) => {
    root.render(
      <StrictMode>
        <App rt={rt} updates={updates} />
      </StrictMode>,
    );
    void registerServiceWorker();
  })
  .catch((err: unknown) => {
    console.error(err);
    root.render(
      <p className="fatal">
        This app needs IndexedDB, which is unavailable here (private browsing can disable it).{' '}
        {err instanceof Error ? err.message : ''}
      </p>,
    );
  });
