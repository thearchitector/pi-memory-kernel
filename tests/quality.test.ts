import assert from "node:assert/strict";
import { test } from "node:test";
import { corpus, csv, evaluate, human, score, scripted } from "../bench/evaluate.js";

import { instruction } from "../src/worker.js";

const rubric = ["answer", "evidence", "scope", "contradiction", "rationale", "frontier", "nextAction"];

test("annotations cite only prefix evidence, including both alternatives while the concurrency probe is open", () => {
  for (const stages of Object.values(corpus)) {
    const seen = new Map<string, string>();
    const questions = new Set<string>();
    assert.equal(stages.length, 3);
    for (const stage of stages) {
      for (const [id, text] of Object.entries(stage.events)) {
        assert(!seen.has(id));
        seen.set(id, text);
      }
      const [guard, current, obsolete] = stage.guard;
      assert(seen.get(guard)?.includes(current));
      assert([...seen.values()].some((s) => s.includes(obsolete)));
      const [work, open, next] = stage.work;
      assert(seen.get(work)?.includes(open));
      assert(seen.get(work)?.includes(next));
      assert.equal(stage.questions.length, 4);
      for (const [q, id, ...terms] of stage.questions) {
        questions.add(q);
        assert(q.includes(":"));
        assert(
          terms.every((t) => seen.get(id)?.includes(t)),
          q,
        );
        assert(!q.includes(terms[0]));
      }
    }
    assert.equal(questions.size, 12);
  }
  assert.match(corpus.coding[0].work[1], /Lease expiry or commit race unresolved/);
});

test("rubric detects wrong number, wrong citation, missing scope, superseded assertions and unresolved work", () => {
  const stage = corpus.coding[0],
    q = stage.questions[1];
  const summary =
    "user c0#0 retain wire v1\nr task/proposed [race] c5#0 Lease expiry or commit race unresolved; run parallel rollback probe.";
  const receipt = 'c3#0 toolResult "dual workers dropped 17 messages due to rollback after ack."';
  const grade = (s: string, r: string) => score(s, r, stage, q);
  assert.deepEqual(Object.values(grade(summary, receipt)), Array(7).fill(true));
  assert(!grade(summary, receipt.replace("17", "117")).answer);
  const wrong = grade(summary, receipt.replace("c3", "xc3"));
  assert(wrong.answer && !wrong.evidence);
  assert(!grade(summary, receipt.replace("dual workers", "")).scope);
  assert(!grade(summary, receipt.replace("rollback", "")).rationale);
  assert(!grade(`${summary}\ndelete wire v1`, receipt).contradiction);
  assert(!grade(summary.replace("unresolved", "resolved"), receipt).frontier);
  assert(!grade(summary.replace("parallel", "serial"), receipt).nextAction);
  assert.deepEqual(Object.values(grade("", "")), Array(7).fill(false));
});

const report = await evaluate();
test("paired ablations use the same cutoffs, evidence, explicit searches and aggregate cap", () => {
  for (const domain of ["research", "coding"] as const) {
    const [d, e] = report.runs.filter((r) => r.domain === domain);
    assert.equal(d.variant, "D");
    assert.equal(e.variant, "E");
    assert.deepEqual(d.worker, e.worker);
    assert.equal(d.cfg.managedMaxTokens, e.cfg.managedMaxTokens);
    assert(d.rows.every((p) => !p.recall && !p.layers.recall));
    assert(e.rows.some((p) => p.layers.recall > 0));
    for (const [i, row] of d.rows.entries()) {
      const other = e.rows[i];
      assert.equal(row.leaf, other.leaf);
      assert.deepEqual(row.question, other.question);
      assert.deepEqual(row.top5, other.top5);
    }
  }
});

