import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import { identify } from "../src/discovery.js";
import { documentInstruction } from "../src/documents.js";
import { Generations, type Progress } from "../src/generations.js";
import { bootstrap, type ImportOptions, type Plan } from "../src/import.js";
import { Kernel } from "../src/kernel.js";
import { hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";

const timestamp = "2026-03-01T00:00:00Z";
function msg(id: string, parentId: string | null, content: string, role = "assistant") {
  return { type: "message", timestamp, id, parentId, message: { role, content } };
}
async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pmk-import-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cwd = join(root, "work"),
    sessionDir = join(root, "history"),
    parent = join(root, "storage");
  for (const dir of [cwd, sessionDir]) mkdirSync(dir);
  const log = (id: string, entries: unknown[], parentSession?: string) => {
    const f = join(sessionDir, `${id}.jsonl`);
    writeFileSync(
      f,
      `${[{ type: "session", cwd, id, timestamp, version: 3, parentSession }, ...entries].map((x) => JSON.stringify(x)).join("\n")}\n`,
    );
    return f;
  };
  const progress: Progress[] = [],
    plans: Plan[] = [];
  const options: ImportOptions = {
    cwd,
    sessionDir,
    parent,
    audience: { session: "live" },
    config: config(),
    worker: fake,
    price: fake.price,
    signal: new AbortController().signal,
    confirm: async (p) => {
      plans.push(p);
      return true;
    },
    report: (p) => progress.push(p),
  };
  const { identity } = await identify(cwd);
  const catalog = new Generations(parent, identity);
  t.after(() => catalog.close());
  return {
    cwd,
    log,
    options,
    catalog,
    plans,
    progress,
    identity,
    dir: join(parent, "projects", hash(identity)),
  };
}
test("import deduplicates forks, masks edits and abandoned paths, labels old beliefs as historical, isolates families and preserves originals", async (t) => {
  const { cwd, log, options, catalog, plans } = await fixture(t);
  const doc = join(cwd, "AGENTS.md");
  writeFileSync(doc, "Maintain 4096-byte pages and a reversible format.");
  const shared = msg("shared", null, "lesson [quartz]: quartz threshold 0.813; never drop receipts");
  const a = log("root", [
    shared,
    msg("x", "shared", "abandonedOnly"),
    msg("kept", "shared", "belief [old]: lib.ts currently uses obsoleteRule"),
    msg("k", "kept", "earlierPrivate"),
    {
      type: "context_edit",
      id: "edit",
      parentId: "k",
      timestamp,
      targetId: "k",
      replacement: { content: "substituteToken" },
    },
  ]);
  const b = log("child", [shared, msg("z", "shared", "decision [fork]: childOnly boundary")], a);
  log("live", [msg("do-not-import", null, "liveSecret")]);
  const before = [a, b, doc].map((f) => hash(readFileSync(f, "utf8")));
  const first = await bootstrap(options);
  assert.ok(first.changed);
  assert.equal(catalog.active, first.key);
  assert.equal(plans[0].sessions, 2);
  assert.equal(plans[0].duplicates, 1);
  assert.equal(plans[0].documents, 0);
  const second = await bootstrap({ ...options, paths: ["AGENTS.md"] });
  assert.ok(second.changed);
  assert.equal(plans[1].documents, 1);
  assert.equal(plans[1].sessions, 0);
  assert.equal(plans[0].estimatedUSD, 0);
  const library = catalog.open(options.audience)!;
  t.after(() => library.close());
  const live = new SqliteStore(":memory:", "live");
  t.after(() => live.close());
  const k = new Kernel(live, options.config, fake);
  k.attach(library);
  const find = (query: string) => k.inspect({ scope: "project", query, includeHistorical: true }).items;
  assert.equal(find("quartz").filter((r) => r.part === 0).length, 1);
  assert.equal(find("quartz")[0].origin?.entry, "shared");
  assert.equal(find("reversible")[0].origin?.path, "AGENTS.md");
  for (const q of ["abandonedOnly", "earlierPrivate", "liveSecret"]) assert.equal(find(q).length, 0);
  assert.ok(find("substituteToken").length);
  assert.ok(find("obsoleteRule").some((i) => i.status === "historical proposed"));
  const related = catalog.open({ session: "child" })!;
  assert.equal(related.search({ query: "quartz", limit: 1 }).length, 0);
  assert.equal(related.records({ query: "childOnly", limit: 3 }).length, 0);
  related.close();
  const child = catalog.open({ session: "future", parentFileHash: hash(a) })!;
  assert.equal(child.search({ query: "childOnly", limit: 1 }).length, 0);
  child.close();
  const proj = k.project(20000, "quartz");
  assert.match(proj.recall, /0\.813/);
  assert.match(proj.recall, /historical snapshots/);
  assert.doesNotMatch(proj.summary, /quartz/);
  assert.equal((await bootstrap(options)).changed, false);
  assert.equal(plans.length, 2);
  assert.equal(catalog.progress?.calls, 0);
  assert.equal(catalog.progress?.reused, 0);
  assert.deepEqual(
    [a, b, doc].map((f) => hash(readFileSync(f, "utf8"))),
    before,
  );
});
test("import reconciles a visible correction within its own history, retaining both source receipts", async (t) => {
  const { cwd, log, options, catalog } = await fixture(t);
  const events = [msg("e0", null, "belief [delta]: Delta is reversible")];
  for (let i = 1; i < 128; i++) events.push(msg(`e${i}`, `e${i - 1}`, "ok", "toolResult"));
  events.push(msg("e128", "e127", "Delta control disproves reversibility", "toolResult"));
  log("measurements", events);
  await bootstrap({
    ...options,
    worker: {
      ...fake,
      async complete(prompt, max, signal) {
        const batch = JSON.parse(prompt.split("Input:\n")[1]);
        if (!JSON.stringify(batch.events).includes("Delta control"))
          return fake.complete(prompt, max, signal);
        const [old] = batch.candidates;
        assert.match(old.statement, /reversible/);
        return JSON.stringify({
          version: 1,
          ops: [{ op: "CONTRADICT", id: old.id, prior: old.rev, cite: [0] }],
        });
      },
    },
  });
  const library = catalog.open(options.audience)!;
  t.after(() => library.close());
  assert.equal(library.records({ query: "Delta", limit: 5 }).length, 0);
  const [retired] = library.records({ historical: true, limit: 1 });
  assert.equal(retired.status, "contradicted");
  const [later, earlier] = library.history(retired.id);
  assert.equal(later.prior, earlier.rev);
  writeFileSync(join(cwd, "notes.md"), "Independent notes");
  await bootstrap({ ...options, paths: ["notes.md"] });
  const updated = catalog.open(options.audience)!;
  assert.deepEqual(
    updated.history(retired.id).map((r) => r.rev),
    [later.rev, earlier.rev],
  );
  updated.close();
  assert.deepEqual(
    [later, earlier].map((r) => library.origin(r.evidence[0].id)?.entry),
    ["e128", "e0"],
  );
});
test("decline, worker interruption, resume, and cancellation at promotion never replace known-good memory", async (t) => {
  const { cwd, options, catalog, plans } = await fixture(t);
  options.paths = ["README.md"];
  const doc = join(cwd, "README.md");
  writeFileSync(doc, "decision [old]: priorGeneration");
  const old = (await bootstrap(options)).key;
  const prior = catalog.open(options.audience)!;
  t.after(() => prior.close());
  writeFileSync(doc, `lesson [new]: replacementGeneration\n${"content ".repeat(7000)}`);
  let calls = 0;
  const broken = {
    ...fake,
    async complete(...args: Parameters<typeof fake.complete>) {
      if (++calls === 2) throw Error("interrupted");
      return fake.complete(...args);
    },
  };
  const decline = await bootstrap({ ...options, worker: broken, confirm: async () => false });
  assert.equal(decline.changed, false);
  assert.equal(calls, 0);
  await assert.rejects(bootstrap({ ...options, worker: broken }));
  assert.equal(catalog.active, old);
  assert.equal(catalog.progress?.phase, "failed");
  assert.equal(catalog.progress?.calls, 2);
  const controller = new AbortController();
  const resumedCalls: string[] = [];
  await assert.rejects(
    bootstrap({
      ...options,
      signal: controller.signal,
      worker: {
        ...fake,
        async complete(...args) {
          resumedCalls.push(args[0]);
          return fake.complete(...args);
        },
      },
      report: (p) => {
        if (p.phase === "validating") controller.abort();
      },
    }),
  );
  assert.equal(catalog.active, old);
  assert.ok(plans.at(-1)?.resume);
  assert.ok(resumedCalls.length);
  assert.doesNotMatch(resumedCalls[0], /"events":\[\["[^"]+",0,/);
  assert.equal(catalog.progress?.phase, "cancelled");
  const final = await bootstrap({
    ...options,
    worker: {
      ...fake,
      async complete() {
        throw Error("completed jobs must not repeat");
      },
    },
  });
  assert.notEqual(final.key, old);
  assert.equal(catalog.active, final.key);
  assert.equal(prior.search({ query: "priorGeneration", limit: 1 }).length, 1);
  const active = catalog.open(options.audience)!;
  assert.ok(active.search({ query: "replacementGeneration", limit: 1 }).length);
  active.close();
});
test("source drift after consent invalidates the plan and no provider request escapes", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  options.paths = ["README.md"];
  const file = join(cwd, "README.md");
  writeFileSync(file, "prior");
  let calls = 0;
  await assert.rejects(
    bootstrap({
      ...options,
      config: config(),
      price: { input: 1, output: 3 },
      worker: {
        ...fake,
        async complete() {
          calls++;
          return "oops";
        },
      },
      confirm: async (plan) => {
        assert.ok(plan.estimatedUSD! > 0);
        writeFileSync(file, "different");
        return true;
      },
    }),
  );
  assert.equal(calls, 0);
  assert.equal(catalog.active, null);
});
test("large import processes consequential activity in bounded chunks, with backpressure and archive-only receipts", async (t) => {
  const { cwd, options, log, progress, catalog } = await fixture(t);
  const events = Array.from({ length: 5000 }, (_, n) =>
    msg(
      `e${n}`,
      n ? `e${n - 1}` : null,
      n % 50 === 0
        ? `lesson [scale]: checkpoint ${n} failed at measurement 9.5`
        : `sample ${n} ${".".repeat(50)}`,
      "toolResult",
    ),
  );
  log("long", events);
  log("mechanical", [msg("noise", null, "heartbeat", "toolResult")]);
  let inFlight = 0;
  await bootstrap({
    ...options,
    worker: {
      ...fake,
      async complete(...args) {
        assert.equal(inFlight++, 0);
        assert.ok(Buffer.byteLength(args[0]) <= 16000);
        try {
          return await fake.complete(...args);
        } finally {
          inFlight--;
        }
      },
    },
  });
  const last = progress.at(-1)!;
  assert.equal(last.phase, "active");
  assert.equal(last.indexed, 5001);
  assert.ok(last.calls! > 20 && last.calls! < 500);
  assert.ok(progress.every((p) => (p.projectionMax ?? 0) <= 20000 && (p.workerMax ?? 0) <= 16000));
  const library = catalog.open(options.audience)!;
  assert.equal(library.stats().lag, 0);
  assert.ok(library.search({ query: "heartbeat", limit: 1 }).length);
  const record = library.records({ query: "scale", limit: 1 })[0];
  assert.ok(record);
  library.close();
  writeFileSync(join(cwd, "summary.md"), "A separately imported summary.");
  const paths = ["summary.md"];
  const stop = new AbortController();
  await assert.rejects(
    bootstrap({
      ...options,
      paths,
      signal: stop.signal,
      report: (p) => {
        if (p.phase === "extracting") setImmediate(() => stop.abort());
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(catalog.active, last.generation);
  assert.equal(catalog.progress?.calls, 0);
  await bootstrap({ ...options, paths });
  assert.equal(catalog.progress?.calls, 1);
  const combined = catalog.open(options.audience)!;
  assert.equal(combined.stats().entries, 5002);
  assert.equal(combined.stats().lag, 0);
  assert.equal(combined.records({ ids: [record.id], limit: 1 })[0].rev, record.rev);
  combined.close();
});

test("changed imports replay exact proposals, rebuilding record IDs but never guessing candidate revisions", async (t) => {
  const { log, options, catalog } = await fixture(t);
  const events = [msg("start", null, "lesson [reuse]: restore the bundle")];
  for (let i = 1; i <= 128; i++) events.push(msg(`m${i}`, events.at(-1)!.id, `ordinary message ${i}`));
  log("alpha", events);
  await bootstrap(options);
  const old = catalog.open(options.audience)!;
  const prior = old.records({ limit: 1 })[0];
  old.close();
  const prompts: string[] = [];
  options.worker = {
    ...fake,
    async complete(...args) {
      prompts.push(args[0]);
      return fake.complete(...args);
    },
  };
  log("beta", [msg("new", null, "new project information")]);
  await bootstrap(options);
  assert.equal(catalog.progress?.reused, 1);
  assert.equal(catalog.progress?.calls, 2);
  assert.equal(prompts.length, 2);
  const current = catalog.open(options.audience)!;
  const rebuilt = current.records({ limit: 1 })[0];
  assert.notEqual(rebuilt.id, prior.id);
  assert.notEqual(rebuilt.rev, prior.rev);
  assert.deepEqual(rebuilt.evidence, prior.evidence);
  assert.ok(prompts[0].includes(rebuilt.rev));
  assert.ok(!prompts[0].includes(prior.rev));
  current.close();
});

test("reduced import batches stay atomic; invalid attempts never poison the cache or promote", async (t) => {
  const { options, cwd, catalog } = await fixture(t);
  const file = join(cwd, "report");
  writeFileSync(file, "x".repeat(5300));
  const sizes: number[] = [];
  options.paths = ["report"];
  let broken = false;
  options.worker = {
    ...fake,
    async complete(...args) {
      const [p] = args;
      const { documents } = JSON.parse(p.slice(p.indexOf(documentInstruction) + documentInstruction.length));
      const n = Math.ceil(
        Buffer.byteLength(documents[0][1].map((s: [number, string]) => s[1]).join("")) / 1536,
      );
      sizes.push(n);
      if (broken || n > 2) return "secret bad answer";
      return fake.complete(...args);
    },
  };
  const good = await bootstrap(options);
  assert.deepEqual(sizes, [4, 4, 2, 2]);
  assert.equal(catalog.progress?.calls, 4);
  const view = catalog.open(options.audience)!;
  assert.equal(view.stats().coverage, 4);
  assert.equal(view.stats().lag, 0);
  view.close();
  broken = true;
  writeFileSync(file, "y".repeat(5300));
  await assert.rejects(bootstrap(options), /rejected \(json\)/);
  assert.equal(catalog.progress?.failure, "json");
  assert.equal(catalog.active, good.key);
  assert.doesNotMatch(JSON.stringify(catalog.progress), /secret/);
  broken = false;
  assert.ok((await bootstrap(options)).changed);
  assert.equal(catalog.progress?.failure, undefined);
});

test("only successful attempts enter the private cache; repair prompts, policy and provider are distinct", async (t) => {
  const { log, options, catalog, dir } = await fixture(t);
  log("alpha", [msg("a", null, "ordinaryPromptOnly")]);
  let attempts = 0;
  options.worker = {
    ...fake,
    async complete(...args) {
      attempts++;
      if (args[0].includes("ordinaryPromptOnly") && !args[0].startsWith("Invalid JSON"))
        return "badAttemptOnly";
      return fake.complete(...args);
    },
  };
  await bootstrap(options);
  assert.equal(attempts, 2);
  const file = join(dir, "catalog.sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const size = () => db.prepare("SELECT count(*) n FROM extraction").get()!.n;
  assert.equal(size(), 1);
  const contents = readFileSync(file, "utf8");
  assert.doesNotMatch(contents, /ordinaryPromptOnly|badAttemptOnly/);
  log("beta", [msg("b", null, "project update")]);
  await bootstrap(options);
  assert.equal(attempts, 4); // first attempt still invalid; only the repair hits
  assert.equal(catalog.progress?.reused, 1);
  options.worker = { ...fake, name: "other/model" };
  await bootstrap(options);
  assert.equal(catalog.progress?.reused, 0);
  assert.equal(catalog.progress?.calls, 2);
  options.config = config({ worker: { reasoning: "medium" } });
  await bootstrap(options);
  assert.equal(catalog.progress?.reused, 0);
  assert.equal(catalog.progress?.calls, 2);
  options.config = config({ exclude: ["ordinaryPromptOnly"] });
  options.worker = {
    ...options.worker,
    async complete(...args) {
      assert.doesNotMatch(args[0], /ordinaryPromptOnly/);
      return fake.complete(...args);
    },
  };
  await bootstrap(options);
  assert.equal(catalog.progress?.reused, 0);
  assert.equal(size(), 2);
  options.worker = { ...options.worker, maxOutput: 3000 };
  await bootstrap(options);
  assert.equal(catalog.progress?.reused, 0);
});

test("an aborted worker that returns normally cannot populate the cache or promote", async (t) => {
  const { log, options, catalog, dir } = await fixture(t);
  log("alpha", [msg("a", null, "lesson [x]: neverPersistThisAnswer")]);
  const controller = new AbortController();
  await assert.rejects(
    bootstrap({
      ...options,
      signal: controller.signal,
      worker: {
        ...fake,
        async complete(...args) {
          const raw = await fake.complete(...args);
          controller.abort();
          return raw;
        },
      },
    }),
  );
  assert.equal(catalog.active, null);
  assert.equal(catalog.progress?.calls, 1);
  assert.doesNotMatch(readFileSync(join(dir, "catalog.sqlite"), "utf8"), /neverPersistThisAnswer/);
  await bootstrap(options);
  assert.equal(catalog.progress?.calls, 1);
});

test("writer exclusion covers consent and staging without blocking readers or corrupting progress", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  options.paths = ["README.md"];
  const file = join(cwd, "README.md");
  writeFileSync(file, "before");
  const first = await bootstrap(options);
  writeFileSync(file, "after");
  const check = async () => {
    const progress = catalog.progress;
    await assert.rejects(bootstrap(options), /concurrent import/);
    assert.deepEqual(catalog.progress, progress);
    assert.equal(catalog.active, first.key);
    const reader = catalog.open(options.audience)!;
    assert.equal(reader.search({ query: "before", limit: 1 }).length, 1);
    reader.close();
  };
  await bootstrap({
    ...options,
    confirm: async () => {
      await check();
      return true;
    },
    worker: {
      ...fake,
      async complete(...args) {
        await check();
        return fake.complete(...args);
      },
    },
  });
  assert.notEqual(catalog.active, first.key);
});

test("collection retains active, previous and pinned snapshots; reversion never mutates readers", async (t) => {
  const { cwd, options, catalog, dir, identity } = await fixture(t);
  options.paths = ["README.md"];
  const doc = join(cwd, "README.md");
  const next = async (body: string) => {
    writeFileSync(doc, body);
    return (await bootstrap(options)).key!;
  };
  const file = (k: string) => join(dir, `${k}.sqlite`);
  const a = await next("firstSnapshot");
  const other = new Generations(options.parent, identity);
  const reader = other.open(options.audience)!;
  other.close();
  const b = await next("secondSnapshot");
  assert.equal(await next("firstSnapshot"), a);
  assert.equal(catalog.progress?.calls, 0);
  assert.equal(await next("secondSnapshot"), b);
  const sentinel = file(hash("unmanaged"));
  writeFileSync(sentinel, "not a managed database");
  writeFileSync(doc, "interruptedSnapshot");
  await assert.rejects(
    bootstrap({
      ...options,
      worker: {
        ...fake,
        async complete() {
          throw Error("offline");
        },
      },
    }),
  );
  const abandoned = file(catalog.progress!.generation!);
  assert.ok(existsSync(abandoned));
  const c = await next("thirdSnapshot");
  assert.ok(!existsSync(abandoned));
  assert.ok(existsSync(file(a)) && existsSync(file(b)) && existsSync(file(c)));
  assert.equal(reader.search({ query: "firstSnapshot", limit: 1 }).length, 1);
  reader.close();
  assert.equal((await bootstrap(options)).changed, false);
  for (const suffix of [".sqlite", ".sqlite-wal", ".sqlite-shm", ".pin"])
    assert.ok(!existsSync(join(dir, a + suffix)));
  assert.ok(existsSync(file(b)) && existsSync(file(c)));
  await next("fourthSnapshot");
  assert.ok(!existsSync(file(b)) && existsSync(file(c)));
  assert.equal(readFileSync(sentinel, "utf8"), "not a managed database");
});

test("project receipts remap self and duplicate ancestor references; link-only changes rebuild metadata", async (t) => {
  const { options, log, catalog } = await fixture(t);
  const text = "lesson [cache]: keep this measurement";
  const tool = msg("tool", null, text, "toolResult");
  Object.assign(tool.message, {
    toolName: "measure",
    details: { pmkArtifacts: [{ artifact: "metric.log", relation: "produced" }] },
  });
  const parent = log("ancestor", [tool]);
  const change = (artifact: string) => {
    const registration = msg("registration", "tool", "registrationOnly", "toolResult");
    Object.assign(registration.message, {
      toolName: "pmk_link",
      details: {
        pmkLinks: [
          {
            artifact,
            relation: "references",
            via: "agent",
            evidence: { id: "tool", part: 0, digest: hash(text) },
          },
        ],
      },
    });
    log("descendant", [tool, registration], parent);
  };
  change("old.md");
  await bootstrap(options);
  change("new.md");
  assert.ok((await bootstrap(options)).changed);
  assert.equal(catalog.progress?.calls, 0);
  assert.equal(catalog.progress?.reused, 1);
  const reader = catalog.open(options.audience)!;
  const hits = reader.artifacts({ limit: 10 });
  assert.deepEqual(hits.map((h) => h.link.artifact).sort(), ["metric.log", "new.md"]);
  assert.ok(hits.every((h) => reader.origin(h.link.evidence.id)?.entry === "tool"));
  assert.equal(reader.search({ query: "registrationOnly", limit: 1 }).length, 0);
  reader.close();
  const related = catalog.open({ session: "descendant" })!;
  assert.equal(related.artifacts({ limit: 10 }).length, 0);
  related.close();
});

test("manifest imports only listed files across trees, deduplicates and leaves omitted memory intact", async (t) => {
  const { cwd, options, plans, catalog, log } = await fixture(t);
  mkdirSync(join(cwd, ".research", "run 1"), { recursive: true });
  const manifest = ".research/curated list.txt";
  const paths = Array.from({ length: 34 }, (_, i) => `.research/run 1/finding-${i}.custom`);
  for (const [i, path] of paths.entries()) writeFileSync(join(cwd, path), `result: quartzFinding${i}`);
  writeFileSync(join(cwd, ".research/run 1/other.py"), "unlistedMarker");
  writeFileSync(join(cwd, "notes"), "result: simpleAmber");
  const history = log("past", [msg("a", null, "lesson: archivedLime")]);
  await bootstrap(options);
  await bootstrap({ ...options, paths: [paths[0]] });
  writeFileSync(history, "invalid");
  const raw = `\uFEFFnotes\r\n\r\n${paths.join("\r\n")}\r\n./notes\r\n`;
  writeFileSync(join(cwd, manifest), raw);
  const prompts: string[] = [];
  const run = () =>
    bootstrap({
      ...options,
      manifest,
      worker: {
        ...fake,
        async complete(...args) {
          prompts.push(args[0]);
          return fake.complete(...args);
        },
      },
    });
  assert.ok((await run()).changed);
  const plan = plans.at(-1)!;
  assert.equal(plan.manifest?.path, manifest);
  assert.equal(plan.manifest?.digest, hash(raw));
  assert.deepEqual(
    [plan.sessions, plan.documents, plan.added, plan.unchanged, plan.duplicates],
    [0, 35, 34, 1, 1],
  );
  assert.equal(prompts.length, 1);
  assert.equal(JSON.parse(prompts[0].split("Input:\n")[1]).documents.length, 34);
  assert.equal(plan.estimatedCalls, 1);
  assert.doesNotMatch(prompts.join(""), /unlistedMarker|archivedLime|curated list|quartzFinding0\b/);
  assert.equal(readFileSync(join(cwd, manifest), "utf8"), raw);
  assert.equal((await run()).changed, false);
  assert.equal(prompts.length, 1);
  rmSync(join(cwd, paths[0]));
  writeFileSync(join(cwd, manifest), "notes\n");
  writeFileSync(join(cwd, "notes"), "result: revisedAmber");
  assert.ok((await run()).changed);
  assert.equal(prompts.length, 2);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.equal(db.stats().entries, 36);
  for (const query of ["archivedLime", "quartzFinding0", "revisedAmber"])
    assert.equal(db.search({ query, limit: 1 }).length, 1);
  for (const query of ["unlistedMarker", "simpleAmber"])
    assert.equal(db.search({ query, limit: 1 }).length, 0);
});

test("manifest directories and globs match only paths and preserve explicit file checks", async (t) => {
  const { cwd, options, plans, catalog } = await fixture(t);
  const manifest = ".research/notes/list.txt";
  const put = (path: string, body: string) => {
    const file = join(cwd, ".research", path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, body);
  };
  put("notes/open", "result: nestedGold");
  put("notes/deeper/plain.txt", "result: deeperJade");
  put("notes/deeper/binary", "ignored\0binary");
  put("notes/.hidden/file", "hiddenMarker");
  put("notes/secret.txt", "credentialMarker");
  put("notes/package/pyproject.toml", "nestedMarker");
  put("notes/package/summary.txt", "nestedMarker");
  put("experiments/0042/conclusion.md", "lesson: choiceTopaz");
  put("experiments/0042/deep/conclusion.md", "wrongLevel");
  put("experiments/0042/script.ts", "sourceMarker");
  put("experiments/0043/score-1.csv", "result: limeScore");
  put("experiments/0043/sub/score-3.csv", "result: violetScore");
  put("experiments/0043/sub/score-4.csv", "wrongNumber");
  put("lab notes/0043/failure.txt", "lesson: redGarnet");
  put("lab notes/0043/wrong.txt", "failure.txt");
  put("lab notes/0043/result.md", "lesson: blackOnyx");
  put("lab notes/0043/.hidden/result.md", "hiddenMarker");
  put("lab notes/0043/sub/result.md", "wrongLevel");
  const raw = [
    ".research/notes/",
    ".research/notes/deeper",
    ".research/experiments/*/conclusion.md",
    ".research/experiments/**/score-[13].csv",
    ".research/experiments/004?/conclusion.md",
    ".research/lab notes/[0-9]*/failure.txt",
    ".research/lab notes/*/result.md",
    ".research/notes/open",
  ].join("\n");
  put("notes/list.txt", raw);
  const prompts: string[] = [];
  const run = () =>
    bootstrap({
      ...options,
      manifest,
      worker: {
        ...fake,
        async complete(...args) {
          prompts.push(args[0]);
          return fake.complete(...args);
        },
      },
    });
  await run();
  const plan = plans.at(-1)!;
  assert.equal(plan.documents, 7);
  assert.ok(plan.duplicates >= 2);
  assert.equal(prompts.length, 1);
  for (const term of [
    "nestedGold",
    "deeperJade",
    "choiceTopaz",
    "limeScore",
    "violetScore",
    "redGarnet",
    "blackOnyx",
  ])
    assert.ok(
      prompts.some((prompt) => prompt.includes(term)),
      term,
    );
  assert.doesNotMatch(
    prompts.join(""),
    /nestedMarker|sourceMarker|wrongLevel|wrongNumber|wrong.txt|credentialMarker|hiddenMarker|list.txt/,
  );
  assert.equal((await run()).changed, false);
  put("experiments/0050/conclusion.md", "result: newSapphire");
  await run();
  assert.equal(prompts.length, 2);
  assert.match(prompts.at(-1)!, /newSapphire/);
  const prior = catalog.active;
  put("notes/list.txt", ".research/notes\n.research/notes/deeper/binary");
  await assert.rejects(run(), /manifest line 2/);
  assert.equal(catalog.active, prior);
});

test("manifest expansion is rechecked after approval and before activation", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const manifest = "import-list";
  writeFileSync(join(cwd, manifest), "*.md\n");
  writeFileSync(join(cwd, "one.md"), "result: firstRuby");
  const added = join(cwd, "two.md");
  let calls = 0;
  const worker = {
    ...fake,
    async complete(...args: Parameters<typeof fake.complete>) {
      calls++;
      assert.doesNotMatch(args[0], /secondRuby/);
      return fake.complete(...args);
    },
  };
  const change = () => writeFileSync(added, "result: secondRuby");
  await assert.rejects(
    bootstrap({
      ...options,
      manifest,
      worker,
      confirm: async () => {
        change();
        return true;
      },
    }),
  );
  assert.equal(calls, 0);
  rmSync(added);
  await assert.rejects(
    bootstrap({
      ...options,
      manifest,
      worker,
      report: (p) => {
        if (p.phase === "validating") change();
      },
    }),
  );
  assert.equal(calls, 1);
  assert.equal(catalog.active, null);
  writeFileSync(join(cwd, manifest), "*.nomatch\n");
  assert.equal((await bootstrap({ ...options, manifest, worker })).changed, false);
  assert.equal(calls, 1);
});

test("invalid manifests fail closed without consulting history or invoking a worker", async (t) => {
  const { cwd, options, catalog, log } = await fixture(t);
  log("past", [msg("m", null, "result: historyOnly")]);
  await bootstrap(options);
  const prior = catalog.active;
  mkdirSync(join(cwd, "data"));
  writeFileSync(join(cwd, "data/entry"), "plain text");
  writeFileSync(join(cwd, "invalid"), "binary\0marker");
  writeFileSync(join(cwd, "data/raw"), '{"type":"session"}\n');
  symlinkSync("entry", join(cwd, "data/alias"));
  const manifest = "list.txt";
  const file = join(cwd, manifest);
  let calls = 0;
  const run = (extra: Partial<ImportOptions> = {}) =>
    bootstrap({
      ...options,
      manifest,
      ...extra,
      confirm: async () => {
        calls++;
        return true;
      },
      worker: {
        ...fake,
        async complete(...args) {
          calls++;
          return fake.complete(...args);
        },
      },
    });
  for (const body of [
    "",
    "\n",
    "list.txt",
    "./list.txt",
    "data/entry/",
    "data/../*",
    "data/*/../entry",
    "data/**/../entry",
    "data/**/**",
    "/tmp/*.txt",
    "data/*.{md,txt}",
    "data/[bad",
    "grep:data:.*",
    "data/entry\n../outside",
    "data/entry\nmissing",
    "/tmp/other",
    "--manifest data/entry",
    "data/alias",
    "invalid",
    "data/raw",
    "data/secret.txt",
    "data/entry\n".repeat(25001),
    Buffer.alloc(1024 * 1024 + 1, 65),
  ]) {
    writeFileSync(file, body);
    await assert.rejects(run());
  }
  writeFileSync(file, "data/entry");
  await assert.rejects(run({ agentDir: join(cwd, "data") }));
  await assert.rejects(run({ config: config({ exclude: ["entry"] }) }));
  await assert.rejects(run({ paths: ["data/entry"] }));
  symlinkSync("list.txt", join(cwd, "alias"));
  await assert.rejects(run({ manifest: "alias" }));
  assert.equal(calls, 0);
  assert.equal(catalog.active, prior);
});

test("manifest and listed bytes bind consent and promotion, even on resume", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const manifest = "list",
    list = join(cwd, manifest),
    source = join(cwd, "first");
  writeFileSync(list, "first\n");
  writeFileSync(source, "result: firstMarker");
  writeFileSync(join(cwd, "second"), "result: secondMarker");
  let calls = 0;
  const worker = {
    ...fake,
    async complete(...args: Parameters<typeof fake.complete>) {
      calls++;
      assert.doesNotMatch(args[0], /secondMarker/);
      return fake.complete(...args);
    },
  };
  const run = (extra: Partial<ImportOptions>) => bootstrap({ ...options, worker, manifest, ...extra });
  await assert.rejects(
    run({
      confirm: async () => {
        writeFileSync(list, "second\n");
        return true;
      },
    }),
  );
  writeFileSync(list, "first\n");
  await assert.rejects(
    run({
      confirm: async () => {
        writeFileSync(source, "result: changedFirst");
        return true;
      },
    }),
  );
  assert.equal(calls, 0);
  await assert.rejects(
    run({
      report: (p) => {
        if (p.phase === "validating") writeFileSync(list, "first\n\n");
      },
    }),
  );
  assert.equal(catalog.active, null);
  assert.equal(calls, 1);
  writeFileSync(list, "first\n");
  const controller = new AbortController();
  await assert.rejects(
    run({
      signal: controller.signal,
      confirm: async (p) => {
        assert.ok(p.resume);
        controller.abort();
        return true;
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(catalog.active, null);
  assert.ok((await run({})).changed);
  assert.equal(calls, 1);
});

test("plain text is selected by content, including in mixed directories and on refresh", async (t) => {
  const { cwd, options, plans, catalog } = await fixture(t);
  const dir = join(cwd, "papers");
  mkdirSync(dir);
  writeFileSync(join(dir, "draft.custom"), "result: measuredQuartz");
  writeFileSync(join(dir, "run.py"), "print('exampleSapphire')");
  writeFileSync(join(dir, "ledger"), "\uFEFFextensionlessAmber");
  writeFileSync(join(dir, "readme.md"), "binaryMarker\0");
  writeFileSync(join(dir, "broken"), Buffer.from([0xff]));
  writeFileSync(join(dir, "copy"), '{"type":"session","id":"privateCopy"}\n');
  const prompts: string[] = [];
  const run = (...paths: string[]) =>
    bootstrap({
      ...options,
      paths,
      worker: {
        ...fake,
        async complete(...args) {
          prompts.push(args[0]);
          return fake.complete(...args);
        },
      },
    });
  await run("papers/draft.custom");
  await run("papers");
  const plan = plans.at(-1)!;
  assert.deepEqual([plan.documents, plan.unchanged, plan.added, plan.skipped], [3, 1, 2, 3]);
  assert.equal(prompts.length, 2);
  for (const marker of ["measuredQuartz", "exampleSapphire", "extensionlessAmber"])
    assert.ok(prompts.some((p) => p.includes(marker)));
  assert.doesNotMatch(prompts.join(""), /binaryMarker|privateCopy/);
  const prior = catalog.active;
  await assert.rejects(run("papers/readme.md"));
  assert.equal(catalog.active, prior);
  assert.equal((await run("papers")).changed, false);
  writeFileSync(join(dir, "broken"), "recoveredJade");
  writeFileSync(join(dir, "run.py"), "notText\0");
  await run("papers");
  assert.equal(plans.at(-1)?.removed, 1);
  assert.equal(prompts.length, 3);
  assert.match(prompts.at(-1)!, /recoveredJade/);
  const db = catalog.open(options.audience)!;
  assert.equal(db.search({ query: "exampleSapphire", limit: 1 }).length, 0);
  assert.equal(db.search({ query: "recoveredJade", limit: 1 }).length, 1);
  db.close();
});
test("paths accumulate, refresh by scope and never read or infer unselected sources", async (t) => {
  const { options, cwd, log, plans, catalog } = await fixture(t);
  const research = join(cwd, ".research"),
    docs = join(cwd, "lab notes");
  mkdirSync(research);
  mkdirSync(docs);
  const evidence = join(research, "run.json"),
    data = join(research, "measurements.jsonl"),
    unrelated = join(docs, "summary.md");
  writeFileSync(evidence, JSON.stringify({ experiment: "quartzFirst" }));
  writeFileSync(data, '{"trial":"quartzSecond"}\n');
  writeFileSync(unrelated, "decision [lime]: unrelatedLime");
  const tool = msg("a", null, "result [teal]: archivedTeal", "toolResult");
  Object.assign(tool.message, {
    toolName: "measure",
    details: { pmkArtifacts: [{ artifact: "urn:sample", relation: "reports" }] },
  });
  const history = log("past", [tool]);
  const prompts: string[] = [];
  options.worker = {
    ...fake,
    async complete(...args) {
      prompts.push(args[0]);
      return fake.complete(...args);
    },
  };
  const run = async (...paths: string[]) => {
    prompts.length = 0;
    return bootstrap({ ...options, paths });
  };
  const examine = () => {
    const db = catalog.open(options.audience)!;
    t.after(() => db.close());
    return db;
  };
  await run(".research", ".research/run.json");
  assert.equal(plans.at(-1)?.added, 2);
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts.join(""), /archivedTeal|unrelatedLime/);
  assert.equal((await run(".research/run.json")).changed, false);
  await run("lab notes");
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /archivedTeal|quartz/);
  const lime = examine().records({ query: "unrelatedLime", limit: 1 })[0];
  writeFileSync(unrelated, Buffer.from([0xff])); // must not open this file again
  await run();
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /unrelatedLime|quartz/);
  const teal = examine().records({ query: "archivedTeal", limit: 1 })[0];
  writeFileSync(history, "invalid"); // a document-only import must preserve the prior history
  writeFileSync(evidence, JSON.stringify({ experiment: "quartzReplacement" }));
  await run(".research");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /quartzReplacement/);
  assert.doesNotMatch(prompts[0], /quartzSecond|archivedTeal|unrelatedLime/);
  assert.equal(plans.at(-1)?.unchanged, 1);
  assert.equal(plans.at(-1)?.modified, 1);
  const current = examine();
  const hits = (q: string) => current.search({ query: q, limit: 8 }).length;
  assert.equal(hits("quartzFirst"), 0);
  assert.equal(hits("quartzReplacement"), 1);
  assert.equal(hits("quartzSecond"), 1);
  assert.equal(current.records({ ids: [lime.id], limit: 1 })[0].rev, lime.rev);
  assert.equal(current.artifacts({ limit: 1 })[0].record?.rev, teal.rev);
  const sibling = catalog.open({ session: "past" })!;
  assert.equal(sibling.artifacts({ limit: 1 }).length, 0);
  sibling.close();
  rmSync(evidence);
  rmSync(data);
  const prior = catalog.active;
  await bootstrap({
    ...options,
    paths: [".research"],
    confirm: async (p) => {
      assert.equal(p.removed, 2);
      return false;
    },
  });
  assert.equal(catalog.active, prior);
  await run(".research");
  assert.equal(prompts.length, 0);
  assert.equal(plans.at(-1)?.removed, 2);
  const final = examine();
  assert.equal(final.search({ query: "quartzReplacement", limit: 1 }).length, 0);
  assert.equal(final.stats().entries, 2);
  assert.equal(final.stats().lag, 0);
  assert.ok(final.records({ ids: [teal.id], limit: 1 }).length);
  assert.ok(final.records({ ids: [lime.id], limit: 1 }).length);
});
test("multiple paths are atomic, survive interruption and never expose an unrelated hidden subtree", async (t) => {
  const { cwd, options, catalog, plans } = await fixture(t);
  mkdirSync(join(cwd, "docs", ".more"), { recursive: true });
  writeFileSync(join(cwd, "docs", ".more", "log.txt"), "result: keepHiddenCopy");
  writeFileSync(join(cwd, "docs", "one.md"), "result: newScopeOne");
  writeFileSync(join(cwd, "two.csv"), "result: newScopeTwo");
  const base = await bootstrap({ ...options, paths: ["docs/.more"] });
  const paths = ["two.csv", "docs", "docs/one.md"];
  let n = 0;
  await assert.rejects(
    bootstrap({
      ...options,
      paths,
      worker: {
        ...fake,
        async complete(...args) {
          assert.doesNotMatch(args[0], /keepHiddenCopy/);
          if (++n === 1) return JSON.stringify({ results: [[0, []]] }); // incomplete envelope
          throw Error("interrupted");
        },
      },
    }),
  );
  assert.equal(catalog.active, base.key);
  assert.equal(plans.at(-1)?.documents, 2);
  assert.equal(plans.at(-1)?.removed, 0);
  await bootstrap({ ...options, paths });
  assert.ok(plans.at(-1)?.resume);
  assert.equal(catalog.progress?.calls, 1);
  const db = catalog.open(options.audience)!;
  assert.equal(db.stats().entries, 3);
  for (const word of ["newScopeOne", "newScopeTwo", "keepHiddenCopy"])
    assert.equal(db.search({ query: word, limit: 2 }).length, 1);
  db.close();
});
test("document rows reject missing, duplicate, foreign and invented selections before any coverage or caching", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const paths = ["left", "right"];
  for (const [i, path] of paths.entries())
    writeFileSync(join(cwd, path), `result: measurement = ${i + 10} mm`);
  const first = [0, [[1, "result"]]],
    second = [1, [[3, "result"]]];
  for (const [i, results] of [
    [first],
    [first, first],
    [second, first],
    [first, [1, [[1, "result"]]]],
    [
      first,
      [
        1,
        [
          [3, "result"],
          [3, "result"],
        ],
      ],
    ],
    [first, [1, [[3, "result", "pilot", "invented"]]]],
  ].entries()) {
    let calls = 0;
    await assert.rejects(
      bootstrap({
        ...options,
        paths,
        worker: {
          ...fake,
          name: `invalid${i}`,
          async complete() {
            calls++;
            // Also reject the smaller prefix: a missing slot in a pair would
            // be a valid response to a one-document recovery request.
            return JSON.stringify({ results: calls > 2 ? [] : results });
          },
        },
      }),
      /rejected/,
    );
    assert.equal(calls, 3);
    assert.equal(catalog.active, null);
    assert.equal(catalog.progress?.processed, 0);
    assert.equal(catalog.progress?.reused, 0);
  }
  let calls = 0;
  await bootstrap({
    ...options,
    paths,
    worker: {
      ...fake,
      async complete(prompt) {
        if (!calls++) return JSON.stringify({ results: [first, [1, [[1, "result"]]]] });
        assert.match(prompt, /^Rejected: Use distinct passage numbers/);
        return JSON.stringify({ results: [first, second] });
      },
    },
  });
  assert.equal(catalog.progress?.repairs, 1);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.equal(db.stats().jobs, 2);
  assert.equal(db.stats().records, 2);
  for (const r of db.records({ limit: 5 })) {
    const p = r.evidence[0];
    const path = db.origin(p.id)!.path!;
    assert.equal(r.statement, `result: measurement = ${paths.indexOf(path) + 10} mm`);
    assert.ok(db.evidence(p.id, p.part, p.digest)!.text.includes(r.statement));
  }
});

test("document failures identify the rejected constraint without leaking the offending response", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  writeFileSync(join(cwd, "report"), "result: metric 42");
  const pick = [1, "result"];
  const row = (...picks: unknown[]) => ({ results: [[0, picks]] });
  for (const [reason, data] of Object.entries({
    slots: { results: [] },
    slotOrder: { results: [[2, []]] },
    documentShape: { unexpected: "private_value" },
    selectionShape: row([...pick, "private_value"]),
    selectionLimit: row(...Array(33).fill(pick)),
    selectionKind: row([1, "private_value"]),
    passage: row([20, "result"]),
    duplicatePassage: row(pick, pick),
  })) {
    const requests: string[] = [];
    await assert.rejects(
      bootstrap({
        ...options,
        paths: ["report"],
        worker: {
          ...fake,
          name: reason,
          async complete(prompt) {
            requests.push(prompt);
            return JSON.stringify(data);
          },
        },
      }),
      new RegExp(`rejected \\(${reason}\\)`),
    );
    assert.equal(requests.length, 2);
    assert.match(requests[1], /^Rejected: /);
    assert.equal(catalog.progress?.failure, reason);
    assert.equal(catalog.progress?.processed, 0);
    assert.doesNotMatch(JSON.stringify([requests, catalog.progress]), /private_value/);
    assert.equal(catalog.active, null);
  }
});

test("dense windows allow every printed number and a failed prefix resumes without repeating 12 receipts", async (t) => {
  const { cwd, options, catalog, plans, progress } = await fixture(t);
  const paths = Array.from({ length: 25 }, (_, i) => `note-${String(i).padStart(2, "0")}`);
  // The first request has twelve 32-passage windows. The next source has
  // 38 passages across four pieces, followed by three two-piece sources.
  for (const [i, path] of paths.entries()) {
    const lines = i < 12 ? 31 : i === 12 ? 37 : i < 16 ? 26 : 29;
    const width = i < 12 ? 214 : i === 12 ? 125 : i < 16 ? 95 : 140;
    writeFileSync(
      join(cwd, path),
      Array.from({ length: lines }, (_, j) => `result: doc=${i} marker=${j} `.padEnd(width - 1, "x")).join(
        "\n",
      ),
    );
  }
  let resumed = false;
  const requests: string[] = [];
  const worker = {
    ...fake,
    contextWindow: 500000,
    maxOutput: 128000,
    async complete(prompt: string) {
      const { documents } = JSON.parse(prompt.split("Input:\n")[1]) as {
        documents: [number, [number, string][]][];
      };
      requests.push(prompt);
      for (const [, spans] of documents) assert(spans.length <= 32);
      if (resumed) assert.doesNotMatch(prompt, /doc=(?:[0-9]|1[01]) /);
      if (!resumed && requests.length > 1) return JSON.stringify({ results: [] });
      return JSON.stringify({
        results: documents.map(([slot, spans]) => [slot, spans.map(([n]) => [n, "result"])]),
      });
    },
  };
  const run = () =>
    bootstrap({
      ...options,
      paths,
      worker,
      runBatch: async (kernel) => {
        try {
          return await kernel.run(options.signal, true, true);
        } catch {
          return kernel.run(options.signal, true, false);
        }
      },
    });
  await assert.rejects(run(), /rejected \(slots\)/);
  const failed = catalog.progress!;
  assert.equal(failed.calls, 5);
  assert.equal(failed.processed, 12);
  assert.equal(failed.repairs, 1);
  assert.equal(failed.reductions, 3);
  assert.equal(failed.retry?.pieces, Math.ceil(failed.batch!.pieces / 2));
  for (const prompt of requests.slice(2)) assert.match(prompt, /^Rejected: Return exactly one row/);
  assert.equal(catalog.active, null);
  progress.length = 0;
  resumed = true;
  const result = await run();
  assert.equal(result.key, failed.generation);
  assert.equal(plans.at(-1)?.resume, true);
  assert.match(requests[5], /^Rejected: Return exactly one row/);
  const first = progress.find((p) => p.batch && p.calls === 1 && p.processed === 12)!;
  assert.equal(first.batch?.pieces, failed.retry?.pieces);
  assert.equal(catalog.progress?.retry, undefined);
  assert.equal(catalog.progress?.processed, 25);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.equal(db.stats().lag, 0);
  const bodies = new Map<string, string>();
  const count = db.stats().records;
  for (let offset = 0; offset < count; offset += 256) {
    for (const r of db.records({ limit: 256, offset })) {
      const path = db.origin(r.evidence[0].id)!.path!;
      bodies.set(path, r.statement + (bodies.get(path) ?? ""));
    }
  }
  for (const path of paths) {
    const original = path + readFileSync(join(cwd, path), "utf8");
    assert.equal(bodies.get(path)?.replaceAll(/\s/g, ""), original.replaceAll(/\s/g, ""));
  }
});

test("a passage crossing a storage boundary cites both pieces and preserves numbers, Unicode and qualifiers", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const claim = "result: 17.350 mm — only after 12 h; earlier value withdrawn.";
  writeFileSync(join(cwd, "note"), `${"p".repeat(1510)}\n${claim}`);
  await bootstrap({ ...options, paths: ["note"] });
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  const [r] = db.records({ limit: 1 });
  assert.equal(r.statement, claim);
  assert.deepEqual(
    r.evidence.map((p) => p.part),
    [0, 1],
  );
  assert.equal(db.stats().coverage, 2);
});

