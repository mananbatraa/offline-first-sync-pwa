import { describe, expect, it } from 'vitest';
import { encodeHlc } from '../src/hlc.ts';
import { MAX_OPS_PER_REQUEST, parseServerMessage, PROTOCOL_VERSION } from '../src/protocol.ts';
import { formatZodError, opSchema, serverMessageSchema, syncRequestSchema } from '../src/validation.ts';
import { deviceName, DEVICE_NAME_MAX, DEVICES, toTask, validateFields, TITLE_MAX } from '../src/schema.ts';
import type { Op } from '../src/ops.ts';

function op(seq: number, overrides: Partial<Op> = {}): Op {
  return {
    id: `dev1:${seq}`,
    replica: 'dev1',
    seq,
    hlc: encodeHlc({ wall: 1_700_000_000_000 + seq, counter: 0, node: 'dev1' }),
    collection: 'tasks',
    docId: 'task-1',
    fields: { title: 'buy milk' },
    deps: { dev1: seq - 1 },
    ...overrides,
  };
}

const req = (ops: Op[]) => ({ protocol: PROTOCOL_VERSION, replica: 'dev1', cursor: 0, ops });

describe('opSchema', () => {
  it('accepts a well-formed op', () => {
    expect(opSchema.safeParse(op(1)).success).toBe(true);
  });

  it.each<[string, Partial<Op> | Record<string, unknown>, RegExp]>([
    ['mismatched id', { id: 'dev1:9' }, /id must be/],
    ['HLC from another node', { hlc: encodeHlc({ wall: 1, counter: 0, node: 'other' }) }, /HLC node/],
    ['deps missing own previous op', { deps: {} }, /deps must include/],
    ['unknown collection', { collection: 'users' }, /unknown collection/],
    ['unknown field', { fields: { owner: 'x' } }, /unknown field/],
    ['wrong field type', { fields: { done: 'yes' } }, /done must be a boolean/],
    ['bad priority', { fields: { priority: 'urgent' } }, /priority must be one of/],
    ['too long title', { fields: { title: 'x'.repeat(TITLE_MAX + 1) } }, /at most 200/],
    ['empty fields', { fields: {} }, /at least one field/],
    ['bad doc id', { docId: '../etc' }, /invalid document id/],
    ['extra key', { extra: 1 }, /Unrecognized key/i],
    ['naming another device', { collection: DEVICES, docId: 'dev2', fields: { name: 'Phone' } }, /only name itself/],
    ['blank device name', { collection: DEVICES, docId: 'dev1', fields: { name: ' ' } }, /non-empty/],
    ['padded device name', { collection: DEVICES, docId: 'dev1', fields: { name: ' Phone' } }, /leading or trailing/],
    ['control char in device name', { collection: DEVICES, docId: 'dev1', fields: { name: 'a\nb' } }, /control/],
    [
      'too long device name',
      { collection: DEVICES, docId: 'dev1', fields: { name: 'x'.repeat(DEVICE_NAME_MAX + 1) } },
      /at most 40/,
    ],
  ])('rejects %s', (_name, overrides, message) => {
    const result = opSchema.safeParse({ ...op(2), ...overrides });
    expect(result.success).toBe(false);
    expect(formatZodError(result.error!)).toMatch(message);
  });
});

describe('device names', () => {
  it('lets a device name itself', () => {
    expect(
      opSchema.safeParse(op(2, { collection: DEVICES, docId: 'dev1', fields: { name: 'Work laptop' } })).success,
    ).toBe(true);
    // Length counts characters, not UTF-16 units.
    const emoji = '📱'.repeat(DEVICE_NAME_MAX);
    expect(validateFields(DEVICES, { name: emoji })).toEqual([]);
  });

  it('reads a valid name and ignores anything else', () => {
    expect(deviceName({ name: 'Phone' })).toBe('Phone');
    expect(deviceName({})).toBeNull();
    expect(deviceName({ name: 42 })).toBeNull();
    expect(deviceName({ name: '' })).toBeNull();
  });
});

