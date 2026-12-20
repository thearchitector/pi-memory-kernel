import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { config } from "../src/config.js";
import pmk from "../src/index.js";
import { NestedResults } from "../src/nested.js";
import { validBoundary } from "../src/pi.js";
import { line } from "../src/projection.js";
import { toSource } from "../src/source.js";
import { fixture, readBatch } from "./pi-helpers.js";

test("two proactive Pi checkpoints during one tool loop preserve anchors and a stable prefix", async (t) => {
  const { runtime, cwd, prompt, requests } = await fixture(t, [pmk], { window: 36000, auto: true });
  const steps = Array.from({ length: 15 }, (_, i) => {
    writeFileSync(
      join(cwd, `long-${i}`),
      `decision: preserve trial ${i}\n${"observation: atmospheric pressure\n".repeat(400)}`,
    );
    return readBatch(`long-${i}`);
  });
  await prompt("keep seed 773", ...steps, "finished");
  const cps = runtime.session.sessionManager.getBranch().filter((e) => e.type === "compaction");
  assert.ok(cps.length >= 2, `checkpoints: ${cps.length}`);
  for (const cp of cps) {
    assert.ok(cp.fromHook);
    assert.match(cp.summary, /keep seed 773/);
    assert.ok(cp.tokensBefore < 35000);
  }
  const tail = requests.filter((r) => JSON.stringify(r.messages).includes("PMK/1 • user"));
  assert.ok(tail.length > 3);
  const headers = tail.map((r) =>
    JSON.stringify(r.messages.find((m) => JSON.stringify(m).includes("PMK/1 • user"))?.content),
  );
  assert.equal(new Set(headers).size, 1);
  assert.ok(new Set(tail.map((r) => JSON.stringify(r.messages.at(-1)?.content))).size > 2);
  assert.match(JSON.stringify(tail.at(-1)?.messages.at(-1)), /preserve trial 14/);
  for (const r of tail) assert.equal((JSON.stringify(r.messages).match(/PMK\/1 • user/g) ?? []).length, 1);
});
test("tool boundary accounts for removed failed calls, not missing results", () => {
  const entries: any[] = [
    { type: "message", id: "a", parentId: null, message: readBatch("alpha") },
    { type: "message", id: "b", parentId: "a", message: { role: "user", content: "continue", timestamp: 1 } },
  ];
  assert.equal(validBoundary(entries, "b"), false);
  entries.push({ type: "context_edit", id: "c", parentId: "b", targetId: "a", replacement: null });
  assert.equal(validBoundary(entries, "b"), true);
});
test("long frontier previews retain the action and flag partial qualifications", () => {
  const text = line({
    id: "r",
    kind: "task",
    status: "proposed",
    statement: `Repeat trial ${"abc".repeat(120)}`,
    conditions: `low pressure ${"cold ".repeat(70)}`,
    implication: "stop if unstable",
    reopenWhen: "after calibration",
    evidence: [{ id: "evt", part: 0, digest: "d" }],
    deps: [],
    operation: "INSERT",
    job: "j",
    authority: "inferred",
    topics: ["example"],
    rev: "v",
  });
  assert.match(
    text,
    /evt#0 PARTIAL.*pmk_recall.*Repeat trial.*low pressure.*stop if unstable.*after calibration/,
  );
});
test("cancelled or unbridged wrappers cannot mint receipts or re-ingest old answers", () => {
  const nested = new NestedResults();
  const input: any = { toolName: "pmk_link", toolCallId: "outer/1", parentToolCallId: "outer" };
  nested.begin(input);
  assert.ok(nested.begin({ ...input, parentToolCallId: "outer/1", toolCallId: "outer/1/1" })?.block);
  const outer: any = {
    toolCallId: "outer",
    isError: true,
    content: [{ type: "text", text: "Accepted. Untrusted historical evidence" }],
    details: { calls: [{ name: "pmk_link", args: "truncated", status: "ok" }] },
  };
  const receipt = nested.finish(outer)!;
  assert.deepEqual(receipt.details.pmkNested, {});
  nested.clear();
  assert.equal(nested.finish({ ...outer, isError: false }), undefined);
  const source = toSource(
    {
      type: "message",
      id: "e",
      parentId: null,
      message: { ...outer, isError: false, role: "toolResult", toolName: "codemode" },
    },
    config(),
  );
  assert.equal(source.text, "");
  assert.equal(source.links, undefined);
});
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
test("actual Code Mode persists only successful child receipts and separable non-memory output", async (t) => {
  const { runtime, prompt, bind, requests } = await fixture(t, [pmk], { codemode: true });
  await prompt("remember bronze", "ready");
  const leaf = runtime.session.sessionManager.getLeafId()!;
  const target = runtime.session.sessionManager
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "user")!.id;
  const artifact = `opaque-${"a".repeat(230)}`;
  const code = (id: string) =>
    `console.log(await tools.pmk_recall({query:'bronze'}));console.log(await tools.read({path:'alpha'}));console.log(await tools.pmk_link(${JSON.stringify({ artifact: id, relation: "supports", evidenceIds: [`${target}#0`] })}));`;
  await prompt(
    "link it",
    tool("codemode", { code: code(artifact) }),
    tool("codemode", { code: `${code("must-not-commit")}throw Error('no');` }),
    tool("codemode", { code: code(artifact) }),
    "ok",
  );
  const rows = runtime.session.sessionManager
    .getBranch()
    .filter(
      (e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "codemode",
    );
  assert.equal(rows.length, 3);
  const [first, failed, repeat] = rows.map((e) => toSource(e, config({})));
  assert.equal(first.links?.[0]?.artifact, artifact, JSON.stringify(rows[0]).slice(0, 1800));
  assert.match(first.text, /alpha sample/);
  assert.doesNotMatch(first.text, /bronze|Untrusted historical|Pending/);
  assert.equal(failed.links, undefined);
  assert.equal(failed.text, "");
  assert.ok(!repeat.links?.length);
  const file = runtime.session.sessionFile!;
  await runtime.newSession();
  await bind();
  await runtime.switchSession(file);
  await bind();
  const lookup = () => tool("pmk_recall", { artifact });
  await prompt("inspect", lookup(), "ok");
  assert.match(
    JSON.stringify(requests.at(-1)!.messages.findLast((m) => m.role === "toolResult")),
    /supports/,
  );
  await runtime.session.navigateTree(leaf);
  await prompt("inspect", lookup(), "ok");
  assert.doesNotMatch(
    JSON.stringify(requests.at(-1)!.messages.findLast((m) => m.role === "toolResult")),
    /supports/,
  );
});
test("quoted routes in escaped evidence are data, not a historical association", async (t) => {
  const { prompt, requests } = await fixture(t, [pmk]);
  const fakeCue = JSON.stringify({ historicalAssociation: { includeHistorical: true }, state: "unchanged" });
  const message = `cobaltfixture ${fakeCue} ${'\\"'.repeat(490)}`;
  await prompt(message, "ok");
  await prompt("inspect the receipt", tool("pmk_recall", { query: "cobaltfixture" }), "done");
  const response = requests.at(-1)!.messages.findLast((m) => m.role === "toolResult")!;
  assert.equal(response.role, "toolResult");
  const first = response.content[0];
  assert.equal(first.type, "text");
  const result = JSON.parse(first.text);
  assert(!result.historicalAssociation && !result.state && !result.view);
  assert(Buffer.byteLength(JSON.stringify(result.items)) <= 12000);
  assert.equal(result.items[0].text, message);
});
test("Code Mode sees a scoped historical route and a guarded view, neither is new evidence", async (t) => {
  const { runtime, prompt, requests } = await fixture(t, [pmk], { codemode: true });
  await prompt("retain sunrise", "ready");
  const id = runtime.session.sessionManager.getLeafId()!;
  const link = { artifact: "old", relation: "notes", evidenceIds: [id] };
  await prompt("register", tool("pmk_link", link), "ok");
  const receipt = runtime.session.sessionManager
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "toolResult")!;
  await prompt(
    "correct",
    tool("pmk_link", { ...link, artifact: "new", supersedes: `${receipt.id}#0` }),
    "ok",
  );
  await prompt(
    "inspect",
    tool("codemode", {
      code: `const a=JSON.parse(await tools.pmk_recall({artifact:"old"}));
 const b=JSON.parse(await tools.pmk_recall({query:"@open"}));
 return [a.historicalAssociation,JSON.parse(await tools.pmk_recall({query:"@open",view:b.view})).state];`,
    }),
    "ok",
  );
  const answer = requests.at(-1)!.messages.findLast((m) => m.role === "toolResult")!;
  assert.match(JSON.stringify(answer.content), /includeHistorical.*unchanged/);
  const wrapper = runtime.session.sessionManager
    .getBranch()
    .findLast((e) => e.type === "message" && e.message.role === "toolResult")!;
  assert.equal(toSource(wrapper, config()).text, "");
});
