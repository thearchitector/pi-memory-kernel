import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { headroom, RECALL_WRAP, SUMMARY_WRAP } from "../src/projection.js";
import { cost } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { instruction, type Worker } from "../src/worker.js";

function setup(t: TestContext, worker: Worker = fake, opts = {}) {
  const db = new SqliteStore(":memory:", "s");
  t.after(() => db.close());
  let i = 0;
  const add = (text: string, role = "assistant") => {
    const id = `e${++i}`;
    db.append({ text, id, role, parentId: db.leaf });
    return id;
  };
  const k = new Kernel(db, config(opts), worker);
  return { db, k, add };
}
const json = (...ops: unknown[]) => JSON.stringify({ version: 1, ops });
const decision = {
  op: "INSERT",
  kind: "decision",
  statement: "preserve exact scope",
  topics: ["t"],
  cite: [0],
};
test("reject malformed settings, unsupported providers, budget and concurrency violations", () => {
  for (const arg of [
    { enabled: "yes" },
    { mode: "automatic" },
    { managedMaxTokens: 10 },
    { workerConcurrency: 2 },
    { worker: { model: "m" } },
    { workerTimeoutMs: 5 },
    { tokenSafetyMarginRatio: -1 },
    { path: "/tmp" },
    { outputReserveTokens: 0 },
  ])
    assert.throws(() => config(arg));
  assert.equal(headroom(config(), 30000, 2500), 8500);
  assert.equal(headroom(config(), 3000, 1), 0);
  assert.equal(headroom(config(), 8192, 1000, 1024), 5348);
  assert.equal(headroom(config(), Infinity, 10), 0);
});
test("adversarial worker schema, citations, scope and atomicity; bounded retries leave cursor behind", async (t) => {
  for (const response of [
    "```json",
    json(),
    json(...Array(33).fill(decision)),
    json(decision, { ...decision, cite: [4] }),
    json({ ...decision, authority: "user" }),
    json({ ...decision, kind: "objective" }),
    json({ ...decision, verified: true }),
    json({ ...decision, op: "UPDATE", id: "other", prior: "not-visible" }),
    json({ ...decision, files: ["../outside"] }),
    json({ ...decision, deps: ["sibling"] }),
    "X".repeat(5000),
  ]) {
    const { k, add, db } = setup(t, {
      ...fake,
      async complete() {
        return response;
      },
    });
    add("must keep 42; ../outside", "user");
    await assert.rejects(k.run());
    assert.equal(k.metrics.calls, 2);
    assert.equal(k.metrics.retries, 1);
    assert.equal(db.stats().lag, 1);
    assert.equal(db.stats().records, 0);
    assert.match(k.project().summary, /must keep 42/);
  }
});
test("rejected four-piece job shrinks to a validated prefix, then drains the quiet tail", async (t) => {
  const sizes: number[] = [];
  const { k, db, add } = setup(t, {
    ...fake,
    async complete(prompt) {
      const batch = JSON.parse(prompt.slice(prompt.indexOf(instruction) + instruction.length));
      sizes.push(batch.events.length);
      assert.doesNotMatch(prompt, /secretWrongTopic/);
      if (sizes.length === 2) assert.match(prompt, /ASCII topic/);
      if (batch.events.length > 2) return json(decision, { ...decision, topics: ["secretWrongTopic/"] });
      return json({ ...decision, cite: [1] });
    },
  });
  add("task: begin", "user");
  add("visible outcome", "toolResult");
  const last = add("x".repeat(2972));
  assert.ok(await k.run(undefined, false));
  assert.deepEqual(sizes, [4, 4, 2]);
  assert.equal(db.stats().coverage, 2);
  assert.equal(db.stats().records, 1);
  assert.equal(db.stats().failures, 0);
  assert.equal(k.metrics.lastRejection, "topics");
  assert.equal(k.metrics.reductions, 1);
  assert.ok(await k.run(undefined, false));
  assert.deepEqual(sizes, [4, 4, 2, 2]);
  assert.equal(db.stats().coverage, 4);
  assert.equal(db.stats().lag, 0);
  assert.equal(db.records({ limit: 1 })[0].evidence[0].id, last);
  assert.equal(db.records({ limit: 1 })[0].evidence[0].part, 1);
  add("quiet");
  assert.equal(await k.run(undefined, false), false);
});