describe('syncRequestSchema', () => {
  it('accepts an empty pull and defaults the space', () => {
    const r = syncRequestSchema.safeParse(req([]));
    expect(r.success).toBe(true);
    expect(r.data!.space).toBe('default');
    expect(syncRequestSchema.safeParse({ ...req([]), space: 'Bad Space' }).success).toBe(false);
  });

  it('leaves per-op validation to opSchema', () => {
    expect(syncRequestSchema.safeParse(req([op(1, { fields: { bogus: 1 } })])).success).toBe(true);
    expect(syncRequestSchema.safeParse(req([{ nonsense: true } as unknown as Op])).success).toBe(false);
  });

  it('requires contiguous ops in order', () => {
    expect(syncRequestSchema.safeParse(req([op(1), op(2), op(3)])).success).toBe(true);
    const gap = syncRequestSchema.safeParse(req([op(1), op(3)]));
    expect(gap.success).toBe(false);
    expect(formatZodError(gap.error!)).toMatch(/contiguous/);
  });

  it('refuses pushing another replica`s ops', () => {
    const foreign = op(1, {
      id: 'dev2:1',
      replica: 'dev2',
      hlc: encodeHlc({ wall: 1, counter: 0, node: 'dev2' }),
      deps: { dev2: 0 },
    });
    const r = syncRequestSchema.safeParse(req([foreign]));
    expect(r.success).toBe(false);
    expect(formatZodError(r.error!)).toMatch(/own operations/);
  });

  it('caps the batch size and checks the protocol version', () => {
    const many = Array.from({ length: MAX_OPS_PER_REQUEST + 1 }, (_, i) => op(i + 1));
    expect(syncRequestSchema.safeParse(req(many)).success).toBe(false);
    expect(syncRequestSchema.safeParse({ ...req([]), protocol: 99 }).success).toBe(false);
  });
});

describe('task schema', () => {
  it('validates fields', () => {
    expect(
      validateFields('tasks', {
        title: 'a',
        done: true,
        priority: 'high',
        notes: { ins: [{ a: null, s: 'n' }] },
        deleted: false,
        createdAt: 5,
      }),
    ).toEqual([]);
    expect(validateFields('tasks', { createdAt: -1 })).toEqual(['createdAt must be a timestamp in ms']);
  });

  it('builds a task with defaults and ignores invalid stored values', () => {
    expect(toTask('t', { title: 'x', priority: 'bogus' })).toEqual({
      id: 't',
      title: 'x',
      notes: '',
      done: false,
      priority: 'normal',
      deleted: false,
      createdAt: 0,
    });
  });
});

describe('parseServerMessage', () => {
  const valid: unknown[] = [
    { type: 'hello', head: 0, protocol: PROTOCOL_VERSION },
    { type: 'poke', head: 42 },
    { type: 'poke', head: Number.MAX_SAFE_INTEGER },
  ];
  const invalid: unknown[] = [
    null,
    'poke',
    [],
    {},
    { type: 'poke' },
    { type: 'poke', head: -1 },
    { type: 'poke', head: 1.5 },
    { type: 'poke', head: '3' },
    { type: 'poke', head: Number.MAX_SAFE_INTEGER + 1 },
    { type: 'hello', head: 1 },
    { type: 'hello', head: 1, protocol: 1.5 },
    { type: 'shutdown', head: 1 },
  ];

  it.each(valid)('accepts %j', (msg) => {
    expect(parseServerMessage(msg)).toEqual(msg);
  });

  it.each(invalid)('rejects %j', (msg) => {
    expect(parseServerMessage(msg)).toBeNull();
  });

  it('agrees with the zod schema the server side uses', () => {
    for (const msg of [...valid, ...invalid]) {
      expect(parseServerMessage(msg) !== null, JSON.stringify(msg)).toBe(serverMessageSchema.safeParse(msg).success);
    }
  });

  it('drops unknown extra fields', () => {
    expect(parseServerMessage({ type: 'poke', head: 3, extra: true })).toEqual({ type: 'poke', head: 3 });
  });
});
