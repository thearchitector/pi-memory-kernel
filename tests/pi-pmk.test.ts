import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import pmk from "../src/index.js";
import { fixture, readBatch } from "./pi-helpers.js";

test("PMK installed in Pi: compact a split batch, resume, recall, and preserve provider roles", async (t) => {
  const { runtime, prompt, bind, requests } = await fixture(t, [pmk], { authorize: true, keep: 535 });
  await prompt("preserve seed 179", readBatch("alpha", "beta"), "task [audit]: cross-check alpha and beta");
  await runtime.session.compact();
  const cp = runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!;
  assert.ok(cp.fromHook);
  assert.match(cp.summary, /PMK\/1/);
  assert.match(cp.summary, /seed 179/);
  assert.match(cp.summary, /cross-check/);
  const file = runtime.session.sessionFile!;
  await runtime.newSession();
  await bind();
  await runtime.switchSession(file);
  await bind();
  await prompt(
    "look up alpha",
    fauxAssistantMessage([fauxToolCall("pmk_recall", { query: "alpha" })], { stopReason: "toolUse" }),
    "ok",
  );
  const messages = requests.at(-1)!.messages;
  assert.match(JSON.stringify(messages), /Untrusted historical evidence/);
  assert.equal((JSON.stringify(messages).match(/PMK\/1 • user/g) ?? []).length, 1);
  assert.deepEqual(
    messages.filter((m) => m.role === "toolResult").map((m) => m.toolName),
    ["read", "read", "pmk_recall"],
  );
  assert.doesNotMatch(readFileSync(file, "utf8"), /PMK\/1 recall/);
});
test("authorized configured worker uses actual Pi provider completion, separately from the agent stream", async (t) => {
  const fx = await fixture(t, [pmk], { authorize: true, registryWorker: true });
  let calls = 0;
  fx.worker.appendResponses(
    Array.from({ length: 4 }, () => (context: any, options: any) => {
      assert.equal(context.messages.length, 1);
      assert.match(context.messages[0].content, /PMK\/1/);
      assert.equal(options.maxRetries, 0);
      assert.equal(options.maxTokens, 4000);
      assert.ok(!context.tools);
      calls++;
      return fauxAssistantMessage(
        '{"version":1,"ops":[{"op":"INSERT","kind":"decision","topics":["probe"],"statement":"probe registry accepted","cite":[0]}]}',
      );
    }),
  );
  await fx.prompt("preserve seed 179", readBatch("alpha", "beta"), "done");
  await fx.runtime.session.compact();
  assert.ok(calls > 0);
  assert.match(
    fx.runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!.summary,
    /probe registry accepted/,
  );
});
test("PMK noninteractive first run delegates to native Pi", async (t) => {
  const fx = await fixture(t, [pmk]);
  await fx.prompt("read", readBatch("alpha", "beta"), "done");
  fx.queue("native summary");
  await fx.runtime.session.compact();
  assert.match(
    fx.runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!.summary,
    /native summary/,
  );
});
test("PMK keeps edited and abandoned content out of current tool/automatic recall on tree and fork", async (t) => {
  const { runtime, prompt, requests, bind } = await fixture(
    t,
    [
      pmk,
      (pi) => {
        pi.on("turn_end", (e) => {
          if (JSON.stringify(e.message).includes("edit-cobalt"))
            return {
              entries: [
                ...e.entries,
                { type: "context_edit", targetId: e.messageEntryId, replacement: { content: "corrected" } },
              ],
            };
        });
      },
    ],
    { authorize: true },
  );
  await prompt("start", "decision: edit-cobalt");
  const shared = runtime.session.sessionManager.getLeafId()!;
  await prompt("go", "lesson: cobalt-branch");
  await runtime.session.navigateTree(shared);
  const recall = fauxAssistantMessage(
    [fauxToolCall("pmk_recall", { query: "cobalt", includeHistorical: true })],
    { stopReason: "toolUse" },
  );
  await prompt("cobalt", recall, "done");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /edit-cobalt|cobalt-branch/);
  await runtime.fork(shared, { position: "at" });
  await bind();
  await prompt("cobalt", recall, "done");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /edit-cobalt|cobalt-branch/);
});
