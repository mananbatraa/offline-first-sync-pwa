import {
  decodeHlc,
  formatZodError,
  MAX_PULL_PAGE,
  opId,
  opSchema,
  PROTOCOL_VERSION,
  syncRequestSchema,
  type Op,
  type SyncResponse,
} from '@ofs/core';
import type { OpStore, PushItem } from './store-types.ts';

export class BadRequestError extends Error {
  override name = 'BadRequestError';
}

export interface SyncServiceOptions {
  /** Refuse operations stamped further than this into the future (ms). */
  readonly maxClockSkewMs: number;
  readonly now?: () => number;
}

export interface SyncOutcome {
  readonly space: string;
  readonly response: SyncResponse;
  readonly appended: number;
  readonly duplicates: number;
}

/**
 * The protocol logic, independent of HTTP: validate a push, append it, and
 * return the caller's next page of other replicas' operations.
 */
export class SyncService {
  private readonly now: () => number;

  constructor(
    private readonly store: OpStore,
    private readonly opts: SyncServiceOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  sync(body: unknown): SyncOutcome {
    const parsed = syncRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError(formatZodError(parsed.error));
    const req = parsed.data;
    const now = this.now();

    const items: PushItem[] = req.ops.map((raw): PushItem => {
      const id = opId(raw.replica, raw.seq);
      const checked = opSchema.safeParse(raw);
      if (!checked.success) {
        return {
          kind: 'refuse',
          refusal: { replica: raw.replica, seq: raw.seq, id, reason: formatZodError(checked.error), raw },
        };
      }
      const op = checked.data as Op;
      const skew = decodeHlc(op.hlc).wall - now;
      if (skew > this.opts.maxClockSkewMs) {
        return {
          kind: 'refuse',
          refusal: {
            replica: raw.replica,
            seq: raw.seq,
            id,
            reason: `clock skew: timestamp is ${Math.round(skew / 1000)} s ahead of the server`,
            raw,
          },
        };
      }
      return { kind: 'op', op };
    });

    const result = this.store.push(req.space, req.replica, items);
    const limit = req.limit ?? MAX_PULL_PAGE;
    const ops = this.store.since(req.space, req.cursor, req.replica, limit);
    const head = this.store.head(req.space);
    // When the page is not full the caller has seen everything up to the head
    // (its own operations are skipped, not missing).
    const cursor = ops.length === limit ? ops[ops.length - 1]!.pos : Math.max(head, req.cursor);

    return {
      space: req.space,
      appended: result.appended,
      duplicates: result.duplicates,
      response: {
        protocol: PROTOCOL_VERSION,
        accepted: result.accepted,
        rejected: result.rejected,
        repairs: result.repairs,
        ops,
        cursor,
        head,
        serverTime: now,
      },
    };
  }
}
