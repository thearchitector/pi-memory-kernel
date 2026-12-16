import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { prepareLinks } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { Runtime } from "../src/pi.js";

const valid = JSON.stringify({ version: 1, ops: [{ op: "ARCHIVE_ONLY", cite: [0] }] });
function setup(t: TestContext, reply: (call: number) => Promise<string>) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const entries: any[] = [];
  const add = (id: string, message: object) =>
    entries.push({ id, type: "message", parentId: entries.at(-1)?.id ?? null, message });
  let calls = 0;
  const ctx: any = {
    sessionManager: {
      getSessionId: () => "synthetic",
      getSessionFile: () => undefined,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getBranch: () => entries,
      getEntry: (id: string) => entries.find((e) => e.id === id),
    },
    model: { provider: "mock", id: "test", contextWindow: 128000, maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => ({
        result: async () => ({
          usage: {},
          content: [{ type: "text", text: await reply(++calls) }],
          stopReason: "stop",
        }),
      }),
    },
    getSystemPrompt: () => "",
    ui: { notify() {}, setStatus() {} },
  };
  const r = new Runtime(ctx, config(), { root: "", parent: "", valid: () => true });
  t.after(() => r.close());
  const compact = (signal = new AbortController().signal) => {
    const event: any = {
      signal,
      reason: "threshold",
      branchEntries: entries,
      preparation: { firstKeptEntryId: entries[0].id, tokensBefore: 10000 },
    };
    return r.compact(event, ctx, { getAllTools: () => [] } as any);
  };
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await flush();
  };
  return { r, ctx, entries, add, compact, tick, calls: () => calls, status: () => r.status(ctx) };
}

test("checkpoint failure backs off once; archive stays searchable, coverage catches up after retry", async (t) => {
  const { r, ctx, add, compact, tick, calls, status } = setup(t, async (n) => {
    if (n === 1) throw Error("sensitive failure");
    return valid;
  });
  add("a", { role: "user", content: "investigate quartz" });
  assert.equal(status().evidenceLag, 1);
  assert.equal(await compact(), undefined);
  assert.equal(status().workerHealth.state, "backoff");
  assert.equal(status().workerHealth.lastFailure, "provider");
  assert.equal(status().evidenceCoverage, 1);
  assert.equal(status().evidenceLag, 0);
  assert.equal(status().semanticCoverage, 0);
  assert.equal(status().semanticLag, 1);
  assert.equal(r.kernel.inspect({ evidenceIds: ["a"] }).items[0].text, "investigate quartz");
  assert.doesNotMatch(JSON.stringify(status()), /sensitive|quartz/);
  await tick(59999);
  r.maintain(ctx);
  assert.equal(await compact(), undefined);
  assert.equal(calls(), 1);
  await tick(2);
  assert.equal(calls(), 2);
  assert.equal(status().workerHealth.state, "closed");
  assert.ok(status().semanticCoverage > 0);
  assert.equal(status().semanticLag, 0);
  assert.ok((await compact())?.compaction);
  assert.equal(calls(), 2);
});

test("persistent failure stops timers; one shared half-open call, no format retry, then recovery", async (t) => {
  const probe = Promise.withResolvers<string>();
  const { r, ctx, add, compact, tick, calls, status } = setup(t, async (n) => {
    if (n <= 2) throw Error("offline");
    return n === 3 ? probe.promise : valid;
  });
  add("a", { role: "user", content: "goal" });
  r.sync(ctx);
  r.maintain(ctx);
  assert.equal(await compact(), undefined);
  assert.equal(status().workerHealth.consecutiveFailures, 1);
  await tick(60001);
  assert.equal(status().workerHealth.state, "open");
  assert.equal(status().optionalRecall, false);
  assert.equal(await compact(), undefined);
  for (let i = 0; i < 5; i++) await tick(3600000);
  assert.equal(calls(), 2);
  add("b", { role: "user", content: "new goal" });
  r.sync(ctx);
  r.maintain(ctx);
  r.maintain(ctx);
  const joined = compact();
  assert.equal(status().workerHealth.state, "half-open");
  assert.equal(calls(), 3);
  probe.resolve("not JSON");
  assert.equal(await joined, undefined);
  assert.equal(status().workerHealth.consecutiveFailures, 3);
  assert.equal(status().workerHealth.lastFailure, "json");
  assert.equal(status().semanticLag, 2);
  assert.equal(calls(), 3);
  await tick(899999);
  assert.equal(await compact(), undefined);
  await tick(1);
  assert.equal(calls(), 3);
  assert.ok((await compact())?.compaction);
  assert.equal(calls(), 4);
  assert.equal(status().workerHealth.state, "closed");
  assert.equal(status().optionalRecall, true);
  assert.equal(status().semanticLag, 0);
});

