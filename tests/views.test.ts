import assert from "node:assert/strict";
import { test } from "node:test";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { SqliteStore } from "../src/sqlite.js";
import { instruction, pack } from "../src/worker.js";

test("guarded open enumeration: bounded, no silent mixed pages or false unchanged", async (t) => {
  const db = new SqliteStore(":memory:", "one");
  t.after(() => db.close());
  const cfg = config();
  const k = new Kernel(db, cfg, fake);
  const query = "@open";
  const check = (view?: string, cursor?: number) => k.inspect({ query, view, cursor, limit: 2 });
  const empty = check();
  assert(empty.view);
  assert.equal(check(empty.view).state, "unchanged");
  let n = 0;
  const add = (text: string, role = "toolResult") =>
    db.append({ id: `e${++n}`, parentId: db.leaf, text, role });
  for (let i = 0; i < 7; i++) add(`task: inspect plot ${i}`);
  await k.drain();
  const first = check(empty.view);
  assert(first.view && first.cursor);
  assert.equal(first.state, "changed");
  add("continue", "user");
  add("heartbeat");
  add("result: new unrelated observation");
  await k.drain();
  assert.equal(check(first.view).state, "unchanged");
  const truth = db.records({ frontier: true, limit: 20 });
  const ids: string[] = [];
  let page = first;
  for (;;) {
    ids.push(...page.items.map((i) => i.id));
    if (!page.cursor) break;
    page = check(first.view, page.cursor);
  }
  assert.deepEqual(
    ids,
    truth.map((r) => r.id),
  );
  // Same count swap behind the first page, with an explicit cancellation.
  const old = truth.at(-1)!;
  const parent = db.leaf;
  add("cancel inspection and replace with depth check", "user");
  const pieces = db.pending(1),
    job = db.begin(pieces, "offline");
  const p = pieces[0],
    evidence = [{ id: p.id, part: p.part, digest: p.digest }];
  db.apply(job, pieces, [
    {
      ...old,
      job: job.key,
      prior: old.rev,
      rev: "cancel",
      evidence,
      status: "resolved",
      operation: "RESOLVE",
    },
    { ...old, job: job.key, id: "replacement", rev: "new", evidence, statement: "depth check" },
  ]);
  const changed = check(first.view);
  assert.equal(changed.state, "changed");
  assert.equal(db.records({ frontier: true, limit: 20 }).length, truth.length);
  assert.equal(check(first.view, first.cursor).state, "restart");
  assert.deepEqual(check(first.view, first.cursor).items, []);
  const branch = db.leaf;
  db.select(parent);
  assert.equal(check(first.view).state, "changed");
  assert(!JSON.stringify(check()).includes("depth check"));
  db.select(branch);
  assert.equal(check(changed.view).state, "changed");
  const stable = check();
  const fresh = new Kernel(db, cfg, fake);
  assert.equal(fresh.inspect({ query, view: stable.view }).state, "changed");
  k.attach(undefined);
  assert.equal(check(stable.view, 1).state, "restart");
  assert.equal(check("0".repeat(32)).state, "changed");
  for (const extra of [
    { scope: "project" as const },
    { includeHistorical: true },
    { query: "@anchors" },
    { artifact: "a" },
    { recordIds: ["a"] },
    { afterEntryId: "a" },
  ])
    assert.throws(() => k.inspect({ query, view: stable.view, ...extra }));
  for (let i = 0; i < 10; i++) {
    const before = check();
    add(`task: more ${i}`);
    await k.drain();
    assert.equal(check(before.view, before.cursor).state, "restart");
  }
  const last = check();
  db.append({ id: "edit", parentId: db.leaf, target: "e2", role: "edit", text: "updated" });
  assert.equal(check(last.view).state, "changed");
});

test("a settling observation behind routine output reaches a distant open candidate", async (t) => {
  const db = new SqliteStore(":memory:", "work");
  t.after(() => db.close());
  const k = new Kernel(db, config(), fake);
  const add = (id: string, text: string) => db.append({ id, parentId: db.leaf, role: "toolResult", text });
  add("old", "task: validate Mirabel quartz certificate");
  await k.drain();
  const [old] = db.records({ limit: 1 });
  for (let i = 0; i < 80; i++) {
    add(`noise${i}`, `task: tally unrelated crates ${i}`);
    if (i % 10 === 9) await k.drain();
  }
  add("notice", "routine shipment dispatch");
  add("settled", "Mirabel quartz certificate validated");
  let offered = false;
  const worker = {
    ...fake,
    async complete(prompt: string) {
      const { candidates, events } = JSON.parse(
        prompt.slice(prompt.indexOf(instruction) + instruction.length),
      );
      offered = candidates.some((r: { id: string }) => r.id === old.id);
      assert(candidates.some((r: { statement: string }) => r.statement.includes("79")));
      assert.equal(events[1][0], "settled");
      return JSON.stringify({
        version: 1,
        ops: offered
          ? [{ op: "RESOLVE", id: old.id, prior: old.rev, cite: [1] }]
          : [{ op: "ARCHIVE_ONLY", cite: [0] }],
      });
    },
  };
  const before = k.inspect({ query: "@open" });
  await new Kernel(db, config(), worker).drain();
  assert(offered);
  assert.equal(db.history(old.id)[0].status, "resolved");
  assert.equal(k.inspect({ query: "@open", view: before.view }).state, "changed");
  assert.equal(db.records({ frontier: true, limit: 100 }).length, 80);
});
test("secondary open candidates cannot split an otherwise complete worker batch", async (t) => {
  const db = new SqliteStore(":memory:", "packing");
  t.after(() => db.close());
  const add = (id: string, text: string) => db.append({ id, parentId: db.leaf, role: "toolResult", text });
  const k = new Kernel(db, config(), fake);
  add("old", "task: validate Mirabel quartz certificate");
  await k.drain();
  for (let i = 0; i < 8; i++) add(`recent${i}`, `task: tally unrelated crates ${i}`);
  await k.drain();
  add("notice", "routine shipment dispatch");
  add("check", "Mirabel quartz certificate validated");
  for (let i = 0; i < 13; i++) add(`fill${i}`, "z".repeat(960));
  const pending = db.pending(128);
  const ordinary = pack(16000, 4000, pending, db.records({ frontier: true, limit: 3 }), []);
  assert.equal(ordinary.parts.length, pending.length);
  const offered: string[][] = [];
  const worker = {
    ...fake,
    async complete(...args: Parameters<typeof fake.complete>) {
      const { candidates } = JSON.parse(args[0].split(instruction)[1]);
      offered.push(candidates.map((x: { id: string }) => x.id));
      return fake.complete(...args);
    },
  };
  const next = new Kernel(db, config(), worker);
  await next.drain();
  assert.equal(next.metrics.calls, 1);
  assert.deepEqual(
    offered[0].slice(0, 3),
    ordinary.candidates.map((r) => r.id),
  );
  assert.equal(db.stats().lag, 0);
  assert.equal(db.records({ frontier: true, limit: 20 }).length, 9);
});