test("persistent rejection never skips the prefix, fabricates receipts, or exposes response data", async (t) => {
  const { k, db, add } = setup(t, {
    ...fake,
    async complete() {
      return json({ ...decision, statement: "never echo this", cite: [127] });
    },
  });
  add("task: first");
  add("another");
  add("and another");
  await assert.rejects(k.run(), /output rejected \(citation\)/);
  assert.equal(k.metrics.calls, 3);
  assert.equal(k.metrics.retries, 1);
  assert.equal(k.metrics.failed, 1);
  assert.doesNotMatch(JSON.stringify(k.metrics), /never echo this/);
  assert.equal(db.stats().coverage, 0);
  assert.equal(db.stats().lag, 3);
  assert.equal(db.stats().records, 0);
  await assert.rejects(k.run(undefined, true, false), /citation/);
  assert.equal(k.metrics.calls, 4);
  assert.equal(db.pending(1)[0].text, "task: first");
});

test("timeouts, rate limit backoff ceiling and cancellation release concurrency gate", async (t) => {
  const { k, db, add } = setup(
    t,
    {
      ...fake,
      async complete() {
        await sleep(50);
        return json(decision);
      },
    },
    { workerTimeoutMs: 15, compactionCatchUpTimeoutMs: 10 },
  );
  add("first");
  const p = k.run();
  assert.equal(k.run(), p);
  await assert.rejects(p, /timeout/);
  const second = k.run();
  k.abort();
  await assert.rejects(second, /aborted/);
  assert.equal(db.pending(1).length, 1);
  const rate = setup(t, {
    ...fake,
    async complete() {
      throw Error("429 private data");
    },
  });
  rate.add("secret");
  for (let i = 0; i < 5; i++) await assert.rejects(rate.k.run());
  assert.equal(rate.k.metrics.calls, 3);
  assert.doesNotMatch(JSON.stringify(rate.k.metrics), /secret|private/);
});
test("async sibling race cannot activate abandoned worker outcomes", async (t) => {
  const { k, db, add } = setup(t, {
    ...fake,
    async complete() {
      await sleep(5);
      return json(decision);
    },
  });
  const root = add("root");
  add("abandoned");
  const p = k.run();
  db.select(root);
  add("sibling");
  await assert.rejects(p);
  assert.deepEqual(
    db.pending(4).map((p) => p.text),
    ["root", "sibling"],
  );
  assert.equal(db.stats().records, 0);
});
test("a near-full task can advance without recharging prior prose or losing distinct conditions", async (t) => {
  const conditions = "x".repeat(470);
  let reply = json(
    { ...decision, kind: "task", statement: "a".repeat(108), conditions },
    {
      ...decision,
      kind: "obligation",
      statement: "b".repeat(271),
      conditions: "y".repeat(149),
      implication: "i".repeat(128),
    },
  );
  const { k, db, add } = setup(t, {
    ...fake,
    async complete() {
      return reply;
    },
  });
  add("initial task and obligation", "user");
  await k.drain();
  const [obligation, task] = db.records({ limit: 2 });
  reply = json(
    {
      op: "FRONTIER_UPDATE",
      id: task.id,
      prior: task.rev,
      statement: "c".repeat(180),
      conditions: "not tested",
      cite: [0],
    },
    { op: "UPDATE", id: obligation.id, prior: obligation.rev, statement: "d".repeat(340), cite: [0] },
  );
  add("result with new scope", "toolResult");
  await k.drain();
  const updated = db.history(task.id)[0];
  assert.equal(updated.conditions, `${conditions}; not tested`);
  assert.equal(db.history(obligation.id)[0].implication, obligation.implication);
  assert.equal(k.metrics.retries, 0);
  assert.equal(k.metrics.reductions, 0);
  const merge = async (delta: string) => {
    reply = json({
      op: "MERGE",
      id: task.id,
      prior: db.history(task.id)[0].rev,
      statement: "new scope",
      conditions: delta,
      cite: [0],
    });
    add("new evidence", "toolResult");
    await k.drain();
  };
  await merge("not tested");
  await merge("tested");
  await merge(`${conditions}; not tested; tested; final`);
  const latest = db.history(task.id)[0];
  assert.equal(latest.conditions, `${conditions}; not tested; tested; final`);
  assert.equal(db.history(task.id).at(-1)?.conditions, conditions);
  reply = json({ op: "RESOLVE", id: task.id, prior: latest.rev, cite: [0] });
  add("closed by user", "user");
  await k.drain();
  assert.equal(db.history(task.id)[0].status, "resolved");
  assert.equal(db.stats().lag, 0);
});

