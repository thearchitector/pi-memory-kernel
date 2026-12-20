import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fake } from "../bench/fake.js";
import { resolveAccess, settings } from "../src/access.js";
import { config } from "../src/config.js";
import pmk from "../src/index.js";
import { Runtime, validBoundary } from "../src/pi.js";
import { SqliteStore } from "../src/sqlite.js";
import { formatStatus } from "../src/status.js";

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pmk-hooks-")),
    agent = join(dir, "agent"),
    cwd = join(dir, "work"),
    history = join(dir, "sessions");
  for (const path of [agent, cwd, history]) mkdirSync(path);
  for (const [key, v] of Object.entries({
    PI_CODING_AGENT_DIR: agent,
  })) {
    const old = process.env[key];
    process.env[key] = v;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: any = {},
    commands: any = {},
    tools: any = {};
  const pi: any = {
    on: (e: string, f: any) => {
      events[e] = f;
    },
    registerCommand: (cmd: string, opts: any) => {
      commands[cmd] = opts.handler;
    },
    registerTool: (opts: any) => {
      tools[opts.name] = opts.execute;
    },
    getAllTools: () => [],
  };
  let aborted = 0;
  const notices: string[] = [];
  const entries: any[] = [];
  const add = (id: string, content: string, role = "assistant") =>
    entries.push({
      id,
      parentId: entries.at(-1)?.id ?? null,
      type: "message",
      message: { role, content: [{ type: "text", text: content }] },
    });
  const ctx: any = {
    cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    getSystemPrompt: () => "",
    model: { id: "test", provider: "faux", contextWindow: 128000, maxTokens: 4096 },
    modelRegistry: {
      find: () => undefined,
      streamSimple: (_m: unknown, { messages }: any, { maxTokens, signal }: any) => ({
        result: async () => ({
          stopReason: "stop",
          usage: {},
          content: [{ type: "text", text: await fake.complete(messages[0].content, maxTokens, signal) }],
        }),
      }),
    },
    ui: {
      notify: (s: string) => notices.push(s),
      onTerminalInput: () => () => {},
      setStatus: () => {},
      confirm: async () => true,
    },
    sessionManager: {
      getSessionId: () => "test",
      getSessionFile: () => join(history, "test.jsonl"),
      getSessionDir: () => history,
      getHeader: () => ({ cwd }),
      getLeafId: () => entries.at(-1)?.id ?? null,
      getEntry: (id: string) => entries.find((e) => e.id === id),
      getBranch: () => entries,
    },
    abort: () => {
      aborted++;
    },
  };
  const compact = (reason: "manual" | "threshold" | "overflow" = "manual") => ({
    type: "session_before_compact" as const,
    willRetry: false,
    branchEntries: entries,
    preparation: {
      firstKeptEntryId: entries.at(-1).id,
      tokensBefore: 20000,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      settings: { enabled: true, keepRecentTokens: 500, reserveTokens: 1000 },
      fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
    },
    reason,
    signal: new AbortController().signal,
  });
  return {
    pi,
    events,
    tools,
    commands,
    ctx,
    entries,
    add,
    compact,
    cwd,
    notices,
    agent,
    aborted: () => aborted,
  };
}
test("exact surface, explicit document scope, blocking confirmation, cancellable import, health and project paging", async (t) => {
  const { ctx, cwd, pi, tools, commands, events, notices } = harness(t);
  pmk(pi as ExtensionAPI);
  assert.deepEqual(Object.keys(tools).sort(), ["pmk_link", "pmk_recall"]);
  assert.deepEqual(Object.keys(commands).sort(), ["pmk:import", "pmk:status"]);
  await events.session_start({}, ctx);
  t.after(() => events.session_shutdown());
  writeFileSync(join(cwd, "README.md"), "lesson [import]: Basalt score 10.77 in limited regime");
  await commands["pmk:import"]("", ctx);
  assert.match(notices.at(-1)!, /No eligible historical sessions/);
  await commands["pmk:import"]("../outside.md", ctx);
  assert.match(notices.at(-1)!, /project-relative paths/);
  let unblock!: () => void;
  const ready = new Promise<void>((r) => {
    unblock = r;
  });
  let key!: (data: string) => void;
  ctx.ui.onTerminalInput = (f: any) => {
    key = f;
    return () => {};
  };
  ctx.ui.confirm = async (_title: string, body: string, { signal }: { signal: AbortSignal }) => {
    assert.match(body, /estimated USD/);
    assert.match(body, /Paths: "README.md"/);
    unblock();
    return new Promise<boolean>((r) => signal.addEventListener("abort", () => r(false)));
  };
  const promise = commands["pmk:import"]("README.md", ctx);
  await ready;
  assert.equal(events.input({}, ctx).action, "handled");
  assert.equal(events.session_before_tree().cancel, true);
  assert.match(
    (
      await tools.pmk_link(
        "id",
        { artifact: "ref", relation: "supports", evidenceIds: ["x"] },
        null,
        null,
        ctx,
      )
    ).content[0].text,
    /not registered/,
  );
  await commands["pmk:status"]("", ctx);
  assert.match(notices.at(-1)!, /Import: awaiting confirmation/);
  key("\x1b");
  await promise;
  assert.equal(events.input({}, ctx), undefined);
  ctx.ui.confirm = async () => true;
  await commands["pmk:import"]('"README.md"', ctx);
  await commands["pmk:status"]("", ctx);
  assert.match(notices.at(-1)!, /Project: active/);
  assert.doesNotMatch(notices.at(-1)!, /inputDigest|generation|batch|[a-f0-9]{64}/);
  assert.doesNotMatch(notices.at(-1)!, /Basalt/);
  const call = (args: object) => tools.pmk_recall("id", args, null, null, ctx);
  const result = await call({ scope: "project", query: "Basalt" });
  assert.match(result.content[0].text, /10\.77/);
  assert.doesNotMatch((await call({ query: "Basalt" })).content[0].text, /10\.77/);
  await events.session_shutdown();
  await events.session_start({}, ctx);
  assert.match((await call({ scope: "project", query: "Basalt" })).content[0].text, /10\.77/);
});
test("manifest command shows a bounded review prompt and imports only on user approval", async (t) => {
  const { ctx, cwd, pi, tools, commands, events, notices } = harness(t);
  pmk(pi as ExtensionAPI);
  await events.session_start({}, ctx);
  t.after(() => events.session_shutdown());
  writeFileSync(join(cwd, "curated list"), "entry one\nentry one\n");
  writeFileSync(join(cwd, "entry one"), "lesson: curatedBaltic");
  let prompts = 0;
  ctx.ui.confirm = async (_: string, body: string) => {
    prompts++;
    assert.match(body, /Manifest: "curated list" · 1 distinct file/);
    assert.match(body, /SHA-256: [a-f0-9]{64}/);
    assert.match(body, /estimated USD/);
    assert.doesNotMatch(body, /entry one|curatedBaltic/);
    return prompts === 2;
  };
  await commands["pmk:import"]("--manifest", ctx);
  assert.match(notices.at(-1)!, /--manifest/);
  writeFileSync(join(cwd, "bad list"), "entry one\n\nmissingFile\n");
  await commands["pmk:import"]('--manifest "bad list"', ctx);
  assert.match(notices.at(-1)!, /manifest line 3/);
  assert.doesNotMatch(notices.at(-1)!, /missingFile/);
  const run = () => commands["pmk:import"]('--manifest "curated list"', ctx);
  await run();
  assert.match(notices.at(-1)!, /Cancelled/);
  await run();
  assert.match(notices.at(-1)!, /activated/);
  await run();
  assert.match(notices.at(-1)!, /Already current/);
  assert.equal(prompts, 2);
  const result = await tools.pmk_recall("q", { scope: "project", query: "curatedBaltic" }, null, null, ctx);
  assert.match(result.content[0].text, /curatedBaltic/);
  assert.match(result.details.projectRefs[0], /^d[a-f0-9]{64}#0$/);
});
test("finalized lookup metadata supplies scoped worker support but never a fresh event or recursive summary", async (t) => {
  const { ctx, cwd, add, entries } = harness(t);
  const c = config();
  const runtime = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => runtime.close());
  writeFileSync(join(cwd, "notes"), "result: cobaltMarker is tentative");
  await runtime.importProject(ctx, { paths: ["notes"] });
  const item = runtime.kernel.inspect({ scope: "project", query: "cobaltMarker" }).items[0];
  const key = `${item.id}#${item.part}`;
  add("lookup", "recursiveText", "toolResult");
  Object.assign(entries.at(-1).message, { toolName: "pmk_recall", details: { projectRefs: [key] } });
  add("inference", "Defer approval.");
  runtime.sync(ctx);
  let request = "";
  ctx.modelRegistry.streamSimple = (_m: unknown, context: any) => ({
    result: async () => {
      request = context.messages[0].content;
      return {
        stopReason: "stop",
        usage: {},
        content: [
          {
            type: "text",
            text: JSON.stringify({
              version: 1,
              ops: [
                {
                  op: "INSERT",
                  kind: "decision",
                  topics: ["review"],
                  statement: "Defer approval.",
                  cite: [0],
                  projectCite: [0],
                },
              ],
            }),
          },
        ],
      };
    },
  });
  await runtime.kernel.run();
  assert.match(request, /cobaltMarker/);
  assert.doesNotMatch(request, /recursiveText/);
  const [r] = runtime.db.records({ limit: 1 });
  assert.deepEqual(
    r.evidence.map((e) => e.id),
    ["inference"],
  );
  assert.deepEqual(runtime.kernel.inspect({ recordIds: [r.id] }).items[0].projectEvidence, [key]);
});
test("live and confirmed import work share cooldown, one cancellable retry and one paid probe", async (t) => {
  const { ctx, cwd, add } = harness(t);
  const c = config();
  const access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  const runtime = new Runtime(ctx, c, access);
  t.after(() => runtime.close());
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  let calls = 0,
    confirms = 0;
  ctx.ui.confirm = async () => {
    confirms++;
    return true;
  };
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => {
      calls++;
      if (calls <= 2) throw Error("sensitive provider message");
      return {
        stopReason: "stop",
        usage: {},
        content: [{ type: "text", text: JSON.stringify({ results: [[0, []]] }) }],
      };
    },
  });
  writeFileSync(join(cwd, "report"), "task: verify claim");
  const run = () => runtime.importProject(ctx, { paths: ["report"] });
  const state = () => runtime.status(ctx);
  const first = run();
  for (let i = 0; i < 1000 && state().workerHealth.state !== "backoff"; i++) await flush();
  assert.equal(state().workerHealth.lastFailure, "provider");
  assert.equal(calls, 1);
  t.mock.timers.tick(60002);
  assert.match(await first, /previous memory retained/);
  assert.equal(calls, 2);
  assert.equal(state().workerHealth.state, "open");
  assert.equal(state().import?.failure, "provider");
  assert.doesNotMatch(JSON.stringify(state()), /sensitive provider/);
  add("a", "task: live", "user");
  runtime.sync(ctx);
  runtime.maintain(ctx);
  await flush();
  assert.equal(calls, 2);
  assert.match(await run(), /cooling down/);
  assert.equal(confirms, 1);
  t.mock.timers.tick(900001);
  assert.match(await run(), /activated/);
  assert.equal(calls, 3);
  assert.equal(state().workerHealth.state, "closed");
  assert.equal(state().workerHealth.lastFailure, "provider");
  assert.equal(state().import?.failure, undefined);
});

