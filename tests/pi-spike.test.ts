import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ContextEvent, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { fixture, readBatch } from "./pi-helpers.js";

test("Pi SDK: turn boundaries, split compaction, ephemeral conversion and resume", async (t) => {
  const events: string[] = [];
  const contexts: ContextEvent["messages"][] = [];
  const turns: SessionEntry[][] = [];
  const plans: SessionBeforeCompactEvent["preparation"][] = [];
  const actualIds: string[][] = [];
  const marker = "ephemeral-probe-8e03";
  const fx = await fixture(t, [
    (pi) => {
      pi.on("session_start", (e) => {
        events.push(e.reason);
      });
      pi.on("session_shutdown", (e) => {
        events.push(`shutdown:${e.reason}`);
      });
      pi.on("context", (e) => {
        events.push("context");
        contexts.push(e.messages);
        return {
          messages: [
            ...e.messages,
            { role: "custom", customType: "probe", content: marker, timestamp: 1, display: false },
          ],
        };
      });
      pi.on("turn_end", (e, ctx) => {
        events.push("turn");
        turns.push(ctx.sessionManager.getBranch());
        actualIds.push([e.messageEntryId, ...e.toolResultEntryIds]);
      });
      pi.on("session_before_compact", ({ preparation: p }) => {
        events.push("before");
        plans.push(p);
        return {
          compaction: {
            summary: "probe resident",
            firstKeptEntryId: p.firstKeptEntryId,
            tokensBefore: p.tokensBefore,
            details: { probe: 1 },
          },
        };
      });
      pi.on("session_compact", (e, ctx) => {
        events.push(`after:${ctx.sessionManager.getEntry(e.compactionEntry.id)?.type}`);
      });
    },
  ]);
  const { runtime, prompt, requests, bind } = fx;
  const session = runtime.session;
  await prompt("read batch", readBatch("alpha", "beta"), "done");
  assert.deepEqual(events, ["startup", "context", "turn", "context", "turn"]);
  assert.equal(actualIds[0].length, 3);
  const response = turns[1].find((e) => e.id === actualIds[1][0]);
  assert.ok(
    response?.type === "message" &&
      response.message.role === "assistant" &&
      response.message.usage.cacheRead > 0,
  );
  assert.deepEqual(
    turns[0].filter((e) => actualIds[0].includes(e.id)).map((e) => e.id),
    actualIds[0],
  );
  await session.compact();
  assert.deepEqual(events.slice(-2), ["before", "after:compaction"]);
  const plan = plans[0];
  assert.ok(plan.isSplitTurn);
  assert.ok(plan.turnPrefixMessages.some((m) => m.role === "user"));
  const entry = session.sessionManager.getBranch().find((e) => e.type === "compaction");
  assert.ok(entry?.fromHook);
  assert.deepEqual(entry.details, { probe: 1 });
  assert.equal(entry.firstKeptEntryId, plan.firstKeptEntryId);
  assert.equal(entry.firstKeptEntryId, actualIds[0][0]);
  assert.match(JSON.stringify(entry.systemMessage), /Offline test system/);
  assert.match(JSON.stringify(entry.systemMessage), /read/);
  const file = session.sessionFile!;
  await runtime.newSession();
  await bind();
  await runtime.switchSession(file);
  await bind();
  await prompt("next", "resumed");
  assert.deepEqual(events.slice(7), ["shutdown:new", "new", "shutdown:resume", "resume", "context", "turn"]);
  assert.deepEqual(
    contexts.at(-1)?.map((m) => m.role),
    ["compactionSummary", "assistant", "toolResult", "toolResult", "assistant", "user"],
  );
  assert.doesNotMatch(JSON.stringify([contexts, turns]), new RegExp(marker));
  assert.doesNotMatch(readFileSync(file, "utf8"), new RegExp(marker));
  assert.match(readFileSync(file, "utf8"), /probe resident/);
  for (const r of requests) {
    const hits = r.messages.filter((m) => JSON.stringify(m).includes(marker));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].role, "user");
  }
  assert.match(JSON.stringify(requests.at(-1)), /probe resident/);
});

