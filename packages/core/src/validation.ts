import { z } from 'zod';
import { checkKeyLabel, KEY_RE, ROLES } from './access.ts';
import { isValidHlc, isValidNodeId } from './hlc.ts';
import { opId, type JsonValue } from './ops.ts';
import { validateAuthor, validateFields } from './schema.ts';
import {
  DEFAULT_SPACE,
  MAX_FIELD_BYTES,
  MAX_OPS_PER_REQUEST,
  MAX_PULL_PAGE,
  PROTOCOL_VERSION,
  SPACE_RE,
  type ServerMessage,
} from './protocol.ts';

/**
 * zod schemas for the wire protocol (see `./protocol.ts`). The server imports
 * these from `@ofs/core/validation` to check what clients send; they are kept
 * out of the main entry so the browser bundle does not include zod.
 */

const replicaId = z.string().refine(isValidNodeId, 'invalid replica id');

const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonValue), z.record(z.string(), jsonValue)]),
);

export const opSchema = z
  .object({
    id: z.string(),
    replica: replicaId,
    seq: z.number().int().positive(),
    hlc: z.string().refine(isValidHlc, 'invalid HLC timestamp'),
    collection: z.string().min(1).max(64),
    docId: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'invalid document id'),
    fields: z.record(z.string(), jsonValue),
    deps: z.record(replicaId, z.number().int().nonnegative()),
  })
  .strict()
  .superRefine((op, ctx) => {
    if (op.id !== opId(op.replica, op.seq)) {
      ctx.addIssue({ code: 'custom', message: 'id must be `${replica}:${seq}`', path: ['id'] });
    }
    if (!op.hlc.endsWith(`:${op.replica}`)) {
      ctx.addIssue({ code: 'custom', message: 'HLC node must be the authoring replica', path: ['hlc'] });
    }
    if ((op.deps[op.replica] ?? 0) !== op.seq - 1) {
      ctx.addIssue({ code: 'custom', message: 'deps must include the replica`s own previous op', path: ['deps'] });
    }
    const author = validateAuthor(op.collection, op.docId, op.replica);
    if (author) ctx.addIssue({ code: 'custom', message: author, path: ['docId'] });
    for (const problem of validateFields(op.collection, op.fields)) {
      ctx.addIssue({ code: 'custom', message: problem, path: ['fields'] });
    }
    for (const [name, value] of Object.entries(op.fields)) {
      if (JSON.stringify(value).length > MAX_FIELD_BYTES) {
        ctx.addIssue({ code: 'custom', message: `${name} is too large`, path: ['fields', name] });
      }
    }
  });

/**
 * The request envelope. Operations are validated one by one on the server (see
 * `opSchema`) so that one bad operation is rejected on its own instead of failing
 * the whole batch; only their order is checked here.
 */
export const syncRequestSchema = z
  .object({
    protocol: z.literal(PROTOCOL_VERSION),
    space: z.string().regex(SPACE_RE, 'invalid space id').default(DEFAULT_SPACE),
    replica: replicaId,
    cursor: z.number().int().nonnegative(),
    ops: z
      .array(z.object({ replica: z.string(), seq: z.number().int().positive() }).passthrough())
      .max(MAX_OPS_PER_REQUEST),
    limit: z.number().int().positive().max(MAX_PULL_PAGE).optional(),
    /** Where to continue reading a snapshot (from the previous page's `next`). */
    snapshot: z
      .object({ at: z.number().int().nonnegative(), after: z.string().min(1).max(256) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    req.ops.forEach((op, i) => {
      if (op.replica !== req.replica) {
        ctx.addIssue({ code: 'custom', message: 'a client may only push its own operations', path: ['ops', i] });
      }
      if (i > 0 && op.seq !== req.ops[i - 1]!.seq + 1) {
        ctx.addIssue({ code: 'custom', message: 'operations must be contiguous and in order', path: ['ops', i] });
      }
    });
  });

/** POST /api/keys. */
export const createKeySchema = z
  .object({
    space: z.string().regex(SPACE_RE, 'invalid space id').default(DEFAULT_SPACE),
    role: z.enum(ROLES),
    label: z
      .string()
      .superRefine((label, ctx) => {
        const problem = checkKeyLabel(label);
        if (problem) ctx.addIssue({ code: 'custom', message: problem });
      })
      .default(''),
    key: z.string().regex(KEY_RE, 'invalid key').optional(),
  })
  .strict();

export const serverMessageSchema: z.ZodType<ServerMessage> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), head: z.number().int().nonnegative(), protocol: z.number().int() }),
  z.object({ type: z.literal('poke'), head: z.number().int().nonnegative() }),
]);

export function formatZodError(err: z.ZodError): string {
  return err.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}
