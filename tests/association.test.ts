import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fake } from "../bench/fake.js";
import { excerpt, ref } from "../src/association.js";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { instruction, validate } from "../src/worker.js";

function library(t: TestContext, ...texts: string[]) {
  const db = new SqliteStore(":memory:", hash(JSON.stringify(texts)));
  t.after(() => db.close());
  for (const [i, text] of texts.entries()) {
    const path = `report/${i}.md`,
      entry = hash(text),
      id = `d${hash(JSON.stringify([path, entry]))}`;
    db.append({
      id,
      parentId: db.leaf,
      text: `${path}\n${text}`,
      role: "project:artifact",
      origin: { session: `@doc:${hash(path)}`, entry, path, family: "@artifacts" },
    });
    const parts = db.pending(8);
    const job = db.begin(parts, "script");
    const ops = text.startsWith("result:")
      ? [{ op: "INSERT", kind: "result", cite: [0], statement: text.split("\n")[0], topics: ["report"] }]
      : [{ op: "ARCHIVE_ONLY", cite: [0] }];
    db.apply(
      job,
      parts,
      validate(JSON.stringify({ version: 1, ops }), { parts, candidates: [], prompt: "" }, job),
    );
  }
  db.validateImport(texts.length);
  return db;
}
function session(t: TestContext) {
  const db = new SqliteStore(":memory:", "session");
  t.after(() => db.close());
  return db;
}

test("automatic project cues keep an earlier plan across a large result but suppress generic overlap", (t) => {
  const db = session(t),
    k = new Kernel(db, config(), fake);
  k.attach(
    library(
      t,
      "LANTERN47 requires low humidity",
      ...Array.from({ length: 9 }, (_, i) => `temperature report ${i}`),
    ),
  );
  db.append({ id: "a", parentId: null, role: "user", text: "check temperature" });
  db.append({ id: "b", parentId: "a", role: "assistant", text: "Compare LANTERN47 next" });
  db.append({ id: "c", parentId: "b", role: "toolResult", text: "temperature ".repeat(900) });
  k.advance();
  const p = k.project(20000, undefined, false);
  assert.match(p.recall, /low humidity/);
  assert.doesNotMatch(p.recall, /temperature report/);
  assert.doesNotMatch(k.project(20000, "temperature", false).recall, /low humidity|temperature report/);
  assert.ok(k.inspect({ query: "temperature", scope: "project" }).items.length);
});

test("a visible imported label survives a shift to unrelated immediate tool output", (t) => {
  const db = session(t),
    k = new Kernel(db, config(), fake);
  k.attach(library(t, "Historical range 15–19", "Distinct baseline 1.08"));
  db.append({ id: "a", parentId: null, role: "toolResult", text: "Available: report/1.md" });
  for (const id of ["b", "c", "d"])
    db.append({ id, parentId: db.leaf, role: "toolResult", text: "unrelated observation" });
  k.advance();
  const p = k.project(20000, undefined, false);
  assert.match(p.recall, /Distinct baseline 1.08/);
  assert.doesNotMatch(p.recall, /Historical range/);
  db.append({ id: "e", parentId: db.leaf, role: "edit", target: "a", text: "" });
  k.advance();
  assert.doesNotMatch(k.project(20000, undefined, false).recall, /Distinct baseline/);
});

test("a new objective can recover a detail omitted at ingestion, including inside an interpreted piece", (t) => {
  const text = `result: the original objective is met\n${"abcdef ".repeat(130)}silentBeacon 4.75 g only on Sundays. ${"x".repeat(360)}`;
  const project = library(
    t,
    text,
    text.replace("result:", "unclassified:").replace("silentBeacon", "winterBridge"),
  );
  const db = session(t);
  const k = new Kernel(db, config(), fake);
  k.attach(project);
  for (const term of ["silentBeacon", "winterBridge"]) {
    const p = k.project(20000, term, false);
    assert.match(p.recall, new RegExp(`${term} 4.75 g only on Sundays`));
    assert(p.used <= 8000);
    assert.equal(p, k.project(20000, term, false));
  }
  db.append({ id: "local", parentId: null, role: "toolResult", text });
  k.attach();
  assert.match(k.project(20000, "silentBeacon").recall, /4.75 g only on Sundays/);
  const unicode = excerpt(`${"🍐".repeat(420)}точность 17%${"🐋".repeat(200)}`, ["точность"]);
  assert(unicode.isWellFormed());
  assert.match(unicode, /точность 17%/);
  assert.equal(k.metrics.calls, 0);
});

