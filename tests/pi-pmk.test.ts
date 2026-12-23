import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import pmk from "../src/index.js";
import { fixture, readBatch } from "./pi-helpers.js";

test("PMK installed in Pi: compact a split batch, resume, recall, and preserve provider roles", async (t) => {
  const { runtime, prompt, bind, requests } = await fixture(t, [pmk], { keep: 535 });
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

for (const [input, omission] of [
  ["Review task scheduling.", undefined],
  ["Review task-scheduling.", undefined],
  ["Review [redacted] in the report.", undefined],
  ["Keep [excluded] and [image omitted] literal.", undefined],
  ["Keep the limit. token=Hush12345678", undefined],
  ["Do not publish violet-canary", "excluded"],
] as const) {
  test(`owned checkpoint accepts and retains user source: ${input}`, async (t) => {
    const prompts: string[] = [];
    const summaries: string[] = [];
    const { runtime, prompt, requests, bind } = await fixture(
      t,
      [
        pmk,
        (pi) => {
          pi.on("context_with_system", (e) => {
            const summary = e.messages.find((m) => m.role === "compactionSummary");
            if (summary) summaries.push(summary.summary);
          });
        },
      ],
      {
        keep: 128,
        exclude: ["violet-canary"],
        beforeExtraction: async (p) => {
          prompts.push(p);
        },
      },
    );
    await prompt("keep seed 179", readBatch("alpha", "beta"), "ready");
    const latest = () => runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!;
    await runtime.session.compact();
    assert.ok(latest().fromHook);
    const first = latest().id;
    const before = requests.length;
    await prompt(input, "received");
    await prompt("continue", "continuing");
    assert.equal(requests.length, before + 2);
    const entry = runtime.session.sessionManager
      .getBranch()
      .find(
        (e) =>
          e.type === "message" &&
          e.message.role === "user" &&
          JSON.stringify(e.message.content).includes(input),
      )!;
    const check = (summary: string) => {
      const row = summary.split("\n").find((line) => line.startsWith(`user ${entry.id}#0`));
      assert.ok(row);
      if (omission) {
        assert(row.includes(`!${omission}`));
        assert.match(summary, /unavailable in PMK/);
        assert.doesNotMatch(summary, /violet-canary/);
      } else {
        assert.equal(row, `user ${entry.id}#0 ${JSON.stringify(input)}`);
        assert.doesNotMatch(summary, /unavailable in PMK/);
      }
    };
    // Pi owns native messages; exclusions apply only to the PMK copy.
    assert(JSON.stringify(requests[before].messages).includes(input));
    for (const r of requests.slice(before)) assert(JSON.stringify(r.messages).includes(`user ${entry.id}#0`));
    assert.equal(summaries.length, 2);
    summaries.forEach(check);
    await prompt("record progress", readBatch("alpha", "beta"), "done");
    await runtime.session.compact();
    assert.ok(latest().fromHook && latest().id !== first);
    check(latest().summary);
    const file = runtime.session.sessionFile!;
    await runtime.newSession();
    await bind();
    await runtime.switchSession(file);
    await bind();
    const prior = summaries.length;
    await prompt(
      "continue after resume",
      fauxAssistantMessage([fauxToolCall("pmk_recall", { evidenceIds: [`${entry.id}#0`] })], {
        stopReason: "toolUse",
      }),
      "ok",
    );
    assert.equal(summaries.length, prior + 2);
    check(summaries.at(-1)!);
    const messages = requests.at(-1)!.messages;
    assert(JSON.stringify(messages).includes(`user ${entry.id}#0`));
    const result = messages.findLast((m) => m.role === "toolResult")!.content[0];
    assert.equal(result.type, "text");
    const [source] = JSON.parse(result.text).items;
    assert.equal(source.id, entry.id);
    assert.equal(source.omission, omission);
    if (!omission) assert.equal(source.text, input);
    assert.doesNotMatch(JSON.stringify([prompts, source]), /violet-canary/);
  });
}

test("a checkpoint deadline permits native fallback and shared extraction survives until navigation", async (t) => {
  const hold = Promise.withResolvers<void>();
  let calls = 0;
  const fx = await fixture(t, [pmk], {
    keep: 2,
    beforeExtraction: async () => {
      if (++calls === 2) await hold.promise;
    },
  });
  const { session } = fx.runtime;
  await fx.prompt("first goal", "earlier");
  const shared = session.sessionManager.getLeafId()!;
  await fx.prompt("second goal", "task: abandoned target");
  assert.equal(calls, 2);
  const original = AbortSignal.timeout;
  const mock = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 15000) return original(ms);
    const deadline = new AbortController();
    setImmediate(() => deadline.abort(new DOMException("deadline", "TimeoutError")));
    return deadline.signal;
  });
  try {
    fx.queue("native summary", "native prefix");
    await session.compact();
    const saved = session.sessionManager.getBranch().findLast((e) => e.type === "compaction");
    assert(saved);
    assert.match(saved.summary, /native summary/);
    assert(!saved.fromHook);
    assert.equal(calls, 2);
  } finally {
    mock.mock.restore();
    hold.resolve();
  }
  await flush();
  await session.navigateTree(shared);
  await fx.prompt("new goal", "done");
  assert.equal(calls, 3);
  assert.doesNotMatch(JSON.stringify(fx.requests.at(-1)), /abandoned target|native summary/);
});

