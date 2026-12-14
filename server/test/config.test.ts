import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('has sensible defaults', () => {
    expect(loadConfig({})).toEqual({
      host: '127.0.0.1',
      port: 8787,
      dbPath: 'data/sync.db',
      staticDir: '',
      maxBodyBytes: 2 * 1024 * 1024,
      maxClockSkewMs: 300_000,
      heartbeatMs: 30_000,
      logRequests: false,
      compactIntervalMs: 300_000,
      compactRetainOps: 10_000,
      compactMinOps: 1_000,
      compactDeviceWindowMs: 604_800_000,
      adminToken: '',
      presenceFlushMs: 5000,
    });
  });

  it('parses overrides', () => {
    const c = loadConfig({
      PORT: '9000',
      HOST: '0.0.0.0',
      DB_PATH: ':memory:',
      LOG_REQUESTS: 'yes',
      MAX_CLOCK_SKEW_MS: '0',
      PRESENCE_FLUSH_MS: '0',
    });
    expect(c).toMatchObject({
      port: 9000,
      host: '0.0.0.0',
      dbPath: ':memory:',
      logRequests: true,
      maxClockSkewMs: 0,
      presenceFlushMs: 0,
    });
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['MAX_BODY_BYTES', '10'],
    ['LOG_REQUESTS', 'maybe'],
    ['COMPACT_MIN_OPS', '0'],
    ['COMPACT_INTERVAL_MS', '-1'],
    ['ADMIN_TOKEN', 'short'],
    ['PRESENCE_FLUSH_MS', '-5'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
  });
});