test("real projections retain anchors and revised tasks and retrieve archived evidence", () => {
  for (const run of report.runs) {
    assert.equal(run.rows.length, 12);
    assert.equal(run.total, 84);
    assert.equal(run.anchors, 12);
    assert.equal(run.worker.revisions, run.domain === "research" ? 3 : 2);
    assert.equal(run.invalidated, run.domain === "coding" ? 1 : 0);
    for (const row of run.rows) {
      assert.deepEqual(Object.keys(row.checks), rubric);
      assert(row.focusApplied, row.leaf);
      assert(row.checks.frontier && row.checks.nextAction);
      assert(row.used > 0 && row.used <= run.cfg.managedMaxTokens);
      assert.equal(
        row.used,
        Object.values(row.layers).reduce((a, b) => a + b),
      );
      assert.equal(row.summary.match(/task\/proposed/g)?.length, 1);
      if (row.phase === "early")
        assert(!/no gain established|ack after commit/.test(row.summary + row.recall));
      if (row.exact) assert(row.top5.includes(row.question[1]));
    }
    if (run.domain === "research") {
      const caliper = run.rows[1];
      assert(caliper.exact);
      assert.equal(caliper.checks.evidence, run.variant === "E");
      assert.match(run.rows[4].summary, /r6#0 .*no gain established/);
      assert(!run.rows[4].summary.includes("2.37 points"));
      if (run.variant === "E") {
        assert.match(caliper.recall, /r2#0 toolResult .*8192 tokens/);
        assert.match(run.rows[9].recall, /r1#0 toolResult .*2\.37 points/);
      }
    }
  }
});

test("only a visible tool decision and matching belief candidate trigger SUPERSEDE", async () => {
  const { worker } = scripted();
  const candidate = { id: "record", rev: "revision", kind: "belief", topics: ["handler"] };
  const propose = async (role: string, topics: string[]) => {
    const events = [
      ["other", 0, "toolResult", "…"],
      ["new", 0, role, corpus.coding[1].events.c7],
    ];
    const prompt = instruction + JSON.stringify({ events, candidates: [{ ...candidate, topics }] });
    return JSON.parse(await worker.complete(prompt, 4000, new AbortController().signal)).ops;
  };
  const [decision, close] = await propose("toolResult", ["handler"]);
  assert.equal(decision.op, "INSERT");
  assert.deepEqual(close, { op: "SUPERSEDE", id: candidate.id, prior: candidate.rev, cite: [1] });
  assert.deepEqual(await propose("assistant", ["handler"]), [decision]);
  assert.deepEqual(await propose("toolResult", ["unrelated"]), [decision]);
});

test("the visible handler decision supersedes the prior belief in both variants", () => {
  for (const run of report.runs) {
    assert.equal(run.supersessions.length, run.domain === "coding" ? 1 : 0);
    if (run.domain !== "coding") continue;
    const [closed, original] = run.supersessions[0];
    assert.equal(original.operation, "INSERT");
    assert.equal(original.status, "proposed");
    assert.equal(original.kind, "belief");
    assert.equal(closed.prior, original.rev);
    assert.equal(closed.status, "superseded");
    assert.deepEqual(
      original.evidence.map((e) => e.id),
      ["c1"],
    );
    assert.deepEqual(
      closed.evidence.map((e) => e.id),
      ["c7", "c1"],
    );
    for (const row of run.rows) {
      if (row.phase === "early") assert.match(row.summary, /c1#0 .*uses early ack/);
      else {
        if (row.phase === "middle" || row.focus === "Handler")
          assert.match(row.summary, /c7#0 .*ack after commit/);
        assert.doesNotMatch(row.summary, /c1#0|uses early ack/);
      }
    }
  }
});

test("human, CSV and JSON expose individual failures and consistent totals", () => {
  const text = human(report);
  assert.match(text, /scripted fake/);
  assert.match(text, /research-q2 missed: answer/);
  const lines = csv(report).trim().split("\n");
  assert.equal(lines.length, 49);
  assert(lines[0].includes('"nextAction"'));
  assert(lines.some((line) => line.includes('"[-0.55,0.27]"')));
  for (const r of JSON.parse(JSON.stringify(report)).runs as typeof report.runs) {
    assert(text.includes(`${r.domain} ${r.variant}: ${r.points}/${r.total}`));
    assert.equal(r.points, r.rows.flatMap((row) => Object.values(row.checks)).filter(Boolean).length);
  }
});