test("a document timeout shrinks the retry; an oversized probe shrinks the next confirmed resume", async (t) => {
  const { ctx, cwd } = harness(t);
  const c = config({ worker: { reasoning: "low" } });
  const r = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => r.close());
  const paths = Array.from({ length: 8 }, (_, i) => `report${i}`);
  for (const file of paths) writeFileSync(join(cwd, file), `result: ${file} private observation`);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const deadline = new AbortController();
  const original = AbortSignal.timeout;
  let first = true;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (first && ms === 240000) {
      first = false;
      return deadline.signal;
    }
    return original(ms);
  });
  const stream = ctx.modelRegistry.streamSimple;
  const groups: number[] = [];
  ctx.modelRegistry.streamSimple = (model: any, context: any, options: any) => {
    const data = JSON.parse(context.messages[0].content.split("Input:\n")[1]);
    groups.push(data.documents.length);
    if (groups.length === 1)
      return {
        result: async () => {
          deadline.abort(new DOMException("stop", "TimeoutError"));
          return new Promise(() => {});
        },
      };
    if (groups.length === 2)
      return {
        result: async () => ({
          stopReason: "stop",
          usage: {},
          content: [{ type: "text", text: "private rejected text".repeat(300) }],
        }),
      };
    return stream(model, context, options);
  };
  const run = () => r.importProject(ctx, { paths });
  const initial = run();
  for (let n = 0; n < 2000 && r.status(ctx).workerHealth.state !== "backoff"; n++) await flush();
  const firstStatus = r.status(ctx);
  assert.equal(firstStatus.import?.batch?.failure, "timeout");
  assert.equal(firstStatus.import?.pieceLimit, 4);
  t.mock.timers.tick(60002);
  assert.match(await initial, /output/);
  const failed = r.status(ctx);
  assert.equal(failed.workerHealth.state, "open");
  assert.equal(failed.import?.processed, 0);
  assert.equal(failed.import?.reductions, 2);
  assert.equal(failed.import?.repairs, 0);
  assert.equal(failed.import?.pieceLimit, 2);
  assert.equal(failed.import?.batch?.responseBytes, 6300);
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  assert.deepEqual(groups, [8, 4]);
  t.mock.timers.tick(900001);
  assert.match(await run(), /activated/);
  assert.deepEqual(groups, [8, 4, 2, 2, 2, 2]);
  assert.equal(r.status(ctx).import?.processed, 8);
  assert.equal(r.status(ctx).workerHealth.state, "closed");
});

