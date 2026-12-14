import type { Browser, Page } from '@playwright/test';
import { addTask, expect, expectSynced, openApp, renameTask, serverDocs, task, test } from './fixtures.ts';

/** A "device" is a separate browser context: its own IndexedDB, replica id and network. */
async function device(browser: Browser, space: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await openApp(page, space);
  return page;
}

test('changes appear live on another device', async ({ browser, space }) => {
  const laptop = await device(browser, space);
  const phone = await device(browser, space);
  await expect(laptop.getByTestId('replica')).not.toHaveText((await phone.getByTestId('replica').textContent())!);

  await addTask(laptop, 'Book flights');
  await expect(task(phone, 'Book flights')).toBeVisible(); // pushed via the WebSocket poke, no reload
  await task(phone, 'Book flights').getByTestId('task-done').check();
  await expect(task(laptop, 'Book flights').getByTestId('task-done')).toBeChecked();
  await task(laptop, 'Book flights').getByTestId('task-delete').click();
  await expect(task(phone, 'Book flights')).toHaveCount(0);
  await phone.getByTestId('filter-trash').click();
  await expect(task(phone, 'Book flights')).toBeVisible();
});

test('concurrent offline edits merge per field and the overwritten value is recoverable', async ({
  browser,
  space,
  request,
}) => {
  const laptop = await device(browser, space);
  const phone = await device(browser, space);
  await addTask(laptop, 'Milk');
  await expect(task(phone, 'Milk')).toBeVisible();
  await phone.getByTestId('device-rename').click();
  await phone.getByTestId('device-name-input').fill('Phone');
  await phone.getByTestId('device-name-input').press('Enter');
  await expect(phone.getByTestId('device-name')).toHaveText('Phone');
  await expectSynced(phone);

  await laptop.context().setOffline(true);
  await phone.context().setOffline(true);
  await expect(laptop.getByTestId('sync-status')).toHaveAttribute('data-state', 'offline');
  await expect(phone.getByTestId('sync-status')).toHaveAttribute('data-state', 'offline');

  // Both rename (same field), and each also changes a different field.
  await renameTask(laptop, 'Milk', 'Oat milk');
  await task(laptop, 'Oat milk').getByTestId('task-priority').selectOption('high');
  await renameTask(phone, 'Milk', 'Soy milk'); // later, so it wins
  await task(phone, 'Soy milk').getByTestId('task-done').check();

  await laptop.context().setOffline(false);
  await expectSynced(laptop);
  await phone.context().setOffline(false);
  await expectSynced(phone);

  for (const page of [laptop, phone]) {
    const t = task(page, 'Soy milk');
    await expect(t).toBeVisible();
    await expect(t.getByTestId('task-done')).toBeChecked();
    await expect(t.getByTestId('task-priority')).toHaveValue('high');
  }
  expect(await serverDocs(request, space)).toEqual([
    expect.objectContaining({ title: 'Soy milk', done: true, priority: 'high' }),
  ]);

  // The laptop's title lost: it is listed as a conflict and can be restored.
  const conflict = laptop.getByTestId('conflict');
  await expect(conflict).toContainText('kept “Soy milk” from Phone');
  await expect(conflict).toContainText('overwrote “Oat milk” from this device');
  await conflict.getByTestId('conflict-restore').click();
  await expect(task(phone, 'Oat milk')).toBeVisible();
  await expect(laptop.getByTestId('conflict')).toHaveCount(0);
});

test('tabs of one device share data instantly, even offline', async ({ context, space }) => {
  const tab1 = await context.newPage();
  const tab2 = await context.newPage();
  await openApp(tab1, space);
  await openApp(tab2, space);
  await expect(tab1.getByTestId('replica')).toHaveText((await tab2.getByTestId('replica').textContent())!);

  await context.setOffline(true);
  await addTask(tab1, 'Shared through IndexedDB');
  await expect(task(tab2, 'Shared through IndexedDB')).toBeVisible();
  await expect(tab2.getByTestId('pending-count')).toHaveAttribute('data-count', '1');

  await context.setOffline(false);
  await expectSynced(tab1);
  await expectSynced(tab2);
});