test("per-operation UTF-8 prose and fully merged record remain independently bounded", async (t) => {
  let reply = json({ ...decision, statement: "界".repeat(200), conditions: "a" });
  const { k, db, add } = setup(t, {
    ...fake,
    async complete() {
      return reply;
    },
  });
  add("task: bounded updates", "user");
  await assert.rejects(k.run(), /rejected \(prose\)/);
  assert.equal(db.stats().coverage, 0);
  reply = json({ ...decision, statement: "界".repeat(200) });
  await k.drain();
  const first = db.records({ limit: 1 })[0];
  for (let n = 0; n < 12; n++) {
    const prev = db.history(first.id)[0];
    reply = json({
      op: "MERGE",
      id: first.id,
      prior: prev.rev,
      statement: "x",
      conditions: `${n}:${"a".repeat(490)}`,
      cite: [0],
    });
    add(`new condition ${n}`, "toolResult");
    try {
      await k.run();
    } catch (error) {
      assert.match(String(error), /rejected \(record\)/);
      assert.equal(db.history(first.id)[0].rev, prev.rev);
      assert.equal(db.stats().lag, 1);
      return;
    }
    assert.ok(cost(JSON.stringify(db.history(first.id)[0])) <= 5000);
  }
  assert.fail("expected the materialized record cap to reject the merge");
});

