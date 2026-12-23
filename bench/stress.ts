import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import type { Worker } from "../src/worker.js";
import { fake } from "./fake.js";

const count = Number(process.argv[2] ?? 100000),
  fault = process.argv.includes("--fault"),
  automatic = process.argv.includes("--automatic");
assert(Number.isInteger(count) && count >= 1000 && count % 1000 === 0);
const root = mkdtempSync(join(tmpdir(), "pmk-stress-")),
  file = join(root, "session.db");
let seed = 17,
  calls = 0,
  failures = 0,
  sum = 0;
function next() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed;
}
function pct(times: number[]) {
  return times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1];
}
const worker: Worker = {
  ...fake,
  async complete(...args) {
    if (fault && ++calls % 7 === 1) throw Error("offline");
    return fake.complete(...args);
  },
};
const c = config(),
  db = new SqliteStore(file, "stress"),
  k = new Kernel(db, c, worker),
  started = performance.now();
const refresh: number[] = [],
  reuse: number[] = [];
try {
  for (let i = 0; i < count; i += 1000) {
    db.batch(() => {
      for (let n = i; n < i + 1000; n++) {
        const topic = `area${Math.floor(n / 125) % 53}`,
          label = `trial${next() % 65536}`;
        const text =
          n === 0
            ? "Always preserve exact seed 179."
            : n % 97 === 0
              ? `hypothesis [${topic}]: ${label} pending cross-check against null at ${n}`
              : n % 31 === 0
                ? `lesson [${topic}]: ${label} ${n % 2 ? "failed" : "passed"} at scope ${n}; do not generalize`
                : n % 5 === 0
                  ? "heartbeat"
                  : `${label} ${topic} distractor ${next()}`;
        db.append({
          id: `e${n}`,
          parentId: db.leaf,
          role: n === 0 ? "user" : n % 2 ? "toolResult" : "assistant",
          text,
        });
      }
    });
    for (;;) {
      try {
        await k.drain();
        break;
      } catch (e) {
        if (!fault || failures++ > count / 100) throw e;
      }
    }
    const query = `area${Math.floor((i + 999) / 125) % 53}`;
    // Same stress stream, but exercise live query formation and the
    // native-context path instead of passing an explicit topic descriptor.
    const recent = automatic ? db.recent(5, 0) : [];
    const project = k.project.bind(k) as (...args: unknown[]) => ReturnType<Kernel["project"]>;
    const request = () =>
      automatic
        ? project(c.managedMaxTokens, undefined, true, false, () => new Set(recent.map((p) => p.digest)))
        : k.project(c.managedMaxTokens, query);
    const start = performance.now();
    if (automatic) k.advance();
    const p = request();
    refresh.push(performance.now() - start);
    assert.ok(!p.blocked && p.used <= 20000 && p.summary.includes("exact seed 179"));
    sum += p.used;
    assert.equal(db.pending(1).length, 0);
    assert.ok(k.metrics.cacheBytes <= c.cacheMaxBytes);
    for (let j = 0; j < 5; j++) {
      const start = performance.now();
      const reused = request();
      reuse.push(performance.now() - start);
      assert.equal(reused, p);
    }
    const key = hash(`${i}:${p.summary}`),
      leaf = db.leaf!,
      kept = `e${i + 990}`;
    db.saveCheckpoint({ key, leaf, kept, summary: p.summary });
    const id = `cp${i}`;
    db.append({
      id,
      parentId: leaf,
      role: "meta",
      text: "",
      checkpoint: { key, kept, digest: hash(p.summary) },
    });
    assert.equal(db.checkpoint()?.confirmed, id);
  }
  assert.ok(k.metrics.inputMax <= c.workerInputMaxTokens && k.metrics.outputMax <= c.workerOutputMaxTokens);
  const stats = db.stats();
  db.close();
  console.log(
    JSON.stringify({
      count,
      fault,
      automatic,
      seed: 17,
      hardware: cpus()[0].model,
      node: process.version,
      checkpoints: refresh.length,
      elapsedMs: performance.now() - started,
      peakRSSKiB: process.resourceUsage().maxRSS,
      dbBytes: statSync(file).size,
      refreshP95: pct(refresh),
      cachedP95: pct(reuse),
      avgManaged: sum / refresh.length,
      failures,
      stats,
      metrics: k.metrics,
    }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
