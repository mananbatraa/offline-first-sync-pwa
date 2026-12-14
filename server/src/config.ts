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
  /** How often to compact the log (ms); 0 turns the background job off. */
  readonly compactIntervalMs: number;
  /** Newest operations per space that compaction always leaves in the log. */
  readonly compactRetainOps: number;
  /** Only compact a space once at least this many operations can be folded. */
  readonly compactMinOps: number;
  /** Devices seen within this window (ms) keep the log after their cursor; 0 turns the watermark off. */
  readonly compactDeviceWindowMs: number;
  /** Bearer token for the /api/admin/* endpoints; empty disables them. */
  readonly adminToken: string;
  /** How often device presence (last sync per device) is written; 0 writes on every sync. */
  readonly presenceFlushMs: number;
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
    compactIntervalMs: int(env, 'COMPACT_INTERVAL_MS', 5 * 60 * 1000, 0, 24 * 3600 * 1000),
    compactRetainOps: int(env, 'COMPACT_RETAIN_OPS', 10_000, 0, 100_000_000),
    compactMinOps: int(env, 'COMPACT_MIN_OPS', 1_000, 1, 100_000_000),
    compactDeviceWindowMs: int(env, 'COMPACT_DEVICE_WINDOW_MS', 7 * 24 * 3600 * 1000, 0, 365 * 24 * 3600 * 1000),
    adminToken: adminToken(env),
    presenceFlushMs: int(env, 'PRESENCE_FLUSH_MS', 5_000, 0, 3600 * 1000),
  };
}

function adminToken(env: NodeJS.ProcessEnv): string {
  const token = env.ADMIN_TOKEN ?? '';
  if (token !== '' && token.length < 16) throw new ConfigError('ADMIN_TOKEN must be at least 16 characters');
  return token;
}