test("document grouping adapts to model limits and payload density; interrupted groups resume from independent receipts", async (t) => {
  const { cwd, options, plans, progress, catalog } = await fixture(t);
  const paths = ["docs"];
  mkdirSync(join(cwd, "docs"));
  for (let i = 0; i < 137; i++)
    writeFileSync(
      join(cwd, "docs", `file${i.toString().padStart(3, "0")}`),
      `result: unit${i} has cutoff ${i + 50}\n${"line of details\n".repeat(16)}`,
    );
  const large = { ...fake, contextWindow: 500000, maxOutput: 128000 };
  let smallCalls = 0;
  const small = { ...fake, contextWindow: 16000, maxOutput: 1024 };
  await bootstrap({
    ...options,
    paths,
    worker: small,
    confirm: async (p) => {
      smallCalls = p.estimatedCalls;
      return false;
    },
  });
  const requests: string[] = [];
  const abort = new AbortController();
  const worker = {
    ...large,
    async complete(...args: Parameters<typeof fake.complete>) {
      requests.push(args[0]);
      assert.ok(Buffer.byteLength(args[0]) <= 160000 && args[1] <= 32000);
      return fake.complete(...args);
    },
  };
  await assert.rejects(
    bootstrap({
      ...options,
      paths,
      worker,
      price: { input: 2, output: 10 },
      signal: abort.signal,
      report: (p) => {
        progress.push(p);
        if (p.phase === "extracting" && p.processed) abort.abort();
      },
    }),
  );
  const plan = plans.at(-1)!;
  assert(plan.estimatedCalls > 1 && plan.estimatedCalls < smallCalls);
  assert.equal(plan.estimatedUSD, (plan.estimatedInput * 2 + plan.estimatedOutput * 10) / 1000000);
  const partial = catalog.progress?.processed ?? 0;
  assert(partial > 10 && partial < 137);
  assert.equal(catalog.active, null);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /unit0 has/);
  await bootstrap({ ...options, paths, worker });
  assert.equal(requests.length, plan.estimatedCalls);
  assert.doesNotMatch(requests.slice(1).join(""), /unit0 has/);
  assert.equal(catalog.progress?.processed, 137);
  assert.equal(catalog.progress?.calls, plan.estimatedCalls - 1);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.equal(db.stats().records, 137);
  assert.equal(db.stats().lag, 0);
  assert.equal(db.stats().jobs, 137);
});