test("TUI status bypasses Pi's queued input while extraction is pending; other input and Esc remain intact", async (t) => {
  const { ctx, cwd, notices } = harness(t);
  const c = config();
  const r = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => r.close());
  writeFileSync(join(cwd, "report"), "result: confidentialExample");
  const ready = Promise.withResolvers<void>();
  let key!: (data: string) => unknown,
    editor = "ordinary message",
    removed = false;
  ctx.ui.onTerminalInput = (fn: typeof key) => {
    key = fn;
    return () => {
      removed = true;
    };
  };
  let widget: string[] | undefined;
  ctx.ui.setWidget = (key: string, lines: string[] | undefined) => {
    assert.equal(key, "pmk-import");
    widget = lines;
  };
  ctx.ui.getEditorText = () => editor;
  ctx.ui.setEditorText = (s: string) => {
    editor = s;
  };
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => {
      ready.resolve();
      return new Promise(() => {});
    },
  });
  const pending = r.importProject(ctx, { paths: ["report"] });
  await ready.promise;
  assert.match(JSON.stringify(widget), /extracting.*1 calls.*1 slots.*repairs/);
  assert.doesNotMatch(JSON.stringify(widget), /confidentialExample/);
  assert.equal(key("\r"), undefined);
  assert.equal(editor, "ordinary message");
  for (const enter of ["\r", "\x1b[13u"]) {
    editor = "/pmk:status";
    assert.equal(key("x"), undefined);
    assert.deepEqual(key(enter), { consume: true });
    const info = notices.at(-1)!;
    assert.match(info, /Import: extracting · 0\/1 processed/);
    assert.match(info, /1 calls?/);
    assert.match(info, /In flight: 1 slots? · \d+ pieces?.*\d+s/);
    assert.doesNotMatch(notices.at(-1)!, /confidentialExample/);
    assert.equal(editor, "");
    assert(r.blocked);
  }
  assert.deepEqual(key("\x1b"), { consume: true });
  assert.match(await pending, /Cancelled/);
  assert(removed);
  assert.equal(widget, undefined);
  assert.equal(r.status(ctx).workerHealth.state, "closed");
});

test("cancelling an import during worker backoff never dispatches its delayed retry", async (t) => {
  const { ctx, cwd } = harness(t);
  const c = config();
  const runtime = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => runtime.close());
  const abort = new AbortController();
  ctx.signal = abort.signal;
  let calls = 0;
  ctx.modelRegistry.streamSimple = () => {
    calls++;
    throw Error("sensitive provider error");
  };
  ctx.ui.notify = (s: string) => {
    if (s.includes("one retry")) setImmediate(() => abort.abort());
  };
  writeFileSync(join(cwd, "report"), "task: inspect");
  assert.match(await runtime.importProject(ctx, { paths: ["report"] }), /Cancelled/);
  assert.equal(calls, 1);
  assert.equal(runtime.status(ctx).import?.phase, "cancelled");
  assert.equal(runtime.status(ctx).workerHealth.consecutiveFailures, 1);
  assert.equal(runtime.blocked, false);
});

