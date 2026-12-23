import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import type { RecordVersion } from "../src/contract.js";
import { Kernel } from "../src/kernel.js";
import { cost } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { instruction, pack } from "../src/worker.js";

const task = "Check jade turnstile";
const receipt = "Jade turnstile: ticket accepted";
function setup(t: TestContext, decline = false) {
  const db = new SqliteStore(":memory:", "reconcile");
  t.after(() => db.close());
  let i = 0;
  const add = (text: string, role = "toolResult") => {
    const id = `e${++i}`;
    db.append({ id, text, role, parentId: db.leaf });
    return id;
  };
  const turn = (text: string) => {
    add('["inspect",{}]', "assistant");
    return add(text);
  };
  const offers: number[] = [];
  const k = new Kernel(db, config(), {
    ...fake,
    async complete(prompt, max, signal) {
      assert(cost(prompt) <= 16000);
      const { events, candidates } = JSON.parse(prompt.split(instruction)[1]) as {
        events: [string, number, string, string][];
        candidates: RecordVersion[];
      };
      assert.equal(new Set(candidates.map((r) => r.id)).size, candidates.length);
      assert(candidates.length <= 16);
      const target = candidates.find((r) => r.statement === task);
      const index = events.findIndex((e) => e[3] === receipt);
      if (index >= 0 && target) {
        offers.push(index);
        if (!decline)
          return JSON.stringify({
            version: 1,
            ops: [{ op: "RESOLVE", id: target.id, prior: target.rev, cite: [index] }],
          });
      }
      return fake.complete(prompt, max, signal);
    },
  });
  return { db, k, turn, add, offers };
}
for (const at of [1, 3, 5, 7, 9, "crowdedExact", "crowdedShort"]) {
  test(`admitted receipt reaches a distant task: ${at}`, async (t) => {
    const { db, k, turn, add, offers } = setup(t);
    add("Review inventory", "user");
    turn(`task: ${task}`);
    await k.drain();
    const [old] = db.records({ limit: 1 });
    for (let i = 0; i < 10; i++) turn(`task: review shipment ${i}`);
    add("More work", "user");
    await k.drain();
    if (typeof at === "number") {
      for (let i = 1; i <= 9; i += 2) turn(i === at ? receipt : "routine scan");
      add("More work", "user");
    } else {
      turn("z".repeat(at === "crowdedShort" ? 24576 : 32768));
      await k.run();
      turn(receipt);
      turn("routine scan");
    }
    await k.drain();
    assert.equal(offers.length, 1);
    if (typeof at === "number") assert.equal(offers[0], at);
    assert.equal(k.metrics.calls, typeof at === "number" ? 3 : at === "crowdedShort" ? 4 : 5);
    assert.equal(db.history(old.id)[0].status, "resolved");
    assert.equal(db.records({ frontier: true, limit: 20 }).length, 10);
  });
}

test("a full candidate pool can yield room without changing coverage, importing or exposing pins", async (t) => {
  const { db, k, add } = setup(t);
  add(`task: ${task}`);
  add("task: Check marble turnstile");
  await k.drain();
  const [pin, old] = db.records({ limit: 2 });
  db.pin(pin.id, true);
  for (let i = 0; i < 16; i++) add(`task: unrelated shipment ${i}`);
  await k.drain();
  const recent = db.records({ frontier: true, limit: 16 });
  add("routine scan");
  add("Marble turnstile complete");
  add(receipt);
  add("z".repeat(20000));
  const pending = db.pending(128);
  const ordinary = pack(16000, 4000, pending, recent, []);
  const live = pack(16000, 4000, pending, recent, [], undefined, db);
  assert.deepEqual(live.parts, ordinary.parts);
  assert.equal(ordinary.candidates.length, 16);
  assert(!ordinary.candidates.some((r) => r.id === old.id));
  assert(live.candidates.some((r) => r.id === old.id));
  assert(!live.candidates.some((r) => r.id === pin.id));
  assert.equal(live.candidates.length, 16);
  assert(cost(live.prompt) <= 16000);
});

for (const evidence of [
  receipt,
  "Jade turnstile: ticket not accepted",
  "Jade turnstile manual: ticket accepted for printing",
  "Inspection complete: ticket accepted",
  "Cobalt conveyor: ticket accepted",
]) {
  test(`pending and declined: ${evidence}`, async (t) => {
    const { db, k, add, turn, offers } = setup(t, true);
    add(`task: ${task}`);
    await k.drain();
    const [old] = db.records({ limit: 1 });
    const project = () => k.project(2600, task, false);
    assert.doesNotMatch(project().recall, /RECHECK/);
    turn("z".repeat(32768));
    const id = turn(evidence);
    turn("routine scan");
    const before = project();
    assert.match(before.recall, /RECHECK \(pending .*task\/proposed.*Check jade turnstile/);
    assert(before.used <= 2600);
    assert.equal(project(), before);
    await k.drain();
    const after = project();
    assert.match(after.recall, /RECHECK \(later .*task\/proposed.*Check jade turnstile/);
    if (evidence.startsWith("Jade")) assert(after.recall.includes(`${id}#0; possible overlap`));
    else assert.match(after.recall, /link unknown/);
    if (evidence === receipt) assert.equal(offers.length, 1);
    assert.deepEqual(db.history(old.id), [old]);
  });
}

test("optional automatic recall qualifies an open proposal and reuses identical observations", async (t) => {
  const { k, add } = setup(t, true);
  add(`task: ${task}`);
  await k.drain();
  const project = () => k.project(2600, undefined, false);
  add(receipt);
  k.advance();
  const prior = project();
  assert.match(prior.recall, /RECHECK \(pending .*task\/proposed/);
  for (let i = 0; i < 3; i++) {
    add(receipt);
    k.advance();
    assert.equal(project(), prior);
  }
  await k.drain();
  assert.match(project().recall, /RECHECK \(later .*task\/proposed/);
});

test("automatic refocus after a renamed observation warns once, not against each unrelated obligation", async (t) => {
  const { k, add, turn, db } = setup(t, true);
  add(`task: ${task}`);
  await k.drain();
  for (let i = 0; i < 10; i++) add(`obligation: account for shipment ${i}`);
  await k.drain();
  turn("z".repeat(32768));
  const id = turn("Inspection complete: ticket accepted");
  turn("routine scan");
  add(task, "user");
  k.advance();
  for (const state of ["pending", "later"]) {
    const p = k.project(2600, undefined, false);
    assert(p.recall.includes(`RECHECK (${state} toolResult ${id}#0; link unknown)`), p.recall);
    assert.match(p.recall, /link unknown.*task\/proposed.*Check jade turnstile/);
    assert.equal(p.recall.match(/RECHECK/g)?.length, 1);
    await k.drain();
  }
  const p = k.project();
  assert.equal(p.summary.match(/obligation\/proposed/g)?.length, 10);
  assert.equal(db.records({ frontier: true, limit: 20 }).length, 11);
});
