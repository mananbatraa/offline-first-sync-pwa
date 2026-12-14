import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { addTask, expect, openApp, task, test, waitForServiceWorker } from './fixtures.ts';

/**
 * Deploying a new version while the app is open. These tests run their own
 * server over a copy of the build, so they can "deploy" by changing files in
 * that copy without touching the server the other tests share.
 */

interface Deployment {
  readonly url: string;
  readonly dir: string;
  stop(): Promise<void>;
}

async function deploy(port: number): Promise<Deployment> {
  const dir = await mkdtemp(join(tmpdir(), 'ofs-update-'));
  await cp('client/dist', dir, { recursive: true });
  const server: ChildProcess = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'server/dist/main.js'],
    {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: ':memory:', STATIC_DIR: dir },
      stdio: 'ignore',
    },
  );
  const url = `http://127.0.0.1:${port}`;
  let exited = false;
  server.on('exit', () => (exited = true));
  for (let i = 0; ; i++) {
    // A server left over on this port would answer the health check instead.
    if (exited) throw new Error(`update test server exited (is port ${port} in use?)`);
    try {
      if ((await fetch(`${url}/healthz`)).ok) break;
    } catch {
      // not listening yet
    }
    if (i > 100) throw new Error('update test server did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url,
    dir,
    async stop() {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Ship "build 2": index.html gains a marker and the service worker's precache
 * manifest gets the new revision for it, exactly what a real rebuild changes.
 */
async function shipNewVersion(dir: string): Promise<void> {
  const html = join(dir, 'index.html');
  await writeFile(html, (await readFile(html, 'utf8')).replace('<head>', '<head><meta name="app-build" content="2">'));
  const sw = join(dir, 'sw.js');
  const code = await readFile(sw, 'utf8');
  const next = code.replace(/"revision":"[0-9a-f]+","url":"index.html"/, '"revision":"build-2","url":"index.html"');
  expect(next).not.toBe(code);
  await writeFile(sw, next);
}

/** The build marker that only "build 2" has. */
const build2 = (page: Page) => page.locator('meta[name="app-build"][content="2"]');

async function checkForUpdate(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    await reg?.update();
  });
}

test('a new version waits for the user, then reloads every tab into it without losing unsynced writes', async ({
  browser,
  space,
  request,
}, info) => {
  const app = await deploy(4500 + info.workerIndex);
  const context = await browser.newContext({ baseURL: app.url });
  try {
    const page = await context.newPage();
    await openApp(page, space);
    await waitForServiceWorker(page);
    const other = await context.newPage();
    await openApp(other, space);
    await expect(page.getByTestId('update-banner')).toHaveCount(0);

    // An unsynced write sits in the outbox across the update.
    await page.getByTestId('offline-toggle').check();
    await addTask(page, 'Written before the update');
    await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '1');

    await shipNewVersion(app.dir);
    await checkForUpdate(page);

    // Both tabs are told; neither is reloaded under the user.
    await expect(page.getByTestId('update-banner')).toHaveAttribute('data-state', 'available');
    await expect(other.getByTestId('update-banner')).toHaveAttribute('data-state', 'available');
    await expect(build2(page)).toHaveCount(0);
    const waiting = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state);
    expect(waiting).toBe('installed');

    await other.getByTestId('new-task-input').fill('half-typed draft');

    // Reload in one tab activates the new worker and reloads that tab into build 2.
    await page.getByTestId('update-reload').click();
    await expect(build2(page)).toHaveCount(1);
    await expect(page.getByTestId('update-banner')).toHaveCount(0);
    await expect(task(page, 'Written before the update')).toBeVisible();
    await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '1');

    // The other tab keeps its draft and still offers the reload.
    await expect(other.getByTestId('update-banner')).toHaveAttribute('data-state', 'available');
    await expect(other.getByTestId('new-task-input')).toHaveValue('half-typed draft');
    await expect(build2(other)).toHaveCount(0);
    await other.getByTestId('update-reload').click();
    await expect(build2(other)).toHaveCount(1);

    // The write made before the update still syncs.
    await page.getByTestId('offline-toggle').uncheck();
    await expect(page.getByTestId('pending-count')).toHaveAttribute('data-count', '0');
    const res = await request.get(`${app.url}/api/docs?space=${space}&collection=tasks`);
    const docs = ((await res.json()) as { docs: { values: Record<string, unknown> }[] }).docs.map((d) => d.values);
    expect(docs).toEqual([expect.objectContaining({ title: 'Written before the update' })]);
  } finally {
    await context.close().finally(() => app.stop());
  }
});

test('the first visit installs without an update prompt', async ({ browser, space }, info) => {
  const app = await deploy(4600 + info.workerIndex);
  const context = await browser.newContext({ baseURL: app.url });
  try {
    const page = await context.newPage();
    await openApp(page, space);
    await waitForServiceWorker(page);
    await checkForUpdate(page);
    await page.reload();
    await waitForServiceWorker(page);
    await expect(page.getByTestId('space')).toHaveText(space);
    await expect(page.getByTestId('update-banner')).toHaveCount(0);
  } finally {
    await context.close().finally(() => app.stop());
  }
});