test("open circuit permits mechanical outcomes and zero-piece receipts, not pending evidence", async (t) => {
  const { r, ctx, entries, add, compact, calls, tick, status } = setup(t, async (n) => {
    if (n === 1) return valid;
    throw Error("offline");
  });
  const call = (id: string, name: string) =>
    add(id, { role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
  call("b", "task");
  r.sync(ctx);
  r.maintain(ctx);
  await flush();
  add("a", { role: "toolResult", toolCallId: "b", toolName: "task", content: "unexpected result" });
  assert.equal(await compact(), undefined);
  await tick(60001);
  assert.equal(status().workerHealth.state, "open");
  assert.equal(await compact(), undefined);
  // Switch to a sibling where the only unprocessed piece is a mechanical acknowledgment.
  entries.pop();
  r.sync(ctx, true);
  add("c", { role: "toolResult", toolCallId: "b", toolName: "task", content: "ok" });
  assert.ok((await compact())?.compaction);
  const cursor = status().semanticCoverage;
  assert.ok(cursor > 0);
  const pmkLinks = prepareLinks(r.db, r.c, { evidenceIds: ["c"], artifact: "report", relation: "supports" });
  call("d", "pmk_link");
  add("e", {
    role: "toolResult",
    toolName: "pmk_link",
    toolCallId: "d",
    details: { pmkLinks },
    content: "linked",
  });
  assert.ok((await compact())?.compaction);
  assert.equal(status().evidenceCoverage, 4);
  assert.equal(status().semanticCoverage, cursor);
  assert.equal(status().semanticLag, 0);
  assert.equal(status().workerHealth.state, "open");
  assert.equal(r.kernel.inspect({ artifact: "report" }).items.length, 1);
  await tick(900001);
  r.maintain(ctx);
  await flush();
  assert.equal(status().workerHealth.state, "open");
  assert.equal(calls(), 3);
});

test("user cancellation is not worker failure, and closing cancels the transient retry", async (t) => {
  const { r, add, compact, tick, calls, status } = setup(t, async (n) => {
    if (n === 1) return new Promise(() => {});
    throw Error("offline");
  });
  add("a", { role: "user", content: "goal" });
  const controller = new AbortController();
  const pending = compact(controller.signal);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(status().workerHealth.consecutiveFailures, 0);
  assert.equal(await compact(), undefined);
  assert.equal(status().workerHealth.state, "backoff");
  await r.close();
  await tick(900000);
  assert.equal(calls(), 2);
});

test("checkpoint deadline counts once even when it interrupts background work", async (t) => {
  const { r, ctx, add, compact, status, calls, tick } = setup(t, async () => new Promise(() => {}));
  const deadline = new AbortController();
  const worker = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === r.c.workerTimeoutMs ? worker.signal : deadline.signal,
  );
  add("a", { role: "user", content: "goal" });
  r.sync(ctx);
  r.maintain(ctx);
  const joined = compact();
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  assert.equal(await joined, undefined);
  assert.equal(status().workerHealth.consecutiveFailures, 1);
  await tick(60001);
  worker.abort(new DOMException("worker", "TimeoutError"));
  await flush();
  assert.equal(status().workerHealth.lastFailure, "timeout");
  assert.equal(status().workerHealth.state, "open");
  assert.equal(status().semanticLag, 1);
  assert.equal(calls(), 2);
});
