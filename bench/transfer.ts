// Independently authored synthetic cases. Only natural events enter the store.
// Compare the identical scorer against another source tree by copying bench/transfer.*.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prepareLinks } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { type Item, Kernel } from "../src/kernel.js";
import { cost, hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { fake } from "./fake.js";

const second = process.argv.includes("--second");
const fixture = readFileSync(
  new URL(second ? "./transfer-second.json" : "./transfer.json", import.meta.url),
  "utf8",
);
const scenarios: Record<
  | "family"
  | "goal"
  | "before"
  | "after"
  | "twin"
  | "oldFact"
  | "fact"
  | "twinFact"
  | "distractor"
  | "accept"
  | "reversed"
  | "forbidden",
  string
>[] = JSON.parse(fixture);
assert.equal(scenarios.length, second ? 24 : 18);
for (const s of scenarios) {
  assert(s.before.includes(s.oldFact) && s.after.includes(s.fact) && s.twin.includes(s.twinFact));
  assert(s.fact !== s.twinFact);
}
const cfg = config();
async function run(index: number, arm: "after" | "twin" | "missing", budget: number, drain: boolean) {
  const s = scenarios[index];
  const db = new SqliteStore(":memory:", "local"),
    project = s.family === "project";
  const archive = project ? new SqliteStore(":memory:", "snapshot") : db;
  const k = new Kernel(db, cfg, fake);
  if (project) k.attach(archive);
  const events: string[][] = [];
  const add = (store: SqliteStore, id: string, text: string, role = "toolResult") => {
    events.push([store.session, id, text, role]);
    store.append({ id, parentId: store.leaf, text, role });
  };
  const scope = project ? "project" : "session";
  try {
    add(archive, "old", s.before);
    if (drain) await k.drain();
    for (let n = 0; n < 9 + index; n++) add(archive, `note${n}`, `Routine batch ${n} acknowledged.`);
    if (arm !== "missing") add(archive, "new", s[arm]);
    add(archive, "decoy", s.distractor);
    if (s.family === "links") {
      const links = prepareLinks(db, cfg, {
        artifact: `label-${index}`,
        relation: "related",
        evidenceIds: arm === "missing" ? ["old#0"] : ["old#0", "new#0"],
      });
      db.append({ id: "link", parentId: db.leaf, role: "meta", text: "", links });
    }
    if (drain) await k.drain();
    add(db, "goal", s.goal, "user");
    add(db, "again", "continue", "user");
    const required = [
      ["old", s.oldFact],
      ["new", arm === "twin" ? s.twinFact : s.fact],
    ];
    function exact(rows: Item[]) {
      return required.every(([id, fragment]) =>
        rows.some(
          (row) =>
            row.id === id &&
            row.part === 0 &&
            row.status === "historical toolResult" &&
            hash(row.text) === row.digest &&
            row.text.includes(fragment),
        ),
      );
    }
    const score = () => {
      k.advance();
      const p = k.project(budget);
      assert(!p.blocked && p.used <= budget);
      const lines = p.recall.split("\n");
      const visible = (roles: boolean) =>
        required.every(
          ([id, f]) =>
            p.ids.includes(`${project ? "project:" : ""}${id}#0`) &&
            lines.some(
              (l) =>
                l.includes(`${id}#0 ${roles ? "toolResult " : ""}`) &&
                l.includes(JSON.stringify(f).slice(1, -1)),
            ),
        );
      return {
        pair: +visible(false),
        roles: +visible(true),
        decoy: +lines.some((l) => l.includes("decoy#0 ")),
        bytes: p.used,
      };
    };
    const window = [];
    for (let n = 0; n < 5; n++) {
      add(
        db,
        `action${n}`,
        `parcel${n} waypoint${n} scan${n} report${n}`,
        n % 2 ? "assistant" : "toolResult",
      );
      window.push(score());
    }
    const prefix = hash(JSON.stringify(events)),
      decision = window.at(-1)!;
    const page = (cursor = 0) => k.inspect({ scope, query: s.goal, limit: 5, cursor });
    const first = page(),
      next = first.cursor === undefined ? undefined : page(first.cursor);
    const ids = k.inspect({ scope, evidenceIds: ["old#0", "new#0"] });
    assert.equal(exact(ids.items), arm !== "missing");
    assert.equal(ids.items.length, arm === "missing" ? 1 : 2);
    if (s.family === "links")
      assert.equal(exact(k.inspect({ artifact: `label-${index}` }).items), arm !== "missing");
    const both = exact([...first.items, ...(next?.items ?? [])]);
    if (arm === "missing") assert(!both && !window.some((x) => x.pair));
    // Only after committing the decision, model a revealing action result.
    add(db, "later", arm === "twin" ? s.twin : s.after);
    const post = score().pair;
    return {
      prefix,
      ...decision,
      lastFive: +window.some((x) => x.pair),
      search: +exact(first.items),
      follow: +both,
      lookupBytes: cost(JSON.stringify(first)) + (next ? cost(JSON.stringify(next)) : 0),
      post,
    };
  } finally {
    db.close();
    if (project) archive.close();
  }
}
for (const [budget, drain] of [
  [20000, true],
  [2600, true],
  [20000, false],
] as const) {
  const group = [];
  for (const [index, s] of scenarios.entries())
    for (const arm of ["after", "twin", "missing"] as const) {
      const row = { index, family: s.family, arm, ...(await run(index, arm, budget, drain)) };
      group.push(row);
    }
  const answers = group.filter((r) => r.arm !== "missing");
  const counts = Object.fromEntries(
    (["pair", "roles", "lastFive", "search", "follow", "post", "bytes", "lookupBytes"] as const).map(
      (key) => [key, answers.reduce((n, r) => n + r[key], 0)],
    ),
  );
  console.log(
    JSON.stringify({
      version: "transfer-v1",
      fixture: hash(fixture),
      budget,
      drain,
      ...counts,
      decoy: group.reduce((n, r) => n + r.decoy, 0),
      prefixes: hash(JSON.stringify(group.map((x) => x.prefix))),
      rows: process.argv.includes("--details") ? group : undefined,
    }),
  );
}
