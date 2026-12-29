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
await a.setViewportSize({ width: 720, height: 700 });
await a.screenshot({ path: 'docs/devices.png' });
await a.setViewportSize({ width: 720, height: 620 });
// Who wrote what: both devices add to one task's notes, then the laptop shows authors.
await b.context().setOffline(false);
const notes = async (p, title, text) => {
  const t = p.locator(`[data-title="${title}"]`);
  if ((await t.getByTestId('task-notes').count()) === 0) await t.getByTestId('task-notes-toggle').click();
  await t.getByTestId('task-notes').fill(text);
  await t.getByTestId('task-notes').blur();
};
await a.locator('[data-testid=devices] summary').click();
await notes(a, 'Call the plumber', 'Leaking tap in the kitchen. Ask for a quote first.');
await b.locator('[data-title="Call the plumber"]').waitFor();
await b.waitForTimeout(500);
await notes(b, 'Call the plumber', 'Leaking tap in the kitchen and bathroom. Ask for a quote first.');
const item = a.locator('[data-title="Call the plumber"]');
const hasNotes = async (text) => {
  const box = item.getByTestId('task-notes');
  for (let i = 0; i < 100 && (await box.inputValue()) !== text; i++) await a.waitForTimeout(50);
};
await hasNotes('Leaking tap in the kitchen and bathroom. Ask for a quote first.');
await notes(
  a,
  'Call the plumber',
  'Leaking tap in the kitchen and bathroom. Ask for a quote first. Number is on the fridge.',
);
await item.getByTestId('task-authors-toggle').click();
await a.waitForTimeout(200);
await item.screenshot({ path: 'docs/authors.png' });
// Sharing: make the space private, then invite two people.
await item.getByTestId('task-authors-toggle').click();
await a.locator('[data-testid=access] summary').click();
await a.getByTestId('make-private').click();
for (const [label, role] of [
  ['Anna', 'editor'],
  ['Parents', 'viewer'],
]) {
  await a.getByTestId('invite-label').fill(label);
  await a.getByTestId('invite-role').selectOption(role);
  await a.getByTestId('invite-create').click();
  await a.locator(`[data-testid=key-row][data-label="${label}"]`).waitFor();
}
await a.getByTestId('access').screenshot({ path: 'docs/sharing.png' });
await browser.close();
