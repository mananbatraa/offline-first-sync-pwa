import { describe, expect, it } from 'vitest';
import { MAX_DEVICES_LISTED, parseDevicesResponse, type DevicePresence } from '../src/protocol.ts';

const device = (overrides: Partial<Record<keyof DevicePresence, unknown>> = {}) => ({
  replica: 'abc123',
  firstSeenAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_100_000,
  cursor: 12,
  pending: 3,
  needsSnapshot: false,
  pushed: 7,
  online: true,
  ...overrides,
});

const response = (devices: unknown[]) => ({ space: 'default', head: 15, serverTime: 1_700_000_200_000, devices });

describe('parseDevicesResponse', () => {
  it('accepts a well-formed response', () => {
    expect(parseDevicesResponse(response([device()]))).toEqual(response([device()]));
  });

  it('drops extra keys', () => {
    const parsed = parseDevicesResponse({ ...response([{ ...device(), userAgent: 'x' }]), extra: true });
    expect(parsed).toEqual(response([device()]));
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['an array', []],
    ['a bad space', { ...response([]), space: '../x' }],
    ['a negative head', { ...response([]), head: -1 }],
    ['a missing serverTime', { space: 'default', head: 0, devices: [] }],
    ['devices not a list', { ...response([]), devices: {} }],
  ])('rejects %s', (_name, data) => {
    expect(parseDevicesResponse(data)).toBeNull();
  });

  it.each<[string, Partial<Record<keyof DevicePresence, unknown>>]>([
    ['empty replica', { replica: '' }],
    ['long replica', { replica: 'x'.repeat(65) }],
    ['fractional cursor', { cursor: 1.5 }],
    ['negative pending', { pending: -1 }],
    ['string time', { lastSeenAt: '2026-12-14' }],
    ['non-boolean online', { online: 1 }],
    ['missing needsSnapshot', { needsSnapshot: undefined }],
  ])('drops a device entry with %s and keeps the rest', (_name, overrides) => {
    const parsed = parseDevicesResponse(response([device(overrides), device({ replica: 'ok' })]));
    expect(parsed?.devices.map((d) => d.replica)).toEqual(['ok']);
  });

  it(`keeps at most ${MAX_DEVICES_LISTED} devices`, () => {
    const many = Array.from({ length: MAX_DEVICES_LISTED + 5 }, (_, i) => device({ replica: `r${i}` }));
    expect(parseDevicesResponse(response(many))?.devices).toHaveLength(MAX_DEVICES_LISTED);
  });
});
