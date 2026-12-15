import { chromium } from 'playwright';
const base = `${process.env.BASE_URL ?? 'http://127.0.0.1:8787'}/?space=demo-${Date.now().toString(36)}`;
const browser = await chromium.launch();
const mk = async () => {
  const c = await browser.newContext({ viewport: { width: 720, height: 620 }, deviceScaleFactor: 2 });
  const p = await c.newPage();
  await p.goto(base);
  return p;
};
const a = await mk();
const b = await mk();
const add = async (p, t, prio = 'normal') => {
  await p.getByTestId('new-task-input').fill(t);
  await p.getByTestId('new-task-priority').selectOption(prio);
  await p.getByTestId('new-task-input').press('Enter');
};
const nameDevice = async (p, name) => {
  await p.getByTestId('device-rename').click();
  await p.getByTestId('device-name-input').fill(name);
  await p.getByTestId('device-name-input').press('Enter');
  await p.getByTestId('device-name').waitFor();
};
await nameDevice(a, 'Laptop');
await nameDevice(b, 'Phone');
await add(a, 'Book train tickets', 'high');
await add(a, 'Buy milk');
await add(a, 'Water the plants', 'low');
await b.locator('[data-title="Water the plants"]').waitFor();
await a.context().setOffline(true);
await b.context().setOffline(true);
const ren = async (p, from, to) => {
  const i = p.locator(`[data-title="${from}"] [data-testid=task-title]`);
  await i.fill(to);
  await i.press('Enter');
};
await ren(a, 'Buy milk', 'Buy oat milk');
await a.locator('[data-title="Book train tickets"] [data-testid=task-done]').check();
await add(a, 'Pack for the weekend');
await a.waitForTimeout(50);
await ren(b, 'Buy milk', 'Buy soy milk');
await a.screenshot({ path: 'docs/offline.png' });
await a.context().setOffline(false);
await b.context().setOffline(false);
await a.getByTestId('conflict').waitFor();
await a.waitForTimeout(300);
await a.screenshot({ path: 'docs/conflict.png' });
// Devices panel: the phone drops offline again and misses one new task.
await b.locator('[data-testid=pending-count][data-count="0"]').waitFor({ state: 'attached' });
await b.context().setOffline(true);
await add(a, 'Call the plumber');
await a.getByTestId('conflicts-clear').click();
await a.locator('[data-testid=devices] summary').click();
await a.locator('[data-testid=device-row]').nth(1).waitFor();
await a.locator('[data-testid=device-row][data-pending="1"]').waitFor();
await a.waitForTimeout(300);
await a.screenshot({ path: 'docs/devices.png' });
await browser.close();
