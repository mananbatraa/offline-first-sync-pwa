import {
  decodeHlc,
  MAX_PULL_PAGE,
  MAX_SNAPSHOT_PAGE,
  opId,
  PROTOCOL_VERSION,
  type Op,
  type Role,
  type SyncResponse,
} from '@ofs/core';
import { formatZodError, opSchema, syncRequestSchema } from '@ofs/core/validation';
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
  readonly replica: string;
  readonly response: SyncResponse;
  readonly appended: number;
  readonly duplicates: number;
  /** Documents sent from the snapshot (0 for an ordinary pull). */
  readonly snapshotDocs: number;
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

  /**
   * `authorize` decides whether the caller may use the space (and push to it) by
   * throwing or returning its role; it runs before anything is read or written.
   */
  sync(body: unknown, authorize?: (space: string, pushes: boolean) => Role | null): SyncOutcome {
    const parsed = syncRequestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestError(formatZodError(parsed.error));
    const req = parsed.data;
    const access = authorize?.(req.space, req.ops.length > 0) ?? null;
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
    const base = {
      protocol: PROTOCOL_VERSION,
      accepted: result.accepted,
      rejected: result.rejected,
      repairs: result.repairs,
      serverTime: now,
      ...(access ? { access } : {}),
    } as const;

    if (req.cursor < this.store.compactedAt(req.space)) {
      // The operations after this cursor were folded away: send the snapshot.
      // A continuation for an older snapshot (compacted again meanwhile) starts over;
      // merging is idempotent, so pages already applied do no harm.
      const compactedAt = this.store.compactedAt(req.space);
      const after = req.snapshot && req.snapshot.at === compactedAt ? req.snapshot.after : null;
      const page = this.store.snapshotPage(req.space, after, MAX_SNAPSHOT_PAGE);
      return {
        space: req.space,
        replica: req.replica,
        appended: result.appended,
        duplicates: result.duplicates,
        snapshotDocs: page.docs.length,
        response: {
          ...base,
          ops: [],
          cursor: page.next === null ? page.at : req.cursor,
          head: this.store.head(req.space),
          snapshot: page,
        },
      };
    }

    const limit = req.limit ?? MAX_PULL_PAGE;
    const ops = this.store.since(req.space, req.cursor, req.replica, limit);
    const head = this.store.head(req.space);
    // When the page is not full the caller has seen everything up to the head
    // (its own operations are skipped, not missing).
    const cursor = ops.length === limit ? ops[ops.length - 1]!.pos : Math.max(head, req.cursor);

    return {
      space: req.space,
      replica: req.replica,
      appended: result.appended,
      duplicates: result.duplicates,
      snapshotDocs: 0,
      response: { ...base, ops, cursor, head },
    };
  }
}
