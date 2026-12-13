import { addTask, expect, expectSynced, openApp, serverDocs, task, test, waitForServiceWorker } from './fixtures.ts';

test('the app shell loads with no network and offline edits sync when it returns', async ({
  page,
  context,
  space,
  request,
}) => {
  await openApp(page, space);
  await waitForServiceWorker(page);
  await addTask(page, 'Pack charger');
  await expectSynced(page);

  await context.setOffline(true);
  await page.reload();
  // Served from the service worker's precache; the task comes from IndexedDB.
  await expect(task(page, 'Pack charger')).toBeVisible();
  await expect(page.getByTestId('sync-status')).toHaveAttribute('data-state', 'offline');
  await expect(page.getByRole('status')).toContainText('No network connection');

  await addTask(page, 'Print boarding pass');
  await task(page, 'Pack charger').getByTestId('task-done').check();
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '2');
  expect(await serverDocs(request, space)).toHaveLength(1);

  await context.setOffline(false);
  await expectSynced(page);
  const docs = await serverDocs(request, space);
  expect(docs).toHaveLength(2);
  expect(docs).toContainEqual(expect.objectContaining({ title: 'Pack charger', done: true }));
  expect(docs).toContainEqual(expect.objectContaining({ title: 'Print boarding pass', done: false }));
});

test('"Work offline" pauses syncing and resumes it', async ({ page, space, request }) => {
  await openApp(page, space);
  await page.getByTestId('offline-toggle').check();
  await expect(page.getByTestId('sync-status')).toHaveAttribute('data-state', 'offline');
  await addTask(page, 'Draft only');
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '1');
  expect(await serverDocs(request, space)).toHaveLength(0);

  // The setting survives a reload.
  await page.reload();
  await expect(page.getByTestId('offline-toggle')).toBeChecked();
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '1');

  await page.getByTestId('offline-toggle').uncheck();
  await expectSynced(page);
  expect(await serverDocs(request, space)).toEqual([expect.objectContaining({ title: 'Draft only' })]);
});

test('background sync: the service worker pushes the outbox on its own', async ({ page, space, request }) => {
  await openApp(page, space);
  await waitForServiceWorker(page);
  // The page itself will not sync while "Work offline" is on...
  await page.getByTestId('offline-toggle').check();
  await addTask(page, 'Sent by the service worker');
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '1');

  // ...so fire the Background Sync event the page registered, as the browser
  // does when connectivity returns (DevTools protocol, like DevTools' button).
  const cdp = await page.context().newCDPSession(page);
  const registrations = new Promise<{ registrationId: string; scopeURL: string }[]>((resolve) =>
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => resolve(e.registrations)),
  );
  await cdp.send('ServiceWorker.enable');
  const [reg] = await registrations;
  await cdp.send('ServiceWorker.dispatchSyncEvent', {
    origin: new URL(page.url()).origin,
    registrationId: reg!.registrationId,
    tag: `ofs-sync:${space}`,
    lastChance: false,
  });

  await expect
    .poll(() => serverDocs(request, space))
    .toEqual([expect.objectContaining({ title: 'Sent by the service worker' })]);
  // The service worker tells open tabs, which re-read IndexedDB.
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '0');
});
