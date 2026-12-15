import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fake } from "../bench/fake.js";
import { live } from "../bench/live.js";
import { analyze, MeteredWorker, replay } from "../bench/replay.js";
import { hash } from "../src/source.js";

const header = { type: "session", version: 3, id: "session" };
const content = "privateMarker abcdefghi lexicalSample";
function fixture(t: TestContext, rows: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "replay-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "log.jsonl");
  writeFileSync(path, [header, ...rows].map((r) => JSON.stringify(r)).join("\r\n"));
  return { path, dir };
}
const tool = { type: "message", id: "a", parentId: null, message: { role: "toolResult", content } };
const compact = { id: "b", parentId: "a", type: "compaction", summary: "🎯" };

test("analyze: Unicode code points, cached input, missing usage, hook, unknown type", async (t) => {
  const { path } = fixture(t, [
    tool,
    compact,
    {
      id: "c",
      parentId: "b",
      type: "message",
      message: { role: "assistant", stopReason: "error", usage: { input: 8 } },
    },
    {
      id: "d",
      parentId: "c",
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", usage: { input: 1, cacheRead: 2, cacheWrite: 3 } },
    },
    { id: "e", parentId: "d", type: "unknown" },
    { ...compact, id: "f", parentId: "e", summary: "xyz", fromHook: true },
  ]);
  const { report } = await analyze(path);
  assert.deepEqual(report.summaryChars, [1, 3]);
  assert.equal(report.growth, 3);
  assert.deepEqual(report.postInput, [6, null]);
  assert.equal(report.missingPost, 1);
  assert.equal(report.entries, 7);
  assert.equal(report.hook, 1);
  assert.equal(report.unknown, 1);
  assert(!JSON.stringify(report).includes(content));
});
test("reject unsupported versions, malformed lines, forward and duplicate IDs", async (t) => {
  for (const rows of [[tool, tool], [compact]]) await assert.rejects(analyze(fixture(t, rows).path));
  const { path } = fixture(t, []);
  for (const bad of ["{", JSON.stringify({ ...header, version: 1 })]) {
    writeFileSync(path, bad);
    await assert.rejects(analyze(path));
  }
});
test("replay selected ancestry uses only prior visible evidence; omission invalidates future probe", async (t) => {
  const { path } = fixture(t, [
    tool,
    compact,
    { ...tool, id: "other", parentId: "a" },
    { id: "c", parentId: "b", type: "context_edit", targetId: "a", replacement: null },
    { ...tool, id: "d", parentId: "c" },
    { id: "e", parentId: "d", type: "context_edit", targetId: "d", replacement: null },
    { ...compact, id: "f", parentId: "e" },
  ]);
  const input = await analyze(path);
  const early = await replay(path, input, { leaf: "b", every: 1 });
  assert.equal(early.checkpoint, 2);
  assert.equal(early.entries, 2);
  assert.equal(early.exact, 1);
  assert.equal(early.annotations[0].reference, hash(JSON.stringify(["a", 0, hash(content)])));
  assert(!JSON.stringify(early).includes("privateMarker"));
  const full = await replay(path, input);
  assert.equal(full.entries, 6);
  assert.equal(full.compactions, 2);
  assert.deepEqual(full.annotations, early.annotations);
  assert.equal(full.violations, 0);
  assert.equal(full.lag, 0);
  await assert.rejects(replay(path, input, { leaf: "missing" }));
  writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify({ ...tool, type: "custom" })}`);
  await assert.rejects(replay(path, input));
});
test("resume after an interrupted extraction, without repeating successful requests", async (t) => {
  const { path, dir } = fixture(t, [tool, compact, { ...tool, id: "c", parentId: "b" }]);
  const input = await analyze(path);
  let calls = 0;
  const worker = {
    ...fake,
    complete: async (...args: Parameters<typeof fake.complete>) => {
      if (++calls === 2) throw Error("interrupted");
      return fake.complete(...args);
    },
  };
  await assert.rejects(replay(path, input, {}, worker, dir));
  const result = await replay(path, input, {}, worker, dir);
  assert(result.resumed);
  assert.equal(calls, 3);
  assert.equal(result.jobs, 2);
  assert.equal(result.lag, 0);
});
test("model requires strict USD reservation before dispatch, persisted even after failure", async (t) => {
  const { dir } = fixture(t, []);
  for (const cap of ["NaN", "1e4", "-1", "0.143999", "Infinity"])
    assert.throws(() => new MeteredWorker(dir, cap, "key"));
  const mock = t.mock.method(globalThis, "fetch", async () => {
    throw Error("offline");
  });
  for (let i = 0; i < 2; i++) {
    const w = new MeteredWorker(dir, "0.144", "key");
    try {
      await assert.rejects(w.complete("test", 4000, new AbortController().signal));
      assert.equal(w.reserved, 144000);
    } finally {
      w.close();
    }
  }
  assert.equal(mock.mock.callCount(), 1);
});
test("live evaluation accepts only explicit, budgeted synthetic work; no file arguments", async (t) => {
  const { dir, path } = fixture(t, []);
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "mock";
  t.after(() => {
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    calls++;
    const { model, messages } = JSON.parse(String(options.body));
    assert.equal(messages.length, 1);
    const content = await fake.complete(messages[0].content, 4000, new AbortController().signal);
    return Response.json({
      model,
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ finish_reason: "stop", message: { content } }],
    });
  });
  const args = [
    "--domain=coding",
    "--variant=E",
    "--model=openai/gpt-4o-mini-2024-07-18",
    "--max-usd=6",
    `--state=${dir}`,
  ];
  await assert.rejects(live(args));
  await assert.rejects(live([...args, "--allow-upload", path]));
  assert.equal(calls, 0);
  const report = await live([...args, "--allow-upload"]);
  assert.equal(report.total, 84);
  assert.equal(calls, 38);
  assert.equal(report.reservedMicros, 38 * 144000);
  assert.equal(report.usage.input, 3800);
});
test("CLI fails closed, redacts errors and requires separate upload permission", (t) => {
  const { path } = fixture(t, [tool]);
  for (const args of [["analyze"], ["replay", "--worker=model", "--allow-local"]]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "bench/replay.ts", ...args, path], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Replay failed/);
    assert(!result.stderr.includes(path));
    assert(!result.stderr.includes(content));
  }
});
