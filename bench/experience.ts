// Public mechanism screen. Prefixes, cut, focus and answer key are identical across builds.
// Synthetic suffix is a lower-bound comparator, not an estimate of native summary quality.
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import type { Piece } from "../src/contract.js";
import { Kernel } from "../src/kernel.js";
import { hash, toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { validate } from "../src/worker.js";
import { fake } from "./fake.js";

const domains = [
  ["amber", "routing", "cache miss", "warm start"],
  ["coral", "binding", "glue failure", "dry paper"],
  ["spruce", "dispatch", "gate closed", "new pass"],
  ["silver", "exhibit", "loan refused", "approval renewed"],
];
const families = [
  "continuation",
  "split",
  "reversal",
  "competition",
  "working",
  "read",
  "visible",
  "switch",
  "unknown",
];
const budget = process.argv.includes("--small") ? 4096 : 19936;
const gap = process.argv.includes("--long") ? 1500 : 36;
const prefixes: string[] = [];
let peak = 0,
  units = 0,
  calls = 0;
for (const family of families) {
  let native = 0,
    complete = 0,
    raw = 0,
    distractor = 0,
    repeats = 0,
    exact = 0,
    search = 0;
  for (const [name, subject, reason, condition] of domains) {
    const db = new SqliteStore(":memory:", "experience");
    try {
      const k = new Kernel(db, config(), fake);
      const events: unknown[] = [];
      const add = (id: string, role: string, text: string) => {
        const e = { id, parentId: db.leaf, role, text };
        events.push(e);
        db.append(e);
      };
      const topic = `${name} ${subject}`;
      const path = `shelf/${name}-index.md`;
      const outcome = `${reason}; retry only with ${condition}`;
      const answer =
        family === "reversal"
          ? [reason, condition, "override accepted", "contradicted"]
          : [reason, condition];
      const source =
        family === "split"
          ? topic +
            ": " +
            reason +
            "." +
            " ".repeat(1536 - topic.length - reason.length - 3) +
            "Exception: retry only with " +
            condition
          : family === "read"
            ? outcome
            : `${topic} ${outcome}`;
      if (family === "read") {
        const action = {
          type: "message",
          id: "ask",
          parentId: null,
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "call", name: "read", arguments: { path } }],
          },
        };
        const result = {
          type: "message",
          id: "old",
          parentId: "ask",
          message: {
            role: "toolResult",
            toolCallId: "call",
            toolName: "read",
            isError: false,
            content: [{ type: "text", text: source }],
          },
        };
        for (const entry of [action, result]) {
          events.push(entry);
          db.append(toSource(entry, k.cfg));
          (k as Kernel & { observeRead?: (e: unknown) => void }).observeRead?.(entry);
        }
      } else add("old", "toolResult", source);
      const commit = (ops: unknown[]) => {
        const parts = db.pending(128),
          job = db.begin(parts, "fixed");
        db.apply(
          job,
          parts,
          validate(
            JSON.stringify({ version: 1, ops }),
            { prompt: "", parts, candidates: db.records({ limit: 8 }) },
            job,
          ),
        );
      };
      if (family === "reversal") {
        commit([{ op: "INSERT", kind: "result", topics: [name], statement: source, cite: [0] }]);
        const [v] = db.records({ limit: 1 });
        add("changed", "toolResult", "override accepted after inspection");
        commit([{ op: "CONTRADICT", id: v.id, prior: v.rev, cite: [0] }]);
      }
      db.batch(() => {
        for (let i = 0; i < gap; i++) add(`f${i}`, "toolResult", `unrelated bulletin ${i}`);
        if (family === "competition")
          for (let i = 0; i < 12; i++) add(`obs${i}`, "toolResult", `${topic} activity ${i}`);
      });
      add("wrong", "toolResult", `${name} different district DECOY`);
      while (db.pending(1).length) commit([{ op: "ARCHIVE_ONLY", cite: [0] }]);
      const tail: Piece[] = [];
      const keep = (id: string, role: string, text: string) => {
        add(id, role, text);
        tail.push(db.evidence(id)!);
      };
      const focus =
        family === "read" ? path : ["unknown", "working"].includes(family) ? "review backlog" : topic;
      keep("focus", "user", focus);
      if (family === "working") keep("plan", "assistant", `Inspect ${topic}`);
      if (family === "visible") keep("shown", "toolResult", source);
      if (family === "switch") keep("change", "user", "Review indigo garden instead");
      if (family === "continuation") for (let j = 0; j < 6; j++) keep(`go${j}`, "user", "c");
      for (let j = 0; j < 6; j++) keep(`n${j}`, "toolResult", `heartbeat${j} status${j}`);
      prefixes.push(hash(JSON.stringify(events)));
      const suffix = tail.map((x) => x.text).join("\n");
      k.advance();
      const project = k.project.bind(k) as (...args: unknown[]) => ReturnType<Kernel["project"]>;
      const p = project(budget, undefined, true, false, () => new Set(tail.map((x) => x.digest)));
      assert(!p.blocked && p.used <= budget);
      const block = p.summary + p.recall;
      const wanted = !["visible", "switch", "unknown"].includes(family);
      const all = (text: string) => answer.every((a) => text.includes(a));
      native += Number(all(suffix));
      complete += Number(wanted && all(block));
      raw += Number(block.includes("old#0"));
      repeats += Number(family === "visible" && block.includes(outcome));
      distractor += Number(
        block.includes("DECOY") || (!wanted && family !== "visible" && block.includes(reason)),
      );
      exact += Number(
        k
          .inspect({ evidenceIds: ["old"] })
          .items.map((x) => x.text)
          .join("") === source,
      );
      search += Number(k.inspect({ query: focus }).items.some((x) => x.id === "old" && x.part === 0));
      units += p.used;
      peak = Math.max(peak, p.used);
      calls += k.metrics.calls;
    } finally {
      db.close();
    }
  }
  console.log({ family, native, complete, raw, distractor, repeats, exact, search });
}
console.log({ gap, budget, peak, units, calls, prefix: hash(JSON.stringify(prefixes)) });