test("one temporary hop discovers later evidence without committing relationships or following exclusions, fan-out and further hops", (t) => {
  const a = "AMBER44 tests a longer interval.";
  const b = "DUNE29 outcome 7.35 mm. Reference to APRIL82.";
  const c = "APRIL82 distant material.";
  const k = new Kernel(session(t), config(), fake);
  const project = (...more: string[]) => {
    const db = library(t, a, b, c, ...more);
    k.attach(db);
    const before = db.stats();
    const p = k.project(20000, "AMBER44", false);
    assert.deepEqual(db.stats(), before);
    assert.doesNotMatch(p.recall, /distant material/);
    return p.recall;
  };
  assert.doesNotMatch(project(), /7.35/);
  const bridge = "AMBER44 uses protocol DUNE29.";
  assert.match(project(bridge), /Possible association only via dune29: .*7.35/);
  assert.doesNotMatch(project("AMBER44 is not comparable to DUNE29."), /7.35/);
  assert.doesNotMatch(project("AMBER44 uses DUNE29 or MOSS09."), /7.35/);
  assert.doesNotMatch(project(bridge, ...Array.from({ length: 8 }, (_, i) => `DUNE29 account ${i}`)), /7.35/);
  assert.equal(k.metrics.calls, 0);
  k.attach();
  k.db.append({ id: "source", parentId: null, role: "assistant", text: b });
  k.db.append({ id: "bridge", parentId: "source", role: "toolResult", text: bridge });
  assert.match(k.project(20000, "AMBER44", false).recall, /7.35/);
  k.db.select("source");
  assert.doesNotMatch(k.project(20000, "AMBER44", false).recall, /7.35/);
});

test("a named concept can connect ordinary prose without a shared code", (t) => {
  const k = new Kernel(session(t), config(), fake);
  const initial = "Volunteer availability is the concern.";
  const earlier = "Orchid was postponed when weekend shifts went unfilled.";
  k.attach(library(t, initial, earlier));
  assert.doesNotMatch(k.project(20000, "volunteer", false).recall, /postponed/);
  k.attach(library(t, initial, earlier, "The volunteer survey refers to the “Orchid” initiative."));
  assert.match(
    k.project(20000, "volunteer", false).recall,
    /Possible association only via orchid: .*postponed/,
  );
});

test("crowded sessions still follow a specific hyphenated cue, not every occurrence of its prefix", (t) => {
  const db = session(t);
  for (let i = 0; i < 80; i++) {
    const statement = `run-${100 + i} ${"common detail ".repeat(14)}`;
    db.append({ id: `entry${i}`, parentId: db.leaf, role: "assistant", text: statement });
    const parts = db.pending(1),
      job = db.begin(parts, "script");
    const ops = [{ op: "INSERT", kind: "result", topics: ["report"], statement, cite: [0] }];
    db.apply(
      job,
      parts,
      validate(JSON.stringify({ version: 1, ops }), { parts, prompt: "", candidates: [] }, job),
    );
  }
  db.append({ id: "outcome", parentId: db.leaf, role: "toolResult", text: "run-408 yielded 19 mm." });
  db.append({ id: "bridge", parentId: db.leaf, role: "assistant", text: "CINDER42 used run-408." });
  const k = new Kernel(db, config(), fake);
  for (const owned of [true, false]) {
    const p = k.project(20000, "CINDER42", owned);
    assert.match(p.recall, /Possible association only via run-408: .*19 mm/);
    assert(p.layers.recall <= 8000);
  }
});

