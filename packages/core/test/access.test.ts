import { describe, expect, it } from 'vitest';
import { checkKeyLabel, parseAccessResponse, parseKeysResponse, roleAtLeast, ROLES } from '../src/index.ts';
import { createKeySchema } from '../src/validation.ts';

describe('roles', () => {
  it('each role includes the ones below it', () => {
    const table = ROLES.map((r) => ROLES.map((needed) => roleAtLeast(r, needed)));
    expect(table).toEqual([
      [true, false, false],
      [true, true, false],
      [true, true, true],
    ]);
  });
});

describe('key requests', () => {
  const key = `ofsk_${'a'.repeat(43)}`;
  it('accepts a key request and fills in defaults', () => {
    expect(createKeySchema.parse({ role: 'viewer' })).toEqual({ space: 'default', role: 'viewer', label: '' });
    expect(createKeySchema.parse({ space: 'team', role: 'owner', label: 'Anna', key }).key).toBe(key);
  });
  it.each([
    [{ role: 'admin' }],
    [{ role: 'viewer', key: 'short' }],
    [{ role: 'viewer', key: `${key}a` }],
    [{ role: 'viewer', label: ' padded' }],
    [{ role: 'viewer', label: 'x'.repeat(41) }],
    [{ role: 'viewer', space: 'Not Valid' }],
    [{ role: 'viewer', extra: 1 }],
  ])('refuses %j', (body) => expect(createKeySchema.safeParse(body).success).toBe(false));
  it('refuses control characters in labels', () => expect(checkKeyLabel('a\u0007b')).toMatch(/control/));
});

describe('response parsers', () => {
  it('parses access and rejects contradictions', () => {
    expect(parseAccessResponse({ space: 's', private: false, role: null })).toEqual({
      space: 's',
      private: false,
      role: null,
    });
    expect(parseAccessResponse({ space: 's', private: true, role: 'viewer' })?.role).toBe('viewer');
    for (const bad of [
      null,
      [],
      { space: 's', private: true, role: null },
      { space: 's', private: false, role: 'owner' },
      { space: 's', private: true, role: 'root' },
    ])
      expect(parseAccessResponse(bad)).toBeNull();
  });
  it('drops malformed keys from the list', () => {
    const good = { id: 'k1', role: 'owner', label: '', createdAt: 5 };
    const res = parseKeysResponse({
      space: 's',
      current: 'k1',
      keys: [good, null, { ...good, role: 'x' }, { ...good, createdAt: 'now' }],
    });
    expect(res).toEqual({ space: 's', current: 'k1', keys: [good] });
    expect(parseKeysResponse({ space: 's', keys: [] })).toBeNull();
  });
});
