// Runtime-only accounting. No evidence, timestamps or counters are persisted.
// Admission epochs follow the same FIFO prefix as committed jobs. On ancestry
// changes we know how much work is inherited, not when it first became pending.
type Epoch = { count: number; at: number | null };
type Sample = { second: number; admitted: number; committed: number; jobs: number };
const windowSeconds = 60;
export const tailDelay = 20_000;

export class ExtractionQueue {
  private epochs: Epoch[] = [];
  private rates: Sample[] = [];
  private since = Date.now();
  private lastCommit: number | null = null;
  bytes = 0;
  lag = 0;
  coverage = 0;

  reset(lag: number, bytes: number, coverage: number) {
    this.since = Date.now();
    this.epochs = lag ? [{ count: lag, at: null }] : [];
    this.rates = [];
    this.lastCommit = null;
    this.bytes = bytes;
    this.lag = lag;
    this.coverage = coverage;
  }

  update(pieces: number, admitted: number, covered: number, committed: number) {
    if (!pieces && !covered) return;
    const now = Date.now();
    if (pieces) {
      const last = this.epochs.at(-1);
      if (last?.at === now) last.count += pieces;
      else this.epochs.push({ count: pieces, at: now });
      // Keep a bounded amount of timing metadata even in a prolonged outage.
      if (this.epochs.length > 2048) {
        const older = this.epochs.splice(0, 1024);
        this.epochs.unshift({ count: older.reduce((n, e) => n + e.count, 0), at: null });
      }
    }
    this.bytes += admitted - committed;
    this.lag += pieces - covered;
    this.coverage += covered;
    if (covered) this.lastCommit = now;
    for (let left = covered; left && this.epochs.length; ) {
      const head = this.epochs[0];
      const take = Math.min(left, head.count);
      head.count -= take;
      left -= take;
      if (!head.count) this.epochs.shift();
    }
    const second = Math.floor(now / 1000);
    if (second < (this.rates.at(-1)?.second ?? second)) {
      this.rates = [];
      this.since = now;
    }
    if (this.rates.at(-1)?.second !== second) {
      this.rates.push({ second, admitted: 0, committed: 0, jobs: 0 });
      if (this.rates.length > windowSeconds) this.rates.shift();
    }
    const sample = this.rates.at(-1)!;
    sample.admitted += admitted;
    sample.committed += committed;
    if (covered) sample.jobs++;
  }

  get due() {
    return (this.epochs[0]?.at ?? this.since) + tailDelay;
  }

  report(working: boolean) {
    const now = Date.now();
    const oldest = this.epochs[0]?.at;
    const seconds = Math.min(windowSeconds, Math.max(1, (now - this.since) / 1000));
    let incoming = 0,
      committed = 0,
      jobs = 0;
    for (const s of this.rates) {
      if (s.second <= Math.floor(now / 1000) - windowSeconds) continue;
      incoming += s.admitted;
      committed += s.committed;
      jobs += s.jobs;
    }
    // Don't predict a drain from a single fast transaction, a stalled
    // worker, a cooldown or an idle queue waiting for the next trigger.
    const ready = working && this.bytes && jobs >= 2 && seconds >= 10 && committed > 0;
    return {
      pendingBytes: this.bytes,
      oldestMs: oldest == null ? null : Math.max(0, now - oldest),
      lastProgressMs: this.lastCommit === null ? null : Math.max(0, now - this.lastCommit),
      admittedBps: Math.round(incoming / seconds),
      committedBps: Math.round(committed / seconds),
      growing: !!ready && incoming > committed,
      drainSeconds: ready ? Math.ceil((this.bytes * seconds) / committed) : null,
      catchUpSeconds:
        ready && committed > incoming ? Math.ceil((this.bytes * seconds) / (committed - incoming)) : null,
    };
  }
}
