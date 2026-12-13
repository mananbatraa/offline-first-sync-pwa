import {
  encodeHlc,
  opId,
  tick,
  vvSet,
  zeroHlc,
  type Hlc,
  type JsonValue,
  type Op,
  type VersionVector,
} from '@ofs/core';

/** A minimal client replica for tests: makes well-formed, contiguous ops. */
export class TestDevice {
  clock: Hlc;
  seq = 0;
  vv: VersionVector = {};

  constructor(
    readonly id: string,
    private readonly now: () => number = Date.now,
  ) {
    this.clock = zeroHlc(id);
  }

  write(docId: string, fields: Record<string, JsonValue>, collection = 'tasks'): Op {
    this.clock = tick(this.clock, this.now());
    this.seq++;
    const op: Op = {
      id: opId(this.id, this.seq),
      replica: this.id,
      seq: this.seq,
      hlc: encodeHlc(this.clock),
      collection,
      docId,
      fields,
      deps: this.vv,
    };
    this.vv = vvSet(this.vv, this.id, this.seq);
    return op;
  }

  request(ops: Op[], cursor = 0, extra: Record<string, unknown> = {}) {
    return { protocol: 1, replica: this.id, cursor, ops, ...extra };
  }
}
