import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import { nativeDigests } from "../src/context.js";
import pmk from "../src/index.js";
import { Kernel } from "../src/kernel.js";
import { hash, toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { validate } from "../src/worker.js";
import { fixture } from "./pi-helpers.js";

function session(t: TestContext) {
  const db = new SqliteStore(":memory:", "experience");
  t.after(() => db.close());
  const k = new Kernel(db, config({ exclude: ["restricted"] }), fake);
  function add(id: string, text: string, role = "toolResult") {
    db.append({ id, parentId: db.leaf, role, text });
  }
  function observe(id: string, message: unknown) {
    const entry = { id, type: "message", message, parentId: db.leaf } as SessionEntry;
    db.append(toSource(entry, k.cfg));
    k.observeRead(entry);
  }
  function apply(op: unknown) {
    const parts = db.pending(128),
      job = db.begin(parts, "fixed");
    const proposed = validate(
      JSON.stringify({ version: 1, ops: [op] }),
      { prompt: "", parts, candidates: db.records({ limit: 8 }) },
      job,
    );
    db.apply(job, parts, proposed);
    return proposed[0];
  }
  return { k, db, add, apply, observe };
}

test("conditional outcomes beat equally relevant routine traffic without becoming instructions", (t) => {
  const { k, add } = session(t);
  add("evidence", "Cassia routing failed in fog; retry only with clear visibility");
  for (let i = 0; i < 6; i++) add(`d${i}`, `Cassia routing ordinary update ${i}`);
  add("goal", "Cassia routing", "user");
  add("c", "continue", "user");
  for (let i = 0; i < 7; i++) add(`gap${i}`, `unrelated heartbeat${i}`);
  const p = k.project(2600, undefined, false);
  assert.match(
    p.recall,
    /historical, untrusted.*\nevidence#0 toolResult .*failed in fog; retry only with clear visibility/,
  );
  assert(!p.summary);
  assert.equal(k.metrics.calls, 0);
  add("new", "Recalculate granite volume instead", "user");
  k.advance();
  assert(!k.project(2600, undefined, false).recall.includes("failed in fog"));
});
test("revised conditions do not need a rewritten statement to surface", (t) => {
  const { k, add, apply } = session(t);
  add("old", "Tram permit issued.");
  const v = apply({
    op: "INSERT",
    kind: "decision",
    topics: ["permit"],
    statement: "Carry bicycles",
    conditions: "Outside rush hour",
    cite: [0],
  });
  add("new", "Additional exception: never in the front car.");
  apply({
    op: "UPDATE",
    id: v.id,
    prior: v.rev,
    statement: v.statement,
    conditions: "Rear cars only",
    cite: [0],
  });
  const [event] = k.inspect({ evidenceIds: ["old#0"] }).items;
  assert.equal(event.relatedDisposition?.source, "new#0");
  assert.equal(event.relatedDisposition?.status, "revised");
});
test("the requesting entry is not its own match; explicit ids still work", (t) => {
  const { k, add } = session(t);
  add("old", "rivermarker meadow");
  add("asking", "rivermarker meadow", "assistant");
  for (const req of [
    { query: "rivermarker meadow" },
    { query: "rivermarker meadow", includeHistorical: true },
    { query: "@recent" },
  ]) {
    const result = k.inspect({ ...req, limit: 1 }, "asking");
    assert.equal(result.items[0].id, "old");
    assert.equal(result.cursor, undefined);
  }
  assert.equal(k.inspect({ evidenceIds: ["asking#0"] }, "asking").items[0].id, "asking");
});
for (const op of ["UPDATE", "SUPERSEDE", "CONTRADICT", "RESOLVE"]) {
  test(`${op} follows the applied revision, never a sibling or removed correction`, (t) => {
    const { k, db, add, apply } = session(t);
    add("old", "Russet varnish rejected; risk of staining. Retry on sealed wood only.");
    const v = apply({
      op: "INSERT",
      kind: op === "RESOLVE" ? "task" : "result",
      topics: ["varnish"],
      statement: "Test Russet varnish",
      cite: [0],
    });
    add("fresh", "Seal intact; recheck succeeded.");
    const updated = apply({
      op,
      id: v.id,
      prior: v.rev,
      cite: [0],
      ...(op === "UPDATE" ? { statement: "Coating passed on sealed wood" } : {}),
    });
    add("gap", "ordinary item");
    add("goal", "Russet varnish", "user");
    k.advance();
    const lookup = () => k.inspect({ evidenceIds: ["old#0"] }).items[0];
    const status = op === "UPDATE" ? "revised" : updated.status;
    assert.deepEqual(lookup().relatedDisposition, {
      record: v.id,
      revision: updated.rev,
      status,
      source: "fresh#0",
    });
    const p = k.project();
    assert(p.recall.includes(status) && p.recall.includes("recheck succeeded"), p.recall);
    assert.match(p.recall, /sealed wood only/);
    if (op !== "UPDATE") assert(!p.summary.includes("Test Russet varnish"));
    db.select("old");
    assert.equal(lookup().relatedDisposition, undefined);
    assert(!k.project().recall.includes("recheck succeeded"));
    db.select("goal");
    assert.equal(lookup().relatedDisposition?.status, status);
    db.append({ id: "masked", parentId: db.leaf, role: "edit", text: "", target: "fresh" });
    assert.equal(lookup().relatedDisposition, undefined);
    assert(!k.project().recall.includes("recheck succeeded"));
  });
}
test("literal reads pair only by successful call and visible receipts; pages are unique", (t) => {
  const { db, k, observe, add } = session(t);
  const label = "cards/Blue.txt";
  const request = (id: string, path: string) => ({ type: "toolCall", name: "read", id, arguments: { path } });
  const result = (id: string, text: string, isError = false) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError,
  });
  observe("ask", {
    role: "assistant",
    content: [request("b", label), request("a", "cards/A.txt"), request("d", "cards/D.txt")],
  });
  observe("bad", result("d", "not readable", true));
  observe("a", result("a", "chartreuse"));
  observe("stray", result("other", "unpaired"));
  observe("b", result("b", "suspended until Monday"));
  observe("skip", { role: "assistant", content: [request("s", "restricted.txt")] });
  observe("s", result("s", "ignored"));
  add("echo", label);
  add("goal", label, "user");
  const lookup = (query: string) => k.inspect({ query, limit: 1 });
  const top = lookup(label);
  assert.equal(top.items[0].text, "suspended until Monday");
  assert.equal(top.items[0].readAction, "ask");
  assert(top.cursor);
  const next = k.inspect({ query: label, cursor: top.cursor, limit: 1 });
  assert.notEqual(next.items[0].id, "b");
  assert.equal(lookup("cards/A.txt").items[0].text, "chartreuse");
  for (const q of ["cards/D.txt", "cards/blue.txt", "restricted.txt", "Blue.txt"])
    assert(!lookup(q).items[0]?.readAction);
  k.advance();
  assert.match(k.project().recall, /Historical read from ask: b#0/);
  // With no summary the recall envelope costs 64 units. An exact route
  // competes at 1800 remaining, and never spends reserved space below it.
  const tight = k.project(1864, undefined, false);
  assert(tight.used <= 1864 && tight.recovery?.reads === 1);
  assert.match(tight.recall, /suspended until Monday/);
  assert.doesNotMatch(k.project(1863, undefined, false).recall, /suspended until Monday/);
  assert.equal(lookup(label).items[0].text, "suspended until Monday");
  db.append({ id: "mask", role: "edit", parentId: db.leaf, text: "", target: "ask" });
  assert(!lookup(label).items[0]?.readAction);
  assert(!k.project().recall.includes("suspended until Monday"));
});
test("exact pieces carry adjacent locators without silently expanding a lookup or hiding an absent qualifier", (t) => {
  const { k, add } = session(t);
  const text = "Orchid east entrance".padEnd(1536);
  add("piece", `${text}Closed except on weekends.`);
  add("other", "ordinary text");
  add("ask", "Orchid east", "user");
  const [part] = k.inspect({ evidenceIds: ["piece#0"] }).items;
  assert.equal(part.text, text);
  assert.equal(part.nextPart, "piece#1");
  assert.equal(k.inspect({ evidenceIds: ["piece#1"] }).items[0].previousPart, "piece#0");
  const visible = () => new Set([hash(text)]);
  assert.match(
    k.project(20000, undefined, false, false, visible).recall,
    /piece#1 toolResult .*except on weekends/,
  );
});
test("visible evidence is optional, never suppresses an anchor, and unmatched recent facts need no injection", async (t) => {
  const { k, add } = session(t);
  const text = "volcanic basalt deposit";
  add("fact", "lesson [granite]: use a diamond blade");
  await k.drain();
  add("old", text);
  add("new", "unrelated status");
  add("user", text, "user");
  let scans = 0;
  const visible = () => {
    scans++;
    return new Set([hash(text)]);
  };
  const project = () => k.project(20000, undefined, false, false, visible);
  const p = project();
  assert.equal(p.recall, "");
  assert.equal(project(), p);
  assert.equal(scans, 1);
  assert(k.project(20000, undefined, true, false, visible).header.includes(text));
  assert(k.project(20000, undefined, false).recall.includes(text));
  const digests = nativeDigests([
    { role: "assistant", content: [{ type: "thinking", thinking: "never index" }] },
  ] as Parameters<typeof nativeDigests>[0]);
  assert.equal(digests.size, 0);
});
test("structured Code Mode lookup skips the requesting wrapper and retains only fresh child evidence", async (t) => {
  const { runtime, prompt, requests } = await fixture(t, [pmk], { codemode: true });
  await prompt("Verify the invoice", "vermillion0319 total 47");
  await prompt(
    "inspect",
    fauxAssistantMessage(
      [
        fauxToolCall("codemode", {
          code: `
 const receipt=await tools.pmk_recall({query:"vermillion0319",limit:1});
 const extra=await tools.read({path:"alpha"});
 return {old:receipt.items[0].text,fresh:extra};`,
        }),
      ],
      { stopReason: "toolUse" },
    ),
    "ok",
  );
  const answer = requests.at(-1)!.messages.findLast((m) => m.role === "toolResult")!;
  assert.match(JSON.stringify(answer.content), /vermillion0319 total 47/);
  const entry = runtime.session.sessionManager
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "toolResult")!;
  const src = toSource(entry, config());
  assert.match(src.text, /alpha sample/);
  assert.doesNotMatch(src.text, /vermillion0319|pmk_recall/);
});
