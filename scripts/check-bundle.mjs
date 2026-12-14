#!/usr/bin/env node
// Bundle budget for the built client (run after `npm run build`).
//
// Fails when the gzipped app JavaScript or service worker grows past its budget,
// or when a server-only dependency (zod, the validation schemas) leaks into a
// browser bundle again. Budgets have ~15% headroom over the current sizes, so a
// real regression trips them but an ordinary dependency bump does not.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST = new URL('../client/dist/', import.meta.url).pathname;
const BUDGETS = { app: 92 * 1024, sw: 13 * 1024 };
// Strings only zod's runtime contains (error messages and internals).
const FORBIDDEN = ['ZodError', '$ZodType', 'too_small'];

const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
const files = {
  app: readdirSync(join(DIST, 'assets'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(DIST, 'assets', f)),
  sw: [join(DIST, 'sw.js')],
};

let failed = false;
for (const [name, paths] of Object.entries(files)) {
  let gz = 0;
  for (const path of paths) {
    const code = readFileSync(path);
    gz += gzipSync(code, { level: 9 }).length;
    const text = code.toString('utf8');
    for (const needle of FORBIDDEN) {
      if (text.includes(needle)) {
        console.error(`FAIL ${path} contains "${needle}": zod leaked into the browser bundle`);
        failed = true;
      }
    }
  }
  const ok = gz <= BUDGETS[name];
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${kib(gz)} gzip (budget ${kib(BUDGETS[name])})`);
  failed ||= !ok;
}
process.exit(failed ? 1 : 0);