test("counting long line splits before packing keeps a single dense piece fully selectable", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const text = "測".repeat(220) + "\nresult: 1.25 mm".repeat(30);
  writeFileSync(join(cwd, "mixed"), text);
  await bootstrap({
    ...options,
    paths: ["mixed"],
    worker: {
      ...fake,
      async complete(prompt) {
        const spans = JSON.parse(prompt.split("Input:\n")[1]).documents[0][1] as [number, string][];
        assert(spans.length <= 32 && spans.every(([, s]) => Buffer.byteLength(s) <= 420));
        assert.equal(spans.map(([, s]) => s).join(""), `mixed\n${text}`);
        return JSON.stringify({ results: [[0, spans.map(([n]) => [n, "result"])]] });
      },
    },
  });
  const batch = catalog.progress?.batch;
  assert(batch);
  assert.equal(batch.pieces, 1);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.equal(db.stats().records, batch.passages);
});

test("dense valid selections fit the byte ceiling even far above the sparse price estimate", async (t) => {
  const { cwd, options, catalog, plans } = await fixture(t);
  const paths = Array.from({ length: 30 }, (_, i) => `note${i}`);
  for (const file of paths)
    writeFileSync(
      join(cwd, file),
      Array.from({ length: 31 }, (_, i) => `measurement ${i} for ${file}`).join("\n"),
    );
  const responses: number[] = [];
  const worker = {
    ...fake,
    contextWindow: 500000,
    maxOutput: 128000,
    async complete(prompt: string, max: number) {
      const { documents, outputMaxBytes } = JSON.parse(prompt.split("Input:\n")[1]);
      const results = documents.map(([slot, spans]: [number, [number, string][]]) => [
        slot,
        spans.map(([n]) => [n, "hypothesis"]),
      ]);
      const raw = JSON.stringify({ results });
      assert.equal(outputMaxBytes, max);
      assert(Buffer.byteLength(raw) <= max && max <= 32000);
      responses.push(Buffer.byteLength(raw));
      return raw;
    },
  };
  await bootstrap({ ...options, paths, worker, price: { input: 2, output: 10 } });
  assert.equal(responses.length, plans[0].estimatedCalls);
  assert(responses.length > 1 && responses.length < paths.length);
  assert(plans[0].denseUSD! > plans[0].estimatedUSD!);
  assert.equal(catalog.progress?.repairs, 0);
  assert.equal(catalog.progress?.processed, paths.length);
  const db = catalog.open(options.audience)!;
  assert.equal(db.stats().records, paths.length * 32);
  db.close();
});

