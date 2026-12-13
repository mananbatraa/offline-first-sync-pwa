import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { SqliteStore } from './store.ts';

const config = loadConfig();
if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true });
const store = new SqliteStore(config.dbPath);
const app = createApp(config, store);
const addr = await app.listen();
console.log(
  `sync server listening on http://${addr.address}:${addr.port} (db ${config.dbPath}${
    config.staticDir ? `, serving ${config.staticDir}` : ''
  })`,
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await app.close();
  store.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