test("large native tool data uses Pi token usage and the visible content floor, not serialized details", async (t) => {
  const { ctx, pi, add, entries, compact, notices, aborted } = harness(t);
  ctx.model.contextWindow = 272000;
  ctx.model.maxTokens = 128000;
  let tokens: number | null = 76588;
  ctx.getContextUsage = () => ({ tokens, contextWindow: 272000 });
  add("a", "decision: choose quartz", "user");
  add("b", "task: investigate quartz");
  const c = config();
  const runtime = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => runtime.close());
  await runtime.kernel.drain();
  const messages = [
    { role: "system", content: "s".repeat(50000) },
    {
      role: "toolResult",
      content: [{ type: "text", text: "x".repeat(180000) }],
      details: { opaque: "y".repeat(300000) },
    },
  ];
  const project = () => runtime.context({ messages } as any, ctx);
  const status = () => runtime.status(ctx);
  assert.ok(project()?.messages.some((m) => m.role === "custom"));
  assert.equal(status().unmanaged, 76588 + 1024);
  assert.equal(status().managedBudget, 20000);
  assert.ok(status().managed > 0 && status().managed <= 8000);
  assert.equal(status().metrics.lastLayers.anchors, 0);
  tokens = null;
  project();
  assert.ok(status().unmanaged > 57500 && status().unmanaged < 80000);
  tokens = 260000;
  assert.equal(project(), undefined);
  assert.equal(status().managed, 0);
  assert.equal(status().optionalRecall, false);
  assert.match(status().contextIssue!, /headroom/);
  runtime.warn(ctx, "unrelated warning");
  project();
  assert.equal(notices.filter((s) => s.includes("headroom")).length, 1);
  assert.doesNotMatch(notices.join(" "), /anchors/);
  assert.equal(aborted(), 0);
  // Pre-compaction usage describes the discarded prefix, not the kept suffix.
  entries.at(-1).message.details = { ignored: "a".repeat(400000) };
  assert.ok((await runtime.compact(compact(), ctx, pi))?.compaction);
  tokens = 70000;
  project();
  assert.equal(status().contextIssue, null);
  assert.equal(status().optionalRecall, true);
  messages[0].content = "界".repeat(125000);
  assert.equal(project(), undefined);
  assert.equal(status().managedBudget, 0);
});

test("candidate crash reconciliation against actual persisted boundary and summary; repeated context, smaller window, edit omission", async (t) => {
  const { ctx, pi, add, entries, compact, aborted } = harness(t);
  add("a", "alpha constraint", "user");
  add("b", "task: investigate yellowBeta");
  const c = config();
  const access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  let r = new Runtime(ctx, c, access);
  const result = (await r.compact(compact(), ctx, pi))!.compaction!;
  assert.equal(r.db.checkpoint(), undefined);
  await r.close();
  entries.push({ type: "compaction", id: "c", parentId: "b", ...result });
  r = new Runtime(ctx, c, access);
  t.after(() => r.close());
  assert.equal(r.db.checkpoint()?.confirmed, "c");
  const system = { role: "system", content: "tools+system" },
    summary = { role: "compactionSummary", summary: result.summary };
  const e: any = { type: "context_with_system", messages: [system, summary] };
  const first = r.context(e, ctx)!;
  const second = r.context({ ...e, messages: first.messages }, ctx)!;
  assert.deepEqual(second.messages, first.messages);
  assert.equal(first.messages[0], system);
  assert.ok(r.kernel.metrics.hits > 0);
  ctx.model.contextWindow = 272000;
  ctx.model.maxTokens = 128000;
  for (const tokens of [228688, 239232]) {
    ctx.getContextUsage = () => ({ tokens, contextWindow: 272000 });
    const protectedOnly = r.context(e, ctx)!;
    assert.match(JSON.stringify(protectedOnly), /alpha constraint/);
    assert.doesNotMatch(JSON.stringify(protectedOnly), /yellowBeta/);
    assert.ok(r.status(ctx).managed <= r.status(ctx).managedBudget);
    assert.equal(aborted(), 0);
  }
  ctx.getContextUsage = () => undefined;
  entries.push({ type: "context_edit", id: "d", parentId: "c", targetId: "b", replacement: null });
  const latest = r.context(e, ctx)!;
  assert.doesNotMatch(JSON.stringify(latest), /yellowBeta/);
  ctx.model.contextWindow = 2048;
  assert.equal(r.context(e, ctx), undefined);
  assert.equal(aborted(), 1);
  assert.equal(r.status(ctx).managed, 0);
});
test("proactive compaction defers on disabled policy, cancellation, and lag, then resumes at a safe boundary", async (t) => {
  const { ctx, pi, add, entries, aborted } = harness(t);
  add("a", "protect a", "user");
  add("b", "decision: beta");
  add("c", "decision: gamma");
  ctx.getContextUsage = () => ({ tokens: 105000, contextWindow: 128000 });
  const c = config({ compactionCatchUpMaxChunks: 0 });
  const r = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => r.close());
  const probe = () =>
    r.pressure(
      {
        entries: [],
        message: { role: "assistant", stopReason: "toolUse" },
        context: { contextMessages: entries.map((e: any) => e.message) },
      } as any,
      ctx,
      pi,
    );
  pi.getSettings = () => ({ compaction: { enabled: false, keepRecentTokens: 1 } });
  assert.equal(await probe(), undefined);
  pi.getSettings = () => ({ compaction: { enabled: true, keepRecentTokens: 1 } });
  ctx.signal = AbortSignal.abort();
  assert.equal(await probe(), undefined);
  ctx.signal = new AbortController().signal;
  assert.equal(await probe(), undefined);
  assert.equal(r.status(ctx).deferred, 1);
  assert.equal(r.db.checkpoint(), undefined);
  assert.equal(aborted(), 0);
  await r.kernel.drain();
  assert.ok((await probe())?.entries.length);
  r.sync(ctx);
  assert.equal(r.status(ctx).proactive, 0);
  const draft = (await probe())!.entries[0];
  entries.push({ ...draft, id: "saved", parentId: "c", fromHook: true });
  r.sync(ctx);
  assert.equal(r.status(ctx).proactive, 1);
  assert.equal(r.db.checkpoint()?.confirmed, "saved");
});