test("oversized document responses retry a smaller prefix instead of repairing at the same size", async (t) => {
  const { cwd, options, catalog, progress } = await fixture(t);
  const paths = Array.from({ length: 8 }, (_, i) => `note${i}`);
  for (const file of paths) writeFileSync(join(cwd, file), `result: ${file}`);
  const sizes: number[] = [];
  await bootstrap({
    ...options,
    paths,
    worker: {
      ...fake,
      async complete(...args) {
        const rows = JSON.parse(args[0].split("Input:\n")[1]).documents;
        sizes.push(rows.length);
        if (rows.length > 4) return "x".repeat(args[1] + 1);
        return fake.complete(...args);
      },
    },
  });
  assert.deepEqual(sizes, [8, 4, 4]);
  assert.equal(catalog.progress?.repairs, 0);
  assert.equal(catalog.progress?.reductions, 1);
  assert.equal(catalog.progress?.processed, 8);
  assert(
    progress.some(
      (p) => p.batch?.failure === "output" && p.batch.responseBytes === 4001 && p.processed === 0,
    ),
  );
});

test("validated document selections are reused when a new neighbor changes the grouping", async (t) => {
  const { cwd, options, catalog } = await fixture(t);
  const paths = ["a", "b", "c"];
  for (const name of paths) writeFileSync(join(cwd, name), `result: value for ${name}`);
  const abort = new AbortController();
  await assert.rejects(
    bootstrap({
      ...options,
      paths,
      signal: abort.signal,
      report: (p) => {
        if (p.phase === "validating") abort.abort();
      },
    }),
  );
  writeFileSync(join(cwd, "b"), "result: replacement beta");
  await bootstrap({
    ...options,
    paths,
    worker: {
      ...fake,
      async complete(...args) {
        assert.match(args[0], /replacement beta/);
        assert.doesNotMatch(args[0], /value for/);
        return fake.complete(...args);
      },
    },
  });
  assert.equal(catalog.progress?.calls, 1);
  assert.equal(catalog.progress?.reused, 2);
  const db = catalog.open(options.audience)!;
  t.after(() => db.close());
  assert.deepEqual(
    db
      .records({ limit: 5 })
      .map((r) => r.statement)
      .sort(),
    ["result: replacement beta", "result: value for a", "result: value for c"],
  );
});