test("Pi SDK: edits, active tree, fork isolation and model selection", async (t) => {
  const lifecycle: string[] = [];
  const { runtime, prompt, requests, bind, faux } = await fixture(t, [
    (pi) => {
      pi.on("session_start", (e) => {
        lifecycle.push(e.reason);
      });
      pi.on("session_tree", (e) => {
        lifecycle.push(`tree:${e.newLeafId}`);
      });
      pi.on("model_select", (e) => {
        lifecycle.push(`model:${e.model.id}`);
      });
      pi.on("turn_end", (e) => {
        if (JSON.stringify(e.message).includes("original-private"))
          return {
            entries: [
              ...e.entries,
              {
                type: "context_edit",
                targetId: e.messageEntryId,
                replacement: { content: [{ type: "text", text: "edited-value" }] },
              },
            ],
          };
        if (JSON.stringify(e.message).includes("omit-private"))
          return {
            entries: [...e.entries, { type: "context_edit", targetId: e.messageEntryId, replacement: null }],
          };
      });
    },
  ]);
  const manager = runtime.session.sessionManager;
  await prompt("initial", "original-private");
  await prompt("second", "omit-private");
  const shared = manager.getLeafId()!;
  await prompt("sibling-one", "branch-result");
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /original-private|omit-private/);
  assert.match(JSON.stringify(requests.at(-1)), /edited-value/);
  assert.match(JSON.stringify(manager.getBranch()), /original-private/);
  await runtime.session.navigateTree(shared);
  await prompt("sibling-two", "other-result");
  assert.match(JSON.stringify(manager.getEntries()), /sibling-one/);
  assert.doesNotMatch(JSON.stringify(manager.getBranch()), /sibling-one/);
  await runtime.fork(shared, { position: "at" });
  await bind();
  assert.notEqual(runtime.session.sessionManager.getSessionId(), manager.getSessionId());
  await runtime.session.setModel(faux.getModel("small")!);
  await prompt("child", "ok");
  assert.match(JSON.stringify(requests.at(-1)), /edited-value/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /sibling|original-private|omit-private/);
  assert.deepEqual(lifecycle, ["startup", `tree:${shared}`, "fork", "model:small"]);
});

test("Pi SDK: delegate to native compaction; repeated identical summaries require branch validation", async (t) => {
  const seen: string[] = [];
  const saved: string[] = [];
  const failures: string[] = [];
  const inputs: ContextEvent["messages"][] = [];
  const { runtime, prompt, queue, requests } = await fixture(
    t,
    [
      (pi) => {
        pi.on("context", (e) => {
          inputs.push(e.messages);
        });
        pi.on("session_compact", (e, ctx) => {
          seen.push(e.compactionEntry.id);
          saved.push(ctx.sessionManager.getBranch().findLast((x) => x.type === "compaction")!.id);
        });
        pi.on("session_compact_failed", (e) => {
          failures.push(e.reason);
        });
      },
    ],
    { keep: 2 },
  );
  for (let i = 0; i < 2; i++) {
    await prompt(`history ${i}`, "earlier");
    await prompt(`tail ${i}`, "x");
    queue("same native summary");
    await runtime.session.compact();
  }
  assert.equal(inputs[2][0].role, "compactionSummary");
  assert.match(JSON.stringify(requests[3]), /same native summary/);
  assert.notEqual(saved[0], saved[1]);
  assert.deepEqual(seen, [saved[0], saved[0]]);
  await assert.rejects(runtime.session.compact(), /Already compacted/);
  assert.deepEqual(failures, ["manual"]);
});

test("Pi SDK: threshold reacts to reported usage after ephemeral injection, not before it", async (t) => {
  const order: string[] = [];
  const { runtime, prompt, faux } = await fixture(
    t,
    [
      (pi) => {
        pi.on("context", (e) => {
          order.push("context");
          if (order.length === 1)
            return {
              messages: [
                ...e.messages,
                {
                  role: "custom",
                  customType: "large-probe",
                  content: "a".repeat(12000),
                  display: false,
                  timestamp: 1,
                },
              ],
            };
        });
        pi.on("session_before_compact", ({ reason, preparation: p }) => {
          order.push(reason);
          return {
            compaction: {
              summary: "automatic",
              firstKeptEntryId: p.firstKeptEntryId,
              tokensBefore: p.tokensBefore,
            },
          };
        });
      },
    ],
    { auto: true, keep: 1 },
  );
  await runtime.session.setModel(faux.getModel("small")!);
  await prompt("go", readBatch("alpha"), "ok");
  assert.deepEqual(order, ["context", "threshold", "context"]);
});
