// Only synthetic or authorized local data. No output from the transcript.
// A virtual single worker starts at finalized turn boundaries. Checkpoints
// sample the queue BEFORE catch-up, then impose the actual coverage barrier.
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { Kernel, mechanical } from "../src/kernel.js";
import { toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { analyze, ancestry, entries, requireValid } from "../src/transcript.js";
import { fake } from "./fake.js";

async function simulate(file: string, seconds: number) {
  const input = await analyze(file);
  const { selected, leaf } = ancestry(input);
  const cfg = config(),
    db = new SqliteStore(":memory:", "simulation");
  let release: (() => void) | undefined, pending: Promise<boolean> | undefined;
  const k = new Kernel(db, cfg, {
    ...fake,
    async complete(...args) {
      await new Promise<void>((ok) => {
        release = ok;
      });
      return fake.complete(...args);
    },
  });
  let now = 0,
    due = 0,
    elapsed = 0,
    checkpoints = 0,
    behind = 0,
    peak = 0,
    over15 = 0,
    observed = 0,
    missingTime = 0,
    fenced = 0;
  async function start(force: boolean) {
    while (!pending) {
      const first = db.pending(1)[0];
      if (!first || (!force && !k.triggered())) return;
      if (mechanical(first)) {
        assert(await k.run());
        continue;
      }
      pending = k.run();
      due = now + seconds * 1000;
      assert(release);
    }
  }
  async function finish() {
    assert(release && pending);
    const job = pending;
    release();
    release = undefined;
    assert(await job);
    pending = undefined;
  }
  try {
    for await (const { e, stamp } of entries(file)) {
      if (!selected.has(e.id)) continue;
      requireValid(stamp === input.index.get(e.id)?.stamp);
      const time = Date.parse(e.timestamp);
      if (!Number.isFinite(time)) missingTime++;
      const cutoff = Number.isFinite(time) ? Math.max(now, time) : now;
      while (pending && due <= cutoff) {
        now = due;
        await finish();
        await start(false);
      }
      now = cutoff;
      const generation = db.generation;
      db.append(toSource(e, cfg));
      if (pending && db.generation !== generation) {
        // An edit invalidates the running lease. Stop before releasing the faux response.
        fenced++;
        const obsolete = pending;
        const coverage = db.stats().coverage;
        await k.settle();
        await assert.rejects(obsolete);
        release?.();
        pending = undefined;
        release = undefined;
        assert.equal(db.stats().coverage, coverage);
      }
      observed++;
      if (e.type === "compaction" || e.id === leaf) {
        checkpoints++;
        const lag = db.stats().lag;
        peak = Math.max(peak, lag);
        behind += Number(lag > 0);
        await start(true);
        const begin = now;
        while (pending) {
          now = due;
          await finish();
          await start(true);
        }
        elapsed += now - begin;
        over15 += Number(now - begin > 15000);
        assert.equal(db.stats().lag, 0);
        k.advance();
        const p = k.project();
        assert(!p.blocked && p.used <= cfg.managedMaxTokens);
      } else if (e.type === "message" && (e.message.role === "toolResult" || e.message.role === "assistant"))
        await start(false);
    }
    assert.equal(observed, selected.size);
    return {
      seconds,
      checkpoints,
      behind,
      peak,
      over15,
      catchupSeconds: elapsed / 1000,
      calls: k.metrics.calls,
      missingTime,
      fenced,
    };
  } finally {
    db.close();
  }
}

try {
  const [flag, ...files] = process.argv.slice(2);
  requireValid(flag === "--allow-local" && files.length > 0);
  for (const file of files)
    for (const delay of [0, 6, 12]) console.log(JSON.stringify(await simulate(file, delay)));
} catch {
  console.error("Local timing simulation failed");
  process.exitCode = 1;
}
