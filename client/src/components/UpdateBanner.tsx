import { useSyncExternalStore } from 'react';
import type { UpdateStore } from '../lib/sw-update.ts';

/** "A new version is available" with a Reload button (see lib/sw-update.ts). */
export function UpdateBanner({ updates }: { updates: UpdateStore }) {
  const state = useSyncExternalStore(updates.subscribe, updates.getSnapshot);
  if (state === 'current') return null;
  return (
    <div className="update-banner" role="status" data-testid="update-banner" data-state={state}>
      <span>A new version of this app is available. Your unsynced changes are kept.</span>
      <button
        type="button"
        onClick={() => updates.apply()}
        disabled={state === 'activating'}
        data-testid="update-reload"
      >
        {state === 'activating' ? 'Updating…' : 'Reload'}
      </button>
    </div>
  );
}
