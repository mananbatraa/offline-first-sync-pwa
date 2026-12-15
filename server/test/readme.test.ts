import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';

/**
 * Keeps the README honest: every environment variable the server reads is in
 * the configuration table with its real default, and every route it serves is
 * in the HTTP API table.
 */
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const configSource = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8');
const appSource = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8');
const hubSource = readFileSync(new URL('../src/hub.ts', import.meta.url), 'utf8');

function section(title: string): string {
  const start = readme.indexOf(`### ${title}\n`);
  expect(start, `README section "${title}"`).toBeGreaterThanOrEqual(0);
  const end = readme.indexOf('\n#', start + 4);
  return readme.slice(start, end === -1 ? undefined : end);
}

/** `| \`NAME\` | default | meaning |` rows of the configuration table. */
const documented = new Map(
  [...section('Configuration').matchAll(/^\| `([A-Z_]+)` +\| ([^|]+?) +\|/gm)].map((m) => [m[1]!, m[2]!]),
);

const readVars = [
  ...new Set([
    ...[...configSource.matchAll(/\b(?:int|bool)\(env, '([A-Z_]+)'/g)].map((m) => m[1]!),
    ...[...configSource.matchAll(/\benv(?:\.|\[')([A-Z_]+)/g)].map((m) => m[1]!),
  ]),
].sort();

describe('README configuration table', () => {
  it('finds the variables (guards the regexes)', () => {
    expect(readVars).toEqual(expect.arrayContaining(['PORT', 'ADMIN_TOKEN', 'PRESENCE_FLUSH_MS']));
    expect(documented.size).toBeGreaterThanOrEqual(readVars.length);
  });

  it.each(readVars)('documents %s', (name) => {
    expect(documented.has(name), `${name} missing from the README configuration table`).toBe(true);
  });

  it.each([...documented.keys()])('%s: the documented default is the real one', (name) => {
    expect(readVars).toContain(name);
    const raw = documented.get(name)!;
    const value = raw === '(empty)' ? '' : raw.replace(/^`|`$/g, '');
    expect(loadConfig({ [name]: value })).toEqual(loadConfig({}));
  });
});

describe('README HTTP API table', () => {
  const api = section('HTTP API');
  const routes = [
    ...[...appSource.matchAll(/path === '(\/[^']*)'/g)].map((m) => m[1]!),
    ...[...hubSource.matchAll(/url\.pathname !== '(\/[^']*)'/g)].map((m) => m[1]!),
  ];

  it('finds the routes (guards the regexes)', () => {
    expect(routes).toEqual(expect.arrayContaining(['/api/sync', '/api/devices', '/healthz', '/ws']));
  });

  it.each(routes)('documents %s', (route) => {
    expect(api).toMatch(new RegExp(`\`(GET|POST|DELETE) ${route.replace(/[/.]/g, '\\$&')}[?\`]`));
  });
});

describe('README run command', () => {
  const rootPackage = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    scripts: Record<string, string>;
  };

  it('npm start runs the server from the repository root, where the documented paths resolve', () => {
    // `STATIC_DIR=client/dist npm start` is relative to the root; a workspace
    // script would run in server/ and serve 404s for the app.
    expect(readme).toContain('STATIC_DIR=client/dist npm start');
    const start = rootPackage.scripts.start!;
    expect(start).not.toMatch(/--workspace|\bcd\b/);
    expect(start).toContain('server/dist/main.js');
  });
});