test("cache bounds, integrity checks and policy replacement apply per project", async (t) => {
  const { catalog, dir } = await fixture(t);
  catalog.lock();
  const cache = catalog.results(hash("one"));
  const proposal = '{"version":1,"ops":[{"op":"ARCHIVE_ONLY","cite":[0]}]}';
  for (let n = 0; n <= 1024; n++) cache.put(hash(String(n)), proposal);
  assert.equal(cache.get(hash("0")), undefined);
  assert.equal(cache.get(hash("1")), proposal);
  cache.put(hash("large"), "x".repeat(32001));
  assert.equal(cache.get(hash("large")), undefined);
  const db = new DatabaseSync(join(dir, "catalog.sqlite"));
  try {
    db.prepare("UPDATE extraction SET answer='broken' WHERE k=?").run(hash("1"));
  } finally {
    db.close();
  }
  assert.equal(cache.get(hash("1")), undefined);
  assert.equal(cache.get(hash("2")), proposal);
  catalog.results(hash("two"));
  assert.equal(cache.get(hash("2")), undefined);
});

test("quoted assignments survive staged document failure, resume and unchanged reuse", async (t) => {
  const { cwd, catalog, options } = await fixture(t);
  const name = "report.txt";
  const text = 'result: barley measurement; token="prefix UnseenPrivateValue"';
  writeFileSync(join(cwd, name), text);
  const prompts: string[] = [];
  let fail = true;
  options.paths = [name];
  options.worker = {
    ...fake,
    async complete(...args) {
      prompts.push(args[0]);
      if (fail) throw Error("outage");
      return fake.complete(...args);
    },
  };
  await assert.rejects(bootstrap(options));
  assert(!catalog.active);
  fail = false;
  assert((await bootstrap(options)).changed);
  const count = prompts.length;
  assert(count >= 2);
  assert(!(await bootstrap(options)).changed);
  assert.equal(prompts.length, count);
  const reader = catalog.open(options.audience)!;
  t.after(() => reader.close());
  const [piece] = reader.search({ query: "barley", limit: 1 });
  assert(piece.text.includes(text));
  assert(prompts.every((p) => p.includes("UnseenPrivateValue")));
  assert.doesNotMatch(JSON.stringify(catalog.progress ?? {}), /UnseenPrivateValue/);
  assert.equal(readFileSync(join(cwd, name), "utf8"), text);
});