test("session interpretations track multiple cited project pieces and distinguish corrections from withdrawn support", async (t) => {
  const a = "VELA62 can use protocol DUNE29 for the morning only.";
  const b = "DUNE29 morning yield increased by 8 percent.";
  const extra = "MAPLE91 unrelated observation.";
  const correction = "DUNE29 correction: yield fell by 2 percent; previous report used the wrong sign.";
  const old = library(t, a, b),
    expanded = library(t, a, b, extra),
    amended = library(t, a, b, extra, correction),
    replaced = library(t, a, correction, extra);
  const db = session(t);
  const statement = "Prefer the longer interval only for mornings.";
  let calls = 0;
  const k = new Kernel(db, config(), {
    ...fake,
    async complete(prompt) {
      calls++;
      const input = JSON.parse(prompt.slice(prompt.indexOf(instruction) + instruction.length));
      assert.equal(input.events.length, 1);
      const positions = (words: string[]) =>
        words.map((w) => input.project.findIndex((p: string) => p.includes(w)));
      const [candidate] = input.candidates;
      if (candidate) {
        assert.equal(candidate.projectSupport, "related evidence changed");
        return JSON.stringify({
          version: 1,
          ops: [
            {
              op: "UPDATE",
              id: candidate.id,
              prior: candidate.rev,
              cite: [0],
              projectCite: positions(["can use", "wrong sign"]),
              statement: "The recommendation is no longer supported.",
            },
          ],
        });
      }
      return JSON.stringify({
        version: 1,
        ops: [
          {
            op: "INSERT",
            kind: "decision",
            topics: ["VELA62"],
            statement,
            cite: [0],
            projectCite: positions(["can use", "increased"]),
          },
        ],
      });
    },
  });
  k.attach(old);
  db.append({ id: "inference", parentId: null, role: "assistant", text: "VELA62 morning decision" });
  await k.run();
  const r = db.records({ limit: 1 })[0];
  const inspect = () => k.inspect({ recordIds: [r.id] }).items[0];
  assert.deepEqual(inspect().evidence, ["inference#0"]);
  assert.equal(inspect().projectEvidence?.length, 2);
  assert.equal(k.inspect({ scope: "project", evidenceIds: inspect().projectEvidence }).items.length, 2);
  assert.equal(inspect().projectSupport, "present");
  k.attach(expanded);
  assert.match(k.project().summary, /Prefer the longer/);
  assert.equal(inspect().projectSupport, "present");
  k.attach(replaced);
  assert.equal(inspect().projectSupport, "unavailable");
  assert.match(k.project().summary, /support unavailable/);
  assert.doesNotMatch(k.project().summary, /Prefer the longer/);
  assert.equal(inspect().revision, r.rev);
  k.attach(amended);
  assert.match(k.project().summary, /RECHECK/);
  assert.match(k.project(20000, "VELA62").recall, /wrong sign/);
  assert.equal(inspect().projectSupport, "related evidence changed");
  assert.equal(calls, 1);
  db.append({
    id: "observed",
    parentId: db.leaf,
    role: "toolResult",
    text: "VELA62 DUNE29 correction now observed.",
  });
  await k.run();
  assert.equal(calls, 2);
  assert.match(k.project().summary, /no longer supported/);
  assert.equal(inspect().projectSupport, "present");
  assert.equal(db.history(r.id)[1].rev, r.rev);
  db.select("inference");
  assert.equal(inspect().revision, r.rev);
  assert.equal(inspect().projectSupport, "related evidence changed");
  k.attach(old);
  assert.equal(inspect().projectSupport, "present");
  assert.match(k.project().summary, /Prefer the longer/);
});

