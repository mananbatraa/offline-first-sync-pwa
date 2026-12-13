import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { E2E_ADMIN_TOKEN } from '../playwright.config.ts';
import { addTask, expect, expectSynced, openApp, renameTask, serverDocs, task, test } from './fixtures.ts';

async function device(browser: Browser, space: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await openApp(page, space);
  return page;
}

/** Fold the whole log of `space` into its snapshot. */
async function compact(request: APIRequestContext, space: string): Promise<number> {
  const res = await request.post(`/api/admin/compact?space=${space}&retain=0`, {
    headers: { authorization: `Bearer ${E2E_ADMIN_TOKEN}` },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { folded: number }).folded;
}

test('a new device bootstraps from the compacted snapshot', async ({ browser, space, request }) => {
  const laptop = await device(browser, space);
  for (const title of ['Alpha', 'Beta', 'Gamma']) await addTask(laptop, title);
  await task(laptop, 'Beta').getByTestId('task-done').check();
  // The checkbox is optimistic: wait until the write has reached the server.
  await expect.poll(async () => (await serverDocs(request, space)).find((d) => d.title === 'Beta')?.done).toBe(true);
  expect(await compact(request, space)).toBe(4);

  const phone = await device(browser, space);
  for (const title of ['Alpha', 'Beta', 'Gamma']) await expect(task(phone, title)).toBeVisible();
  await expect(task(phone, 'Beta').getByTestId('task-done')).toBeChecked();
  await expect(phone.getByTestId('conflict')).toHaveCount(0);
  const metrics = await (await request.get('/metrics')).text();
  expect(Number(/^ofs_snapshot_docs_served_total (\d+)$/m.exec(metrics)?.[1])).toBeGreaterThanOrEqual(3);

  // Live sync keeps working in both directions after the bootstrap.
  await renameTask(phone, 'Gamma', 'Gamma (phone)');
  await expect(task(laptop, 'Gamma (phone)')).toBeVisible();
  await addTask(laptop, 'Delta');
  await expect(task(phone, 'Delta')).toBeVisible();
});

test('a device offline across a compaction keeps its edits and converges', async ({ browser, space, request }) => {
  const laptop = await device(browser, space);
  const phone = await device(browser, space);
  await addTask(laptop, 'Shared');
  await expect(task(phone, 'Shared')).toBeVisible();

  await phone.context().setOffline(true);
  await expect(phone.getByTestId('sync-status')).toHaveAttribute('data-state', 'offline');
  await addTask(phone, 'Written offline');
  await task(phone, 'Shared').getByTestId('task-priority').selectOption('high');
  await task(laptop, 'Shared').getByTestId('task-done').check();
  await addTask(laptop, 'From laptop');
  await expectSynced(laptop);
  expect(await compact(request, space)).toBeGreaterThan(0);

  await phone.context().setOffline(false);
  await expectSynced(phone);
  for (const page of [phone, laptop]) {
    await expect(task(page, 'Written offline')).toBeVisible();
    await expect(task(page, 'From laptop')).toBeVisible();
    await expect(task(page, 'Shared').getByTestId('task-done')).toBeChecked();
    await expect(task(page, 'Shared').getByTestId('task-priority')).toHaveValue('high');
  }
  const docs = await serverDocs(request, space);
  expect(docs.map((d) => d.title).sort()).toEqual(['From laptop', 'Shared', 'Written offline']);
});
