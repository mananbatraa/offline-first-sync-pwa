export interface Config {
  readonly host: string;
  readonly port: number;
  /** SQLite file, or `:memory:` for a throwaway log. */
  readonly dbPath: string;
  /** Built client to serve (empty: API only). */
  readonly staticDir: string;
  readonly maxBodyBytes: number;
  readonly maxClockSkewMs: number;
  /** WebSocket heartbeat interval; dead sockets are dropped after one missed pong. */
  readonly heartbeatMs: number;
  readonly logRequests: boolean;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function bool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${name} must be a boolean, got ${JSON.stringify(env[name])}`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    host: env.HOST || '127.0.0.1',
    port: int(env, 'PORT', 8787, 0, 65535),
    dbPath: env.DB_PATH || 'data/sync.db',
    staticDir: env.STATIC_DIR ?? '',
    maxBodyBytes: int(env, 'MAX_BODY_BYTES', 2 * 1024 * 1024, 1024, 64 * 1024 * 1024),
    maxClockSkewMs: int(env, 'MAX_CLOCK_SKEW_MS', 5 * 60 * 1000, 0, 7 * 24 * 3600 * 1000),
    heartbeatMs: int(env, 'WS_HEARTBEAT_MS', 30_000, 100, 600_000),
    logRequests: bool(env, 'LOG_REQUESTS', false),
  };
}
