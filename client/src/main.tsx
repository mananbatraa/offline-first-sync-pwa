import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { spaceFromUrl } from './lib/names.ts';
import { createRuntime } from './runtime.ts';
import './styles.css';

async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch (err) {
    console.warn('service worker registration failed', err);
  }
}

const root = createRoot(document.getElementById('root')!);
createRuntime(spaceFromUrl(location.href))
  .then((rt) => {
    root.render(
      <StrictMode>
        <App rt={rt} />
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
