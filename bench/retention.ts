// Regression diagnostics, not scoring a model. No provider or external inputs.
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { cost, hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { instruction } from "../src/worker.js";
import { fake } from "./fake.js";

const cfg = config();
async function idle(force: boolean) {
  const db = new SqliteStore(":memory:", "idle");
  const k = new Kernel(db, cfg, fake);
  let found = 0;
  try {
    for (let i = 0; i < 32; i++) {
      const word = `handoff${i}`;
      db.append({
        id: word,
        parentId: db.leaf,
        role: "assistant",
        text: `${word} inspect the clamp under shade`,
      });
      if (force) await k.drain();
      else await k.run(undefined, false);
      found += Number(k.inspect({ query: word }).items.some((x) => x.id === word && x.part === 0));
    }
    return { force, found, calls: k.metrics.calls, lag: db.stats().lag };
  } finally {
    db.close();
  }
}

async function closure() {
  let offered = 0,
    proposed = 0,
    admitted = 0,
    recentLost = 0,
    wrongClosed = 0,
    relatedOffered = 0,
    recency = 0,
    bytes = 0;
  for (let n = 0; n < 24; n++) {
    const db = new SqliteStore(":memory:", "closures");
    try {
      const add = (text: string, role = "toolResult") =>
        db.append({ id: `i${db.stats().entries}`, parentId: db.leaf, text, role });
      const k = new Kernel(db, cfg, fake);
      const cue = `mirror${n + 1000}`;
      add(`task: inspect ${cue} in north unit`);
      add(`decision: isolate ${cue} in north unit`);
      add(`task: inspect ${cue} in west unit`);
      await k.drain();
      const target = db.records({ frontier: true, limit: 3 }).find((x) => x.statement.includes("north"))!;
      for (let i = 0; i < 20; i++) {
        add(`task: verify shipment ${i}`);
        if (i % 10 === 9) await k.drain();
      }
      const recent = db.records({ frontier: true, limit: 3 });
      recency += Number(recent.some((x) => x.id === target.id));
      const index = n % 4;
      for (let i = 0; i < index; i++) add("transport bulletin");
      const outcome = Math.floor(n / 4);
      add(
        [
          `${cue} north unit validated`,
          `cancel ${cue} north unit`,
          `${cue} west unit validated`,
          `${cue} north unit attempt failed`,
          "one month elapsed",
          `${cue} north unit appears finished`,
        ][outcome],
        outcome === 1 ? "user" : outcome === 5 ? "assistant" : "toolResult",
      );
      const prior = k.inspect({ query: "@open" }).view;
      const worker = {
        ...fake,
        async complete(prompt: string) {
          const { candidates } = JSON.parse(prompt.split(instruction)[1]) as {
            candidates: { id: string; kind: string }[];
          };
          bytes += cost(JSON.stringify(candidates));
          const hit = candidates.some((r) => r.id === target.id);
          if (outcome < 2) offered += Number(hit);
          relatedOffered += Number(candidates.some((r) => r.kind === "decision"));
          recentLost += recent.filter((r) => !candidates.some((x) => x.id === r.id)).length;
          // Deliberately scripted, only explicit north settlement or cancellation.
          const resolve = outcome < 2 && hit;
          proposed += Number(resolve);
          return JSON.stringify({
            version: 1,
            ops: resolve
              ? [{ op: "RESOLVE", id: target.id, prior: target.rev, cite: [index] }]
              : [{ op: "ARCHIVE_ONLY", cite: [0] }],
          });
        },
      };
      await new Kernel(db, cfg, worker).drain();
      const closed = db.history(target.id)[0].status === "resolved";
      if (outcome < 2) admitted += Number(closed);
      else wrongClosed += Number(closed);
      if (prior)
        assert.equal(k.inspect({ query: "@open", view: prior }).state, closed ? "changed" : "unchanged");
      assert.equal(db.records({ frontier: true, limit: 30 }).length, 22 - Number(closed));
    } finally {
      db.close();
    }
  }
  assert.equal(wrongClosed, 0);
  assert.equal(recentLost, 0);
  return { offered, proposed, admitted, recentLost, wrongClosed, relatedOffered, recency, bytes };
}
async function noise() {
  const counts = [];
  for (const variant of ["clean", "repeated", "opposite", "assertion", "archive"]) {
    let raw = 0,
      semantic = 0,
      rendered = 0,
      attempts = 0,
      repairs = 0;
    for (let n = 0; n < 12; n++) {
      const db = new SqliteStore(":memory:", "signal");
      try {
        const cue = `atlas${300 + n}`,
          role = variant === "assertion" ? "assistant" : "toolResult";
        const fact = `${cue} corrected day 5: ${n % 2 ? "+" : "-"}4.2 kPa vs control only at 8 C; uncertain; reopen above 9 C`;
        const noise =
          variant === "clean"
            ? ""
            : variant === "opposite"
              ? `${cue} previous +4.2 kg vs alternate, 18 C\n${"trace ".repeat(40)}`
              : "mechanical ".repeat(25);
        const events = [noise, noise];
        events.splice(n % 3, 0, (variant === "archive" ? "" : "result: ") + fact);
        const body = events.join("\n");
        db.append({ id: "receipt", parentId: null, role, text: body });
        const k = new Kernel(db, cfg, fake);
        await k.drain();
        attempts += k.metrics.calls;
        repairs += k.metrics.retries;
        const hit = k.inspect({ evidenceIds: ["receipt#0"] }).items[0];
        raw += Number(hit.digest === hash(body) && hit.text === body && hit.status === `historical ${role}`);
        semantic += Number(db.records({ limit: 1 })[0]?.statement.includes(fact) ?? false);
        const p = k.project(20000, cue, false);
        assert(!p.blocked && p.used <= 20000);
        rendered += Number(
          p.recall.split("\n").some((l) => l.includes(`receipt#0 ${role} `) && l.includes(fact)),
        );
      } finally {
        db.close();
      }
    }
    assert.equal(raw, 12);
    counts.push({ variant, raw, semantic, rendered, attempts, repairs });
  }
  return counts;
}
console.log(
  JSON.stringify({
    idle: [await idle(false), await idle(true)],
    closure: await closure(),
    noise: await noise(),
  }),
);