test("research: merge conditional evidence, competing hypotheses, links and sibling-local supersession", async (t) => {
  let response = json(
    {
      ...decision,
      kind: "lesson",
      statement: "Ordering helped only in weak regime",
      conditions: "weak scope A gain +0.034",
    },
    { ...decision, kind: "hypothesis", statement: "predictor mismatch" },
    { ...decision, kind: "task", statement: "check the backward signal" },
  );
  const { k, add, db } = setup(t, {
    ...fake,
    async complete() {
      return response;
    },
  });
  const root = add("scope A weak control +0.034", "toolResult");
  await k.drain();
  const [task, hyp, lesson] = db.records({ limit: 8 });
  const target = (r: typeof lesson) => ({ id: r.id, prior: r.rev, cite: [0] });
  response = json(
    {
      op: "MERGE",
      ...target(lesson),
      statement: "Weak helped; strong did not transfer",
      conditions: "strong B -0.002",
      implication: "avoid same control",
      reopenWhen: "signal changes",
    },
    { op: "LINK", ...target(task), deps: [lesson.id, hyp.id] },
    { op: "ASSIGN_TOPIC", ...target(hyp), topics: ["signal"] },
  );
  const fork = add("strong B -0.002", "toolResult");
  await k.drain();
  const [merged, original] = db.history(lesson.id);
  assert.equal(original.rev, lesson.rev);
  assert.deepEqual(
    merged.evidence.map((p) => p.id),
    [fork, root],
  );
  assert.match(merged.conditions!, /\+0.034.*-0.002/);
  assert.equal(db.dependencies(task.id, 1).length, 1);
  assert.ok(db.topics(4).includes("signal"));
  assert.match(k.project().summary, /signal changes/);
  const targetTask = db.history(task.id)[0];
  const targetHyp = db.history(hyp.id)[0];
  response = json(
    { op: "SUPERSEDE", ...target(merged) },
    { op: "RESOLVE", ...target(targetTask) },
    { op: "CONTRADICT", ...target(targetHyp) },
  );
  const left = add("test complete; scope changed", "toolResult");
  await k.drain();
  assert.equal(db.records({ limit: 4 }).length, 0);
  assert.equal(k.inspect({ recordIds: [lesson.id], includeHistorical: true }).items[0].status, "superseded");
  assert.deepEqual(k.inspect({ recordIds: [lesson.id, task.id, hyp.id] }).items, []);
  const current = k.inspect({ query: "weak" }).items;
  assert(current.some((item) => item.id === root && item.status === "historical toolResult"));
  assert(!current.some((item) => item.id === lesson.id));
  assert.doesNotMatch(k.project().summary, /Weak helped|predictor mismatch|check the backward signal/);
  db.select(fork);
  assert.equal(db.history(lesson.id)[0].rev, merged.rev);
  assert.equal(db.records({ frontier: true, limit: 3 }).length, 2);
  assert.equal(db.evidence(left), undefined);
  db.select(root);
  assert.equal(db.history(lesson.id).length, 1);
  assert.equal(db.evidence(fork), undefined);
});
test("old constraints, explicit user revision, pin policy and visible overflow", async (t) => {
  const { k, db, add } = setup(t);
  const a = add("target: alpha", "user");
  add("decision [test]: keep a receipt");
  await k.drain();
  const r = db.records({ limit: 1 })[0];
  assert.throws(() => k.pin(r.id, true, 200));
  assert.ok(!db.pinned(r.id));
  k.pin(r.id, true);
  assert.ok(db.pinned(r.id));
  assert.throws(() => k.pin(a, true));
  k.pin(a, false);
  add("replace alpha with beta", "user");
  for (let i = 0; i < 500; i++) add(`noise ${i}`);
  const p = k.project();
  assert.match(p.summary, /target: alpha/);
  assert.equal(k.inspect({ evidenceIds: [`${a}#0`] }).items[0].text, "target: alpha");
  assert.equal(k.inspect({ evidenceIds: [`${a}#1`] }).items.length, 0);
  assert.match(p.summary, /replace alpha with beta/);
  assert.match(p.summary, /pin r/);
  for (let i = 0; i < 200; i++) add("new constraint", "user");
  const repeats = k.project();
  assert.ok(!repeats.blocked);
  assert.match(repeats.summary, /x200 consecutive/);
  assert.match(repeats.summary, /target: alpha/);
  assert.equal(
    k.inspect({ query: "@anchors", cursor: 200, limit: 1 }).items[0].text,
    "replace alpha with beta",
  );
  for (let i = 0; i < 200; i++) add(`unique constraint ${i}`, "user");
  assert.ok(k.project().blocked);
  assert.equal(k.inspect({ query: "@anchors", limit: 1 }).cursor, 1);
});
test("deterministic layered bound across scripts, pathological JSON, tiny headroom, and chunked backlog", async (t) => {
  const { k, add, db } = setup(t);
  add("keep complete receipts", "user");
  for (const x of ["中文测试", "🚀", '{"k":"\\"}', "_".repeat(90), "\u0002"])
    add(x.repeat(1200), "toolResult");
  add("hypothesis [unicode]: check Ω vs Θ");
  await k.drain();
  assert.ok(k.metrics.inputMax <= 16000);
  assert.ok(k.metrics.calls > 5);
  assert.equal(db.stats().lag, 0);
  for (let n = 0; n < 21000; n += 109) {
    const p = k.project(n, "unicode");
    assert.ok(p.used <= n);
    if (!p.blocked) {
      assert.equal(p.used, SUMMARY_WRAP + cost(p.summary) + (p.recall ? cost(p.recall) + RECALL_WRAP : 0));
      assert.equal(
        Object.values(p.layers).reduce((a, b) => a + b, 0),
        p.used,
      );
      assert.match(p.summary, /receipts/);
    }
    k.reset();
    assert.deepEqual(k.project(n, "unicode"), p);
  }
});
test("autonomous tool shift recovers old number, bounded stable lease and explicit pagination", async (t) => {
  const { k, add, db } = setup(t);
  const id = add("trialQX87 failed: 9.170%; reject control", "toolResult");
  for (let i = 0; i < 30; i++) add(`different row${i}`, "toolResult");
  k.advance();
  const first = k.project();
  assert.doesNotMatch(first.recall, /9\.170/);
  add("trialQX87 crosscheck", "assistant");
  add("trialQX87 threshold", "toolResult");
  k.advance();
  const shifted = k.project();
  assert.match(shifted.recall, /9\.170/);
  assert.equal(k.project(), shifted);
  const refresh = k.metrics.refreshes;
  for (let i = 0; i < 4; i++) {
    add("trialQX87 threshold", "toolResult");
    k.advance();
    assert.equal(k.project(), shifted);
  }
  add("trialQX87 threshold", "toolResult");
  k.advance();
  k.project();
  assert.equal(k.metrics.refreshes, refresh + 1);
  assert.ok(k.metrics.maxCacheBytes <= k.cfg.cacheMaxBytes);
  const before = db.stats();
  const req = { query: "different", limit: 3 };
  const a = k.inspect(req),
    b = k.inspect({ ...req, cursor: a.cursor });
  assert.equal(a.items.length, 3);
  assert.equal(new Set([...a.items, ...b.items].map((p) => p.id)).size, 6);
  assert.equal(k.inspect({ evidenceIds: [id] }).items[0].id, id);
  for (const invalid of [
    { limit: 0 },
    { limit: 999 },
    { query: "x".repeat(300) },
    { sql: "DROP TABLE" },
    { evidenceIds: ["../../path"] },
    { cursor: -1 },
  ])
    assert.throws(() => k.inspect(invalid));
  k.inspect({ query: `' OR 1=1; DROP TABLE live; --` });
  assert.deepEqual(before, db.stats());
});
test("outside changes do nothing; only a cited visible correction retires an active conclusion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "report.md");
  writeFileSync(file, "baseline");
  const { k, add, db } = setup(t, {
    ...fake,
    async complete(prompt) {
      const { candidates } = JSON.parse(prompt.split("Input:\n")[1]);
      if (!candidates.length) return json({ ...decision, statement: "report.md confirms baseline" });
      const { id, rev } = candidates[0];
      return json({ op: "CONTRADICT", id, prior: rev, cite: [0] });
    },
  });
  add("report.md confirms baseline", "toolResult");
  await k.drain();
  const r = db.records({ limit: 1 })[0];
  writeFileSync(file, "corrected");
  k.advance();
  assert.match(k.project().summary, /confirms baseline/);
  const correction = add("report.md correction: baseline invalid", "toolResult");
  await k.drain();
  assert.equal(db.records({ limit: 1 }).length, 0);
  assert.doesNotMatch(k.project().summary, /confirms baseline/);
  const [retired, original] = db.history(r.id);
  assert.equal(retired.status, "contradicted");
  assert.equal(retired.evidence[0].id, correction);
  assert.equal(retired.prior, original.rev);
  assert.equal(k.metrics.invalidated, 1);
});
