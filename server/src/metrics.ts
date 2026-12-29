/** A tiny Prometheus text-format registry (counters, gauges, one histogram). */

type Labels = Readonly<Record<string, string>>;

const key = (labels: Labels) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}="${labels[k]!.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join(',');

class Counter {
  private readonly values = new Map<string, number>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: Labels = {}, by = 1): void {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}): number {
    return this.values.get(key(labels)) ?? 0;
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) lines.push(`${this.name} 0`);
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return lines.join('\n');
  }
}

class Histogram {
  private readonly counts: number[];
  private sum = 0;
  private count = 0;
  constructor(
    readonly name: string,
    readonly help: string,
    private readonly buckets: readonly number[],
  ) {
    this.counts = buckets.map(() => 0);
  }
  observe(v: number): void {
    this.sum += v;
    this.count++;
    this.buckets.forEach((b, i) => {
      if (v <= b) this.counts[i]!++;
    });
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket{le="${b}"} ${this.counts[i]}`));
    lines.push(
      `${this.name}_bucket{le="+Inf"} ${this.count}`,
      `${this.name}_sum ${this.sum}`,
      `${this.name}_count ${this.count}`,
    );
    return lines.join('\n');
  }
}

export class Metrics {
  readonly syncRequests = new Counter(
    'ofs_sync_requests_total',
    'Sync requests by result (ok, bad_request, denied, error).',
  );
  readonly opsAppended = new Counter('ofs_ops_appended_total', 'Operations appended to the log.');
  readonly opsDuplicate = new Counter('ofs_ops_duplicate_total', 'Pushed operations the server already had (retries).');
  readonly opsRejected = new Counter('ofs_ops_rejected_total', 'Pushed operations refused (invalid or clock skew).');
  readonly opsServed = new Counter('ofs_ops_served_total', 'Operations sent to clients in pull responses.');
  readonly snapshotDocsServed = new Counter(
    'ofs_snapshot_docs_served_total',
    'Documents sent from log snapshots to clients whose cursor was compacted away.',
  );
  readonly compactions = new Counter('ofs_compactions_total', 'Log compactions by result (ok, error).');
  readonly opsCompacted = new Counter('ofs_ops_compacted_total', 'Operations folded into snapshots and deleted.');
  readonly wsPokes = new Counter('ofs_ws_pokes_total', 'Poke messages sent to WebSocket clients.');
  readonly accessDenied = new Counter(
    'ofs_access_denied_total',
    'Requests to private spaces turned away, by status (401 no valid key, 403 role too low).',
  );
  readonly syncDuration = new Histogram(
    'ofs_sync_request_duration_seconds',
    'Time to handle one sync request.',
    [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  );

  render(gauges: Readonly<Record<string, { help: string; value: number }>>): string {
    const parts = [
      this.syncRequests,
      this.opsAppended,
      this.opsDuplicate,
      this.opsRejected,
      this.opsServed,
      this.snapshotDocsServed,
      this.compactions,
      this.opsCompacted,
      this.wsPokes,
      this.accessDenied,
      this.syncDuration,
    ].map((m) => m.render());
    for (const [name, g] of Object.entries(gauges)) {
      parts.push(`# HELP ${name} ${g.help}\n# TYPE ${name} gauge\n${name} ${g.value}`);
    }
    return parts.join('\n') + '\n';
  }
}