test("checkpoint recovery blocks only until inherited evidence is covered, even across restart under pressure", async (t) => {
  const { ctx, pi, add, entries, compact, aborted } = harness(t);
  const c = config();
  const access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  add("a", "protect signal", "user");
  add("b", "task: measure signal");
  let r = new Runtime(ctx, c, access);
  const cp = (await r.compact(compact(), ctx, pi))!.compaction!;
  await r.close();
  rmSync(r.file);
  entries.push({ type: "compaction", id: "c", parentId: "b", ...cp });
  add("d", "failed attempt");
  entries.push({ type: "context_edit", id: "e", parentId: "d", targetId: "d", replacement: null });
  ctx.model.contextWindow = 272000;
  ctx.model.maxTokens = 128000;
  ctx.getContextUsage = () => ({ tokens: 229045, contextWindow: 272000 });
  const project = () =>
    r.context({ messages: [{ role: "compactionSummary", summary: cp.summary }] } as any, ctx);
  r = new Runtime(ctx, c, access);
  t.after(() => r.close());
  assert.equal(project(), undefined);
  assert.equal(aborted(), 1);
  assert.match(r.status(ctx).contextIssue!, /recovery pending/);
  assert.match(formatStatus(r.status(ctx)), /Restoring checkpoint/);
  r.maintain(ctx);
  await flush();
  assert.equal(r.status(ctx).semanticLag, 0);
  assert.equal(r.status(ctx).contextIssue, null);
  assert.doesNotMatch(formatStatus(r.status(ctx)), /Restoring checkpoint|recovery pending/);
  assert.equal(r.db.checkpoint(), undefined);
  await r.close();
  r = new Runtime(ctx, c, access);
  assert.equal(r.status(ctx).semanticLag, 0);
  add("f", "continue now", "user");
  assert.match(JSON.stringify(project()), /protect signal/);
  assert.equal(r.status(ctx).semanticLag, 1);
  assert.equal(aborted(), 1);
  assert.equal(r.status(ctx).managedBudget, 2000);
  assert.equal(r.status(ctx).metrics.calls, 0);
});

test("a new turn queued during catch-up cannot move the inherited recovery boundary", async (t) => {
  const { ctx, pi, add, entries, compact, aborted } = harness(t);
  const c = config(),
    access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  add("a", "preserve original", "user");
  add("b", "task: compare alternatives");
  const original = new Runtime(ctx, c, access);
  const cp = (await original.compact(compact(), ctx, pi))!.compaction!;
  await original.close();
  rmSync(original.file);
  entries.push({ type: "compaction", id: "c", parentId: "b", ...cp });
  add("d", "failed attempt");
  entries.push({ type: "context_edit", id: "e", parentId: "d", targetId: "d", replacement: null });
  const r = new Runtime(ctx, c, access);
  t.after(() => r.close());
  const project = () =>
    r.context({ messages: [{ role: "compactionSummary", summary: cp.summary }] } as any, ctx);
  const job = r.kernel.run();
  add("f", "new turn", "user");
  assert.equal(project(), undefined);
  assert.equal(aborted(), 1);
  assert.ok(await job);
  assert.equal(r.status(ctx).semanticLag, 1);
  const result = project();
  assert.match(JSON.stringify(result), /new turn/);
  assert.equal(aborted(), 1);
  assert.equal(r.status(ctx).recovering, false);
  assert.equal(r.status(ctx).semanticLag, 1);
  assert.equal(r.db.checkpoint(), undefined);
});