test("the first user message after rebuilding an edited checkpoint reaches Pi without manual compaction", async (t) => {
  const { runtime, agentDir, bind, prompt, requests } = await fixture(t, [
    pmk,
    (pi) => {
      pi.on("turn_end", (e) => {
        if (JSON.stringify(e.message).includes("erase-this"))
          return {
            entries: [...e.entries, { type: "context_edit", targetId: e.messageEntryId, replacement: null }],
          };
      });
    },
  ]);
  await prompt("preserve seed 179", readBatch("alpha", "beta"), "decision: preserve seed");
  await runtime.session.compact();
  await prompt("edit test", "erase-this");
  const file = runtime.session.sessionFile!;
  await runtime.newSession();
  await bind();
  // Remove only the disposable fixture's sidecar; keep Pi's actual saved branch.
  rmSync(join(agentDir, "pmk"), { recursive: true });
  await runtime.switchSession(file);
  await bind();
  await flush();
  const before = requests.length;
  await prompt("continue investigation", "continued");
  assert.equal(requests.length, before + 1);
  const context = JSON.stringify(requests.at(-1)?.messages);
  assert.match(context, /preserve seed 179/);
  assert.match(context, /continue investigation/);
  assert.doesNotMatch(context, /erase-this/);
  assert.equal(runtime.session.sessionManager.getBranch().filter((e) => e.type === "compaction").length, 1);
});

test("configured model and reasoning reach the Pi worker provider independently of the agent", async (t) => {
  const fx = await fixture(t, [pmk], { registryWorker: true });
  let calls = 0;
  fx.worker.appendResponses(
    Array.from({ length: 4 }, () => (context: any, options: any) => {
      assert.equal(context.messages.length, 1);
      assert.match(context.messages[0].content, /PMK\/1/);
      assert.equal(options.reasoning, "medium");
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
test("PMK starts automatically on a headless first run", async (t) => {
  const fx = await fixture(t, [pmk]);
  await fx.prompt("read", readBatch("alpha", "beta"), "done");
  await fx.runtime.session.compact();
  assert.match(
    fx.runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!.summary,
    /PMK\/1/,
  );
});
test("PMK keeps edited and abandoned content out of current tool/automatic recall on tree and fork", async (t) => {
  const { runtime, prompt, requests, bind } = await fixture(t, [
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
  ]);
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
test("Pi awaits unsafe inherited recovery before one dispatch; ordinary requests do not join", async (t) => {
  let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const order: string[] = [];
  let calls = 0;
  const fx = await fixture(
    t,
    [
      (pi) => {
        pi.on("context_with_system", () => {
          if (gate) setImmediate(() => gate?.resolve());
        });
      },
      pmk,
      (pi) => {
        pi.on("turn_end", (e) => {
          if (JSON.stringify(e.message).includes("remove-me"))
            return {
              entries: [
                ...e.entries,
                { type: "context_edit", targetId: e.messageEntryId, replacement: null },
              ],
            };
        });
        pi.on("agent_start", () => {
          order.push("start");
        });
        pi.on("context_with_system", (_, ctx) => {
          order.push(ctx.signal ? "context" : "no signal");
        });
      },
    ],
    {
      beforeExtraction: async (prompt) => {
        if (gate) {
          if (prompt.includes("alpha sample")) calls++;
          await gate.promise;
        }
      },
    },
  );
  await fx.prompt("retain saffron", readBatch("alpha", "beta"), "decision: retain saffron");
  await fx.runtime.session.compact();
  await fx.prompt("mask failed response", "remove-me");
  const file = fx.runtime.session.sessionFile!;
  await fx.runtime.newSession();
  await fx.bind();
  rmSync(join(fx.agentDir, "pmk"), { recursive: true });
  gate = Promise.withResolvers<void>();
  await fx.runtime.switchSession(file);
  await fx.bind();
  const before = fx.requests.length;
  order.length = 0;
  await fx.prompt("queued request", "continued");
  assert.deepEqual(order, ["start", "context"]);
  assert.equal(fx.requests.length, before + 1);
  assert.equal(calls, 1);
  assert.match(JSON.stringify(fx.requests.at(-1)), /retain saffron/);
  assert.doesNotMatch(JSON.stringify(fx.requests.at(-1)), /remove-me/);
});