test("a scoped lookup hint cannot be used after an edit, on a sibling, or as a fresh event", async (t) => {
  const db = session(t),
    lib = library(t, "distinctive unrelated datum");
  const key = ref(lib.search({ query: "datum", limit: 1 })[0]);
  const offered: string[][] = [];
  const k = new Kernel(db, config(), {
    ...fake,
    async complete(prompt) {
      const data = JSON.parse(prompt.slice(prompt.indexOf(instruction) + instruction.length));
      offered.push(data.project);
      return JSON.stringify({ version: 1, ops: [{ op: "ARCHIVE_ONLY", cite: [0] }] });
    },
  });
  k.attach(lib, (id) => (id === "lookup" ? [key] : []));
  db.append({ id: "root", parentId: null, text: "", role: "meta" });
  db.append({ id: "lookup", parentId: db.leaf, text: "", role: "meta" });
  assert.equal(await k.run(), false);
  db.append({ id: "a", parentId: db.leaf, text: "inference", role: "assistant" });
  await k.run();
  db.append({ id: "edit", parentId: db.leaf, target: "lookup", text: "", role: "edit" });
  await k.run();
  db.select("root");
  db.append({ id: "b", parentId: db.leaf, text: "inference", role: "assistant" });
  await k.run();
  assert.deepEqual(
    offered.map((x) => x.length),
    [1, 0, 0],
  );
});

test("an invented project receipt cannot replace a mandatory local citation", async (t) => {
  const db = session(t),
    lib = library(t, "result: original data");
  db.append({ id: "a", parentId: null, role: "assistant", text: "original data" });
  const parts = db.pending(1),
    job = db.begin(parts, "offline");
  const pieces = lib.search({ query: "original", limit: 2 });
  const check = (cite: number[], projectCite: number[]) =>
    validate(
      JSON.stringify({
        version: 1,
        ops: [{ op: "INSERT", kind: "belief", topics: ["pilot"], statement: "untested", cite, projectCite }],
      }),
      { parts, prompt: "", candidates: [], project: { library: lib, pieces } },
      job,
    );
  assert.throws(() => check([], [0]), /citation/);
  assert.throws(() => check([0], [1]), /project/);
  assert.equal(db.stats().coverage, 0);
});
test("a brief continuation keeps scope without turning isolated words into project matches", (t) => {
  const db = session(t),
    k = new Kernel(db, config(), fake);
  k.attach(
    library(t, "quartz permit only for winter", "permit denied in another district", "quartz unrelated"),
  );
  db.append({ id: "a", parentId: null, role: "user", text: "Reassess quartz permit" });
  db.append({ id: "b", parentId: "a", role: "user", text: "Continue." });
  for (let i = 0; i < 7; i++)
    db.append({
      id: `i${i}`,
      parentId: db.leaf,
      role: "toolResult",
      text: `output${i} item${i} heartbeat${i}`,
    });
  const p = k.project();
  assert.match(p.recall, /only for winter/);
  assert.doesNotMatch(p.recall, /another district|quartz unrelated/);
  assert.doesNotMatch(k.project(20000, "unrelated signal").recall, /only for winter/);
  db.append({
    id: "change",
    parentId: db.leaf,
    role: "user",
    text: "Stop. Review lantern material instead.",
  });
  k.advance();
  assert.doesNotMatch(k.project().recall, /only for winter/);
  db.select("b");
  db.append({ id: "omit", parentId: db.leaf, role: "edit", target: "a", text: "" });
  assert.doesNotMatch(k.project().recall, /only for winter/);
});

test("a lone shared goal term does not make a second district relevant", (t) => {
  const db = session(t),
    k = new Kernel(db, config(), fake);
  for (const [id, role, text] of [
    ["right", "toolResult", "quartz permit only for winter"],
    ["wrong", "toolResult", "quartz quarry in another district"],
    ["goal", "user", "Reassess quartz permit"],
    ["continue", "user", "Continue."],
  ])
    db.append({ id, role, text, parentId: db.leaf });
  for (let i = 0; i < 7; i++)
    db.append({
      id: `m${i}`,
      role: "toolResult",
      text: `output${i} item${i} heartbeat${i}`,
      parentId: db.leaf,
    });
  const p = k.project();
  assert.match(p.recall, /only for winter/);
  assert.doesNotMatch(p.recall, /another district/);
});