test("status keeps current diagnostic signals without stale import detail or internal data", async (t) => {
  const { ctx } = harness(t);
  const c = config();
  const runtime = new Runtime(ctx, c, (await resolveAccess(ctx, c, new AbortController().signal))!);
  t.after(() => runtime.close());
  const state = runtime.status(ctx);
  const report = formatStatus({
    ...state,
    projectGeneration: "x".repeat(64),
    import: {
      phase: "active",
      processed: 2936,
      inputDigest: "hidden",
      lastRejection: "selectionTopic" as any,
      repairs: 71,
    },
    main: { input: 50, cacheRead: 150, cacheWrite: 0, output: 15, cost: 0.125 },
    worker: { input: 905188, output: 66456, cacheRead: 0, cacheWrite: 0, cost: 2.474936 },
  });
  assert.match(report, /PMK active · caught up/);
  assert.match(report, /Project: active · 2,936 processed/);
  assert.match(report, /Main: 200 in \/ 15 out · 75.0% cached/);
  assert.match(report, /Worker: 905,188 in \/ 66,456 out · \$2.47/);
  assert.doesNotMatch(report, /hidden|selectionTopic|71 repairs|xxxx|\{|0\/0 project|Checkpoints:/);
  const failure = formatStatus({
    ...state,
    workerHealth: {
      state: "open",
      consecutiveFailures: 2,
      lastFailure: "timeout",
      retryAt: Date.now() + 600000,
    },
    import: { phase: "failed", failure: "timeout" },
  });
  assert.match(failure, /Worker open: timeout · probe on activity/);
  assert.match(failure, /Import: failed \(timeout\)/);
  assert.doesNotMatch(failure, /caught up/);
});

test("coverage before threshold or overflow; cancellation, failed and conflicting ownership do not confirm", async (t) => {
  const { ctx, pi, entries, add, compact } = harness(t);
  add("a", "alpha", "user");
  add("b", "decision: beta test");
  const no = config({ compactionCatchUpMaxChunks: 0 });
  const access = (await resolveAccess(ctx, no, new AbortController().signal))!;
  let r = new Runtime(ctx, no, access);
  assert.equal(await r.compact(compact("threshold"), ctx, pi), undefined);
  assert.ok(r.status(ctx).fallbacks);
  await r.close();
  r = new Runtime(ctx, { ...no, compactionCatchUpMaxChunks: 2 }, access);
  t.after(() => r.close());
  assert.equal(await r.compact({ ...compact(), signal: AbortSignal.abort() }, ctx, pi), undefined);
  assert.ok(r.db.pending(1).length);
  assert.ok(await r.compact(compact("overflow"), ctx, pi));
  assert.equal(r.status(ctx).optionalRecall, false);
  r.confirm(ctx, true);
  assert.equal(r.db.checkpoint(), undefined);
  assert.ok(await r.compact(compact("threshold"), ctx, pi));
  entries.push({
    id: "c",
    parentId: "b",
    type: "compaction",
    summary: "different owner",
    firstKeptEntryId: "b",
  });
  r.confirm(ctx);
  assert.ok(r.paused);
  assert.equal(r.db.checkpoint(), undefined);
  const call: any = {
    id: "one",
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "1" },
        { type: "toolCall", id: "2" },
      ],
    },
  };
  const result = (id: string) =>
    ({ type: "message", id, message: { role: "toolResult", toolCallId: id } }) as any;
  assert.equal(validBoundary([call, result("1")], "one"), false);
  assert.equal(validBoundary([call, result("1"), result("2")], "2"), false);
  assert.equal(validBoundary([call, result("1"), result("2")], "one"), true);
});
test("worker through Pi registry is bounded, authenticated by host and tool-free; exclusive store", async (t) => {
  const { ctx, add } = harness(t);
  let calls = 0;
  add("u", "goal", "user");
  ctx.modelRegistry = {
    streamSimple: (model: any, context: any, options: any) => ({
      result: async () => {
        calls++;
        assert.equal(options.reasoning, undefined);
        assert.equal(model.maxTokens, options.maxTokens);
        assert.ok(!context.tools);
        assert.equal(context.messages.length, 1);
        assert.ok(options.maxTokens <= 4000);
        return {
          stopReason: "stop",
          content: [
            { type: "text", text: JSON.stringify({ version: 1, ops: [{ op: "ARCHIVE_ONLY", cite: [0] }] }) },
          ],
          usage: { input: 70, output: 12, cacheRead: 34, cacheWrite: 0, cost: { total: 0.002 } },
        };
      },
    }),
  };
  const access = (await resolveAccess(ctx, config(), new AbortController().signal))!;
  const r = new Runtime(ctx as ExtensionContext, config(), access);
  await r.kernel.drain();
  assert.equal(r.status(ctx).worker.cacheRead, 34);
  assert.equal(calls, 1);
  await r.close();
  const db = new SqliteStore(r.file, "test");
  assert.equal(db.stats().lag, 0);
  assert.throws(() => new SqliteStore(r.file, "test"));
  db.close();
});
test("worker reasoning alone applies to document imports without changing the main model", async (t) => {
  const { agent, cwd, ctx, pi, events, commands, notices } = harness(t);
  writeFileSync(join(agent, "pmk.json"), JSON.stringify({ worker: { reasoning: "low" } }));
  writeFileSync(join(cwd, "notes"), "lesson: mineral sample");
  ctx.thinkingLevel = "high";
  ctx.model.reasoning = true;
  const stream = ctx.modelRegistry.streamSimple;
  const calls: string[] = [];
  ctx.modelRegistry.streamSimple = (model: any, context: any, options: any) => {
    assert.equal(model.id, ctx.model.id);
    assert.equal(model.maxTokens, 4000);
    calls.push(options.reasoning);
    return stream(model, context, options);
  };
  ctx.ui.confirm = async (_: string, body: string) => {
    assert.match(body, /faux\/test \(reasoning: low\)/);
    return true;
  };
  pmk(pi);
  await events.session_start({}, ctx);
  t.after(() => events.session_shutdown());
  await commands["pmk:import"]("notes", ctx);
  await commands["pmk:status"]("", ctx);
  const status = notices.at(-1)!;
  assert.match(status, /Worker: faux\/test \(reasoning: low\)/);
  assert.match(status, /Project: active/);
  assert.deepEqual(calls, ["low"]);
  assert.equal(ctx.thinkingLevel, "high");
  assert.equal(ctx.model.maxTokens, 4096);
});
test("only worker.model, worker.reasoning and exclude are public; environment settings are ignored", (t) => {
  const { agent } = harness(t);
  const file = join(agent, "pmk.json");
  const old = process.env.PMK_CONFIG;
  process.env.PMK_CONFIG = '{"worker":{"model":"leak/wrong","reasoning":"high"}}';
  t.after(() => {
    if (old === undefined) delete process.env.PMK_CONFIG;
    else process.env.PMK_CONFIG = old;
  });
  assert.deepEqual(settings().worker, { reasoning: "off" });
  assert.deepEqual(settings().exclude, []);
  for (const bad of [
    { mode: "active" },
    { enabled: false },
    { workerMode: "fake" },
    { coding: true },
    { managedMaxTokens: 20000 },
    { workerModel: "test/mini" },
    { worker: "test/mini" },
    { worker: { model: "bad" } },
    { worker: { reasoning: "auto" } },
    { worker: { reasoning: true } },
    { worker: { thinking: "medium" } },
    { reasoning: "high" },
    { exclude: [""] },
    null,
    [],
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => settings());
  }
  for (const reasoning of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const worker = { model: "foo/test/model", reasoning };
    writeFileSync(file, JSON.stringify({ worker, exclude: ["private"] }));
    assert.deepEqual(settings().worker, worker);
  }
  assert.deepEqual(settings().exclude, ["private"]);
});

