import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fake } from "../bench/fake.js";
import { config } from "../src/config.js";
import { identify } from "../src/discovery.js";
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
  return { cwd, log, options, catalog, plans, progress };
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
  assert.equal(plans[0].documents, 1);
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
  assert.equal(plans.length, 1);
  assert.deepEqual(
    [a, b, doc].map((f) => hash(readFileSync(f, "utf8"))),
    before,
  );
});
test("import reconciles a visible correction within its own history, retaining both source receipts", async (t) => {
  const { log, options, catalog } = await fixture(t);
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
  assert.deepEqual(
    [later, earlier].map((r) => library.origin(r.evidence[0].id)?.entry),
    ["e128", "e0"],
  );
});
test("decline, worker interruption, resume, and cancellation at promotion never replace known-good memory", async (t) => {
  const { cwd, options, catalog, plans } = await fixture(t);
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
  const { options, log, progress, catalog } = await fixture(t);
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
  assert.ok(library.records({ query: "scale", limit: 1 }).length);
  library.close();
});
