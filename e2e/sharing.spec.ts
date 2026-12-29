import type { Browser, Page } from '@playwright/test';
import { addTask, expect, expectSynced, openApp, task, test } from './fixtures.ts';

async function newDevice(browser: Browser): Promise<Page> {
  return (await browser.newContext()).newPage();
}

async function makePrivate(page: Page): Promise<void> {
  await page.getByTestId('access').locator('summary').click();
  await page.getByTestId('make-private').click();
  await expect(page.getByTestId('access')).toHaveAttribute('data-role', 'owner');
}

async function invite(page: Page, role: 'viewer' | 'editor', label: string): Promise<string> {
  await page.getByTestId('invite-label').fill(label);
  await page.getByTestId('invite-role').selectOption(role);
  await page.getByTestId('invite-create').click();
  await expect(page.locator(`[data-testid="key-row"][data-label="${label}"]`)).toBeVisible();
  return page.getByTestId('invite-link').inputValue();
}

test('a private space opens only with a link, live, and closes when the link is revoked', async ({
  browser,
  space,
  request,
}) => {
  const owner = await newDevice(browser);
  const guest = await newDevice(browser);
  await openApp(owner, space);
  await openApp(guest, space);
  await addTask(owner, 'Surprise party');
  await expect(task(guest, 'Surprise party')).toBeVisible();

  // Going private cuts off the device that was already connected, without a reload.
  await makePrivate(owner);
  await expect(guest.getByTestId('locked')).toBeVisible();
  expect((await request.get(`/api/docs?space=${space}`)).status()).toBe(401);

  // An edit made while locked out waits on the device, and is sent once it has a link.
  await addTask(guest, 'Bring cake');
  await expect(guest.getByTestId('pending-count')).toHaveAttribute('data-count', '1');
  const link = await invite(owner, 'editor', 'Guest');
  await guest.goto(link); // same page, only the fragment differs
  await expect(guest.getByTestId('locked')).toHaveCount(0);
  await expectSynced(guest);
  await expect(task(owner, 'Bring cake')).toBeVisible();
  expect(guest.url()).not.toContain('ofsk_');

  // The key is kept for the next visit, and live updates work with it.
  await openApp(guest, space);
  await expect(guest.getByTestId('access')).toHaveAttribute('data-role', 'editor');
  await addTask(owner, 'Balloons');
  await expect(task(guest, 'Balloons')).toBeVisible();

  await owner.locator('[data-testid="key-row"][data-label="Guest"]').getByTestId('key-revoke').click();
  await expect(guest.getByTestId('locked')).toBeVisible();
  await addTask(owner, 'Secret gift');
  await guest.waitForTimeout(500);
  await expect(task(guest, 'Secret gift')).toHaveCount(0);
});

test('a view-only link shows changes live but cannot edit', async ({ browser, space }) => {
  const owner = await newDevice(browser);
  await openApp(owner, space);
  await addTask(owner, 'Read the plan');
  await makePrivate(owner);
  const link = await invite(owner, 'viewer', 'Reader');

  const reader = await newDevice(browser);
  await reader.goto(link);
  await expect(reader.getByTestId('view-only')).toBeVisible();
  await expect(task(reader, 'Read the plan').getByTestId('task-done')).toBeDisabled();
  await expect(reader.getByTestId('new-task-input')).toHaveCount(0);
  await task(owner, 'Read the plan').getByTestId('task-done').check();
  await expect(task(reader, 'Read the plan').getByTestId('task-done')).toBeChecked();

  // The owner trying out the link does not lose the space.
  await owner.goto(link);
  await expect(owner.getByTestId('notice')).toContainText('kept its own');
  await expect(owner.getByTestId('access')).toHaveAttribute('data-role', 'owner');
});

test('background sync pushes to a private space with the stored key', async ({ page, space, request }) => {
  await openApp(page, space);
  await makePrivate(page);
  await page.getByTestId('own-link').click();
  const key = new URL(await page.getByTestId('invite-link').inputValue()).hash.slice('#key='.length);
  await expectSynced(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.getByTestId('offline-toggle').check(); // the page itself will not sync
  await addTask(page, 'Sent by the worker');

  const cdp = await page.context().newCDPSession(page);
  const registrationId = await new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const reg = registrations.find((r) => !r.isDeleted);
      if (reg) resolve(reg.registrationId);
    });
    void cdp.send('ServiceWorker.enable');
  });
  await cdp.send('ServiceWorker.dispatchSyncEvent', {
    origin: new URL(page.url()).origin,
    registrationId,
    tag: `ofs-sync:${space}`,
    lastChance: true,
  });
  await expect
    .poll(async () =>
      (await request.get(`/api/docs?space=${space}`, { headers: { authorization: `Bearer ${key}` } })).text(),
    )
    .toContain('Sent by the worker');
});