test("a mismatched session header prevents storage, reads, inference, tools and compaction", async (t) => {
  const { ctx, agent, pi, events, commands, tools, add, compact, notices } = harness(t);
  add("s", "secret", "user");
  pmk(pi);
  let reads = 0,
    prompts = 0,
    calls = 0;
  ctx.sessionManager.getBranch = () => {
    reads++;
    return [];
  };
  ctx.modelRegistry.streamSimple = () => {
    calls++;
  };
  ctx.sessionManager.getHeader = () => ({ cwd: agent });
  ctx.ui.confirm = async () => {
    prompts++;
    return false;
  };
  for (const ui of [true, false]) {
    ctx.hasUI = ui;
    await events.session_start({}, ctx);
    await events.turn_end({ entries: [] }, ctx);
    assert.equal(events.context_with_system({ messages: [] }, ctx), undefined);
    assert.match(
      (
        await tools.pmk_link(
          "id",
          { artifact: "none", relation: "supports", evidenceIds: ["s"] },
          null,
          null,
          ctx,
        )
      ).content[0].text,
      /not registered/,
    );
    assert.equal(await events.session_before_compact(compact(), ctx), undefined);
    await commands["pmk:import"]("", ctx);
    await commands["pmk:status"]("", ctx);
    assert.match(notices.at(-1)!, /^PMK inactive/);
    assert.match(
      (await tools.pmk_recall("q", { query: "secret" }, null, null, ctx)).content[0].text,
      /unavailable/,
    );
    await events.session_shutdown();
  }
  assert.deepEqual([prompts, reads, calls], [0, 0, 0]);
  assert.equal(existsSync(join(agent, "pmk")), false);
});

