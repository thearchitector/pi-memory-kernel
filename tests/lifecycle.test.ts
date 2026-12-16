import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fake } from "../bench/fake.js";
import { authorize, settings } from "../src/access.js";
import { config } from "../src/config.js";
import pmk from "../src/index.js";
import { Runtime, validBoundary } from "../src/pi.js";
import { SqliteStore } from "../src/sqlite.js";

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
      complete: async (_m: unknown, { messages }: any, { maxTokens, signal }: any) => ({
        stopReason: "stop",
        usage: {},
        content: [{ type: "text", text: await fake.complete(messages[0].content, maxTokens, signal) }],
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
  assert.equal(JSON.parse(notices.at(-1)!).import.phase, "awaiting confirmation");
  key("\x1b");
  await promise;
  assert.equal(events.input({}, ctx), undefined);
  ctx.ui.confirm = async () => true;
  await commands["pmk:import"]('"README.md"', ctx);
  await commands["pmk:status"]("", ctx);
  assert.equal(JSON.parse(notices.at(-1)!).import.phase, "active");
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
});
test("candidate crash reconciliation against actual persisted boundary and summary; repeated context, smaller window, edit omission", async (t) => {
  const { ctx, pi, add, entries, compact, aborted } = harness(t);
  add("a", "alpha constraint", "user");
  add("b", "task: investigate yellowBeta");
  const c = config();
  const access = (await authorize(ctx, c, new AbortController().signal))!;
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
  entries.push({ type: "context_edit", id: "d", parentId: "c", targetId: "b", replacement: null });
  const latest = r.context(e, ctx)!;
  assert.doesNotMatch(JSON.stringify(latest), /yellowBeta/);
  ctx.model.contextWindow = 2048;
  assert.equal(r.context(e, ctx), undefined);
  assert.equal(aborted(), 1);
  assert.equal(r.status(ctx).managed, 0);
});
test("coverage before threshold or overflow; cancellation, failed and conflicting ownership do not confirm", async (t) => {
  const { ctx, pi, entries, add, compact } = harness(t);
  add("a", "alpha", "user");
  add("b", "decision: beta test");
  const no = config({ compactionCatchUpMaxChunks: 0 });
  const access = (await authorize(ctx, no, new AbortController().signal))!;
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
    complete: async (_m: unknown, context: any, options: any) => {
      calls++;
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
  };
  const access = (await authorize(ctx, config(), new AbortController().signal))!;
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
test("only workerModel and exclude are public; environment settings are ignored", (t) => {
  const { agent } = harness(t);
  const file = join(agent, "pmk.json");
  const old = process.env.PMK_CONFIG;
  process.env.PMK_CONFIG = '{"enabled":false,"workerModel":"leak/wrong"}';
  t.after(() => {
    if (old === undefined) delete process.env.PMK_CONFIG;
    else process.env.PMK_CONFIG = old;
  });
  assert.equal(settings().workerModel, undefined);
  assert.deepEqual(settings().exclude, []);
  for (const bad of [
    { mode: "active" },
    { enabled: false },
    { workerMode: "fake" },
    { coding: true },
    { managedMaxTokens: 20000 },
    { workerModel: "bad" },
    { exclude: [""] },
    null,
    [],
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => settings());
  }
  writeFileSync(file, JSON.stringify({ workerModel: "foo/test/model", exclude: ["private"] }));
  assert.equal(settings().workerModel, "foo/test/model");
  assert.deepEqual(settings().exclude, ["private"]);
});

test("decline or no UI means no store, reads, extraction, injection, compaction or import", async (t) => {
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
  ctx.modelRegistry.complete = () => {
    calls++;
  };
  ctx.ui.confirm = async (_: string, body: string) => {
    prompts++;
    assert.match(body, /faux\/test/);
    assert.match(body, /charges/);
    assert.match(body, /unencrypted/);
    assert.match(body, /secrets/);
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
    assert.equal(JSON.parse(notices.at(-1)!).authorized, false);
    assert.match(
      (await tools.pmk_recall("q", { query: "secret" }, null, null, ctx)).content[0].text,
      /unavailable/,
    );
    await events.session_shutdown();
  }
  assert.deepEqual([prompts, reads, calls], [1, 0, 0]);
  assert.equal(existsSync(join(agent, "pmk")), false);
});

test("consent survives restart, follows resolved destinations and exclusion scope, never falls back to another worker", async (t) => {
  const { ctx, agent, pi, events, commands, notices, cwd } = harness(t);
  pmk(pi);
  t.after(() => events.session_shutdown());
  let prompts = 0;
  ctx.ui.confirm = async () => {
    prompts++;
    return true;
  };
  const status = async () => {
    await commands["pmk:status"]("", ctx);
    return JSON.parse(notices.at(-1)!);
  };
  await events.session_start({}, ctx);
  assert.equal((await status()).workerModel, "faux/test");
  await events.session_shutdown();
  ctx.hasUI = false;
  await events.session_start({}, ctx);
  assert.equal((await status()).authorized, true);
  ctx.model = { ...ctx.model, provider: "other" };
  await events.model_select({}, ctx);
  assert.equal((await status()).authorized, false);
  ctx.hasUI = true;
  await events.model_select({}, ctx);
  assert.equal((await status()).workerModel, "other/test");
  const file = join(agent, "pmk.json");
  writeFileSync(file, JSON.stringify({ workerModel: "test/mini" }));
  await events.model_select({}, ctx);
  assert.equal((await status()).authorized, false);
  ctx.modelRegistry.find = () => ({ ...ctx.model, provider: "test", id: "mini" });
  await events.model_select({}, ctx);
  assert.equal((await status()).workerModel, "test/mini");
  ctx.model.baseUrl = "https://changed.invalid";
  await events.model_select({}, ctx);
  writeFileSync(file, JSON.stringify({ workerModel: "test/mini", exclude: ["private"] }));
  await events.model_select({}, ctx);
  assert.equal(prompts, 5);
  ctx.cwd = agent;
  await events.session_start({}, ctx);
  assert.equal((await status()).authorized, false);
  ctx.sessionManager.getHeader = () => ({ cwd: agent });
  ctx.hasUI = false;
  await events.session_start({}, ctx);
  assert.equal((await status()).authorized, false);
  assert.notEqual(agent, cwd);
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
  const complete = ctx.modelRegistry.complete;
  let calls = 0;
  ctx.modelRegistry.complete = async (...args: any[]) => {
    if (!calls++) throw Error("transient");
    return complete(...args);
  };
  add("a", "goal", "user");
  add("b", "task: continue");
  const c = config(),
    access = (await authorize(ctx, c, new AbortController().signal))!;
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
test("busy store recovers on later work using the existing receipt, without another dialog", async (t) => {
  const { ctx, pi, events, commands, notices } = harness(t);
  const c = config(),
    access = (await authorize(ctx, c, new AbortController().signal))!;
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
  assert.equal(JSON.parse(notices.at(-1)!).authorized, true);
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