test("a second cue cluster can expose a qualification instead of a repeated banner", () => {
  const observation = "helix Delta -3.09 mm versus warm reference; only below 8 C";
  for (const filler of ["trace ".repeat(95), "⚠ ".repeat(240)]) {
    const text = `helix banner\n${filler}Delta -3.09 kg unrelated\n${filler}${observation}`;
    const snippet = excerpt(text, ["helix", "delta"], 160);
    assert(snippet.includes(observation));
    assert(snippet.includes("[…]") && snippet.isWellFormed());
  }
});
test("an older goal does not hide the current action's exception inside a shared source", (t) => {
  const db = session(t);
  const k = new Kernel(db, config(), fake);
  const action = "AXLE47 pressure fell -4 kPa; exclude cold trials";
  const goal = "Determine weatherproof coating adhesion";
  db.append({
    id: "evidence",
    parentId: null,
    role: "toolResult",
    text: `${goal}; standard range\n${"calibration ".repeat(74)}${action}`,
  });
  db.append({ id: "goal", parentId: db.leaf, role: "user", text: goal });
  db.append({ id: "again", parentId: db.leaf, role: "user", text: "continue" });
  db.append({ id: "work", parentId: db.leaf, role: "assistant", text: "check AXLE47" });
  db.append({ id: "sensor", parentId: db.leaf, role: "toolResult", text: "AXLE47 readout" });
  const p = k.project();
  assert(p.recall.includes(action), p.recall);
  assert.equal(p.header, k.project(20000, "calibration").header);
  assert(k.inspect({ evidenceIds: ["evidence#0"] }).items[0].text.includes(goal));
});

test("automatic project excerpts distinguish old agent claims from tool observations", (t) => {
  const db = session(t),
    lib = session(t);
  for (const [id, role] of [
    ["assertion", "past:assistant"],
    ["measurement", "past:toolResult"],
  ])
    lib.append({
      id,
      role,
      text: `quartz interval ${id === "assertion" ? "32 hours" : "32 seconds"}`,
      parentId: lib.leaf,
    });
  const k = new Kernel(db, config(), fake);
  k.attach(lib);
  db.append({ id: "user", role: "user", text: "quartz interval", parentId: null });
  const p = k.project();
  assert.match(p.recall, /assertion#0 past:assistant .*32 hours/);
  assert.match(p.recall, /measurement#0 past:toolResult .*32 seconds/);
  assert.equal(k.metrics.calls, 0);
});
test("a bridge hidden outside the selected action excerpt cannot promote a second source", (t) => {
  const db = session(t);
  const k = new Kernel(db, config(), fake);
  const action = "AXLE47 pressure fell -4 kPa; exclude cold trials";
  const goal = "Determine weatherproof coating adhesion";
  db.append({
    id: "other",
    parentId: null,
    role: "toolResult",
    text: "DUNE29 archived alternate conditions",
  });
  db.append({
    id: "evidence",
    parentId: db.leaf,
    role: "toolResult",
    text: `${goal}; register DUNE29\n${"calibration ".repeat(74)}${action}`,
  });
  db.append({ id: "goal", parentId: db.leaf, role: "user", text: goal });
  db.append({ id: "again", parentId: db.leaf, role: "user", text: "continue" });
  db.append({ id: "work", parentId: db.leaf, role: "assistant", text: "check AXLE47" });
  db.append({ id: "sensor", parentId: db.leaf, role: "toolResult", text: "AXLE47 readout" });
  const p = k.project();
  assert(p.recall.includes(action), p.recall);
  assert.doesNotMatch(p.recall, /Possible association|alternate conditions/);
});
