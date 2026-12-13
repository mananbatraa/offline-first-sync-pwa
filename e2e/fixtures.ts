import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test';

export { expect };

/** A fresh sync space per test keeps tests independent on one server. */
export const test = base.extend<{ space: string }>({
  // eslint-disable-next-line no-empty-pattern
  space: async ({}, use, info) => {
    await use(`e2e-${info.workerIndex}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  },
});

export async function openApp(page: Page, space: string): Promise<void> {
  await page.goto(`/?space=${space}`);
  await expect(page.getByTestId('space')).toHaveText(space);
}

export async function waitForServiceWorker(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    await navigator.serviceWorker.ready;
    return navigator.serviceWorker.controller !== null;
  });
}

export async function addTask(page: Page, title: string): Promise<void> {
  await page.getByTestId('new-task-input').fill(title);
  await page.getByTestId('new-task-input').press('Enter');
  await expect(task(page, title)).toBeVisible();
}

export function task(page: Page, title: string) {
  return page.locator(`[data-testid="task"][data-title="${title}"]`);
}

export async function renameTask(page: Page, from: string, to: string): Promise<void> {
  const input = task(page, from).getByTestId('task-title');
  await input.fill(to);
  await input.press('Enter');
  await expect(task(page, to)).toBeVisible();
}

export async function expectSynced(page: Page): Promise<void> {
  await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '0');
  await expect(page.getByTestId('sync-status')).toHaveAttribute('data-state', 'idle');
}

export async function serverDocs(request: APIRequestContext, space: string) {
  const res = await request.get(`/api/docs?space=${space}&collection=tasks`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { docs: { id: string; values: Record<string, unknown> }[] };
  return body.docs.map((d) => d.values);
}