test("automatic interactive and headless startup respects model changes, exclusions and project isolation", async (t) => {
  const { ctx, agent, pi, events, commands, notices, add, tools } = harness(t);
  add("s", "private marker", "user");
  pmk(pi);
  t.after(() => events.session_shutdown());
  let prompts = 0;
  ctx.ui.confirm = async () => {
    prompts++;
    return true;
  };
  const status = async () => {
    await commands["pmk:status"]("", ctx);
    return notices.at(-1)!;
  };
  await events.session_start({}, ctx);
  assert.match(await status(), /Worker: faux\/test \(reasoning: off\)/);
  assert.match(await status(), /Memory: 1 entr/);
  const recall = async () =>
    (await tools.pmk_recall("q", { evidenceIds: ["s"] }, null, null, ctx)).content[0].text;
  assert.match(await recall(), /private marker/);
  await events.session_shutdown();
  ctx.hasUI = false;
  await events.session_start({}, ctx);
  assert.match(await status(), /^PMK active/);
  await commands["pmk:import"]("", ctx);
  assert.match(notices.at(-1)!, /import unavailable/);
  ctx.model = { ...ctx.model, provider: "other" };
  assert.match(await recall(), /unavailable/);
  await events.model_select({}, ctx);
  assert.match(await status(), /Worker: other\/test/);
  const file = join(agent, "pmk.json");
  writeFileSync(file, JSON.stringify({ worker: { model: "test/mini" } }));
  await events.model_select({}, ctx);
  assert.match(await status(), /^PMK inactive .*worker model unavailable/);
  ctx.modelRegistry.find = () => ({ ...ctx.model, provider: "test", id: "mini" });
  await events.model_select({}, ctx);
  assert.match(await status(), /Worker: test\/mini/);
  ctx.model.baseUrl = "https://changed.invalid";
  assert.match(await recall(), /unavailable/);
  await events.model_select({}, ctx);
  assert.match(await recall(), /private marker/);
  writeFileSync(file, JSON.stringify({ worker: { model: "test/mini" }, exclude: ["private"] }));
  await events.model_select({}, ctx);
  assert.match(await recall(), /excluded/);
  assert.doesNotMatch(await recall(), /private marker/);
  ctx.cwd = agent;
  assert.match(await recall(), /unavailable/);
  assert.equal(prompts, 0);
  assert.equal(existsSync(join(agent, "pmk", "permissions")), false);
});
test("prior foreign compaction prevents ownership without relying on handler order", async (t) => {
  const { pi, ctx, entries, events, add, compact } = harness(t);
  add("a", "earlier", "user");
  entries.push({
    id: "b",
    type: "compaction",
    parentId: "a",
    firstKeptEntryId: "a",
    summary: "external",
    fromHook: true,
  });
  pmk(pi);
  await events.session_start({}, ctx);
  t.after(() => events.session_shutdown());
  assert.equal(await events.session_before_compact(compact(), ctx), undefined);
  assert.equal(events.context_with_system({ messages: [] }, ctx), undefined);
});
test("a transient worker failure delegates, backs off, and automatically catches up", async (t) => {
  const { ctx, pi, add, compact } = harness(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const stream = ctx.modelRegistry.streamSimple;
  let calls = 0;
  ctx.modelRegistry.streamSimple = (...args: any[]) => {
    if (!calls++) throw Error("transient");
    return stream(...args);
  };
  add("a", "goal", "user");
  add("b", "task: continue");
  const c = config(),
    access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  const r = new Runtime(ctx, c, access);
  t.after(() => r.close());
  r.maintain(ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await r.compact(compact(), ctx, pi), undefined);
  assert.equal(r.status(ctx).optionalRecall, false);
  assert.equal(calls, 1);
  t.mock.timers.tick(60001);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(r.db.pending(1).length, 0);
  assert.equal(r.status(ctx).optionalRecall, true);
  assert.ok(await r.compact(compact(), ctx, pi));
});
test("busy store recovers automatically on later work", async (t) => {
  const { ctx, pi, events, commands, notices } = harness(t);
  const c = config(),
    access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  const held = new Runtime(ctx, c, access);
  ctx.ui.confirm = async () => assert.fail("no extra prompt");
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  pmk(pi);
  t.after(() => events.session_shutdown());
  await events.session_start({}, ctx);
  assert.match(notices.at(-1)!, /paused/);
  await held.close();
  t.mock.timers.tick(60001);
  await events.before_agent_start({}, ctx);
  await commands["pmk:status"]("", ctx);
  assert.match(notices.at(-1)!, /^PMK active/);
});
test("inaccessible database fails open for ordinary Pi, without exposure of content", async (t) => {
  const { agent, ctx, events, pi, notices } = harness(t);
  writeFileSync(join(agent, "pmk"), "do-not-log");
  pmk(pi);
  await events.session_start({}, ctx);
  assert.match(notices[0], /paused/);
  assert.doesNotMatch(notices[0], /do-not-log/);
  assert.equal(await events.session_before_compact({}, ctx), undefined);
  assert.equal(events.context_with_system({}, ctx), undefined);
});
test("idle handoff is indexed below trigger, not a running or failed job, also after restart", async (t) => {
  const { ctx, add } = harness(t);
  const c = config(),
    access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  add("a", "amber handoff: compare under shade");
  for (let i = 0; i < 2; i++) {
    const r = new Runtime(ctx, c, access);
    t.after(() => r.close());
    r.maintain(ctx);
    await flush();
    const report = formatStatus(r.status(ctx));
    assert.match(report, /below trigger.*searchable/);
    assert.equal(r.kernel.inspect({ query: "amber" }).items[0].id, "a");
    assert.equal(r.kernel.metrics.calls, 0);
    if (i) {
      await r.kernel.drain();
      assert.equal(r.kernel.inspect({ query: "amber" }).items[0].id, "a");
      assert.equal(r.kernel.metrics.calls, 1);
    }
    await r.close();
  }
});
for (const mode of [
  "early",
  "deadline",
  "late",
  "cancel",
  "navigate",
  "outage",
  "shutdown",
  "pressure",
  "safe",
])
  test(`inherited crossing receipt: ${mode}`, async (t) => {
    const { ctx, add, entries, pi, compact, aborted } = harness(t);
    const c = config(),
      access = (await resolveAccess(ctx, c, new AbortController().signal))!;
    add("a", "retain green", "user");
    add("b", "task: compare");
    const prior = new Runtime(ctx, c, access);
    const cp = (await prior.compact(compact(), ctx, pi))!.compaction!;
    await prior.close();
    // A fresh branch index inherits the marker, not a local checkpoint receipt.
    rmSync(prior.file);
    entries.push({ type: "compaction", id: "c", parentId: "b", ...cp });
    add("d", "noise");
    if (mode !== "safe")
      entries.push({ type: "context_edit", id: "e", parentId: "d", targetId: "d", replacement: null });
    add("f", "shared tail");
    add("g", "sibling");
    const original = new Runtime(ctx, c, access);
    await original.kernel.drain();
    assert.equal(original.db.stats().jobs, 1);
    await original.close();
    entries.pop();
    const r = new Runtime(ctx, c, access);
    t.after(() => r.close());
    assert(r.status(ctx).recovering);
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 500 });
    const gate = Promise.withResolvers<void>(),
      cancel = new AbortController();
    ctx.signal = cancel.signal;
    const stream = ctx.modelRegistry.streamSimple;
    ctx.modelRegistry.streamSimple = (...args: any[]) => ({
      result: async () => {
        await gate.promise;
        return stream(...args).result();
      },
    });
    r.maintain(ctx);
    assert.match(formatStatus(r.status(ctx)), /running/);
    add("new", "continue", "user");
    const pending = r.request({ messages: [{ role: "compactionSummary", summary: cp.summary }] } as any, ctx);
    if (mode === "safe") {
      assert.equal(pending, undefined);
      assert.equal(aborted(), 0);
      return;
    }
    assert(pending instanceof Promise);
    t.mock.timers.tick(mode === "deadline" ? 15000 : mode === "late" ? 15001 : 14999);
    if (mode === "cancel") cancel.abort();
    if (mode === "navigate") entries.pop();
    if (mode === "shutdown") await r.close();
    if (mode === "pressure") ctx.model.contextWindow = 1024;
    if (mode === "outage") gate.reject(Error("offline"));
    else if (!["deadline", "late", "cancel"].includes(mode)) gate.resolve();
    const result = await pending;
    if (mode === "early") {
      assert.match(JSON.stringify(result), /retain green/);
      assert.equal(aborted(), 0);
      assert.equal(r.status(ctx).contextIssue, null);
    } else assert.equal(aborted(), 1);
    gate.resolve();
    await flush();
    if (mode !== "shutdown") {
      assert.equal(r.db.checkpoint(), undefined);
      assert.equal(r.db.evidence("g"), undefined);
      assert.equal(r.status(ctx).recovering, mode === "outage");
      assert.equal(
        r.status(ctx).contextIssue === "checkpoint recovery pending; allow catch-up",
        mode === "outage",
      );
    }
  });
test("an inherited summary without a matching privacy policy cannot pass through during recovery", async (t) => {
  const { ctx, pi, add, entries, compact, aborted } = harness(t);
  const c = config(),
    access = (await resolveAccess(ctx, c, new AbortController().signal))!;
  add("a", "protect signal", "user");
  add("b", "task: inspect");
  const prior = new Runtime(ctx, c, access);
  const cp = (await prior.compact(compact(), ctx, pi))!.compaction!;
  await prior.close();
  rmSync(prior.file);
  entries.push({
    type: "compaction",
    id: "c",
    parentId: "b",
    ...cp,
    details: { pmk: (cp.details as any).pmk },
  });
  const r = new Runtime(ctx, c, access);
  t.after(() => r.close());
  const request = () =>
    r.context({ messages: [{ role: "compactionSummary", summary: cp.summary }] } as any, ctx);
  assert(r.status(ctx).recovering);
  request();
  assert.equal(aborted(), 1);
  await r.kernel.drain();
  assert.match(JSON.stringify(request()), /protect signal/);
  assert.equal(aborted(), 1);
});
