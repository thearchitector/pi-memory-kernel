// Synthetic opportunity-v1. Internal transfer split, not a blind model evaluation.
import assert from "node:assert/strict";
import { prepareLinks } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { type Item, Kernel } from "../src/kernel.js";
import { cost, hash } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { fake } from "./fake.js";

// Goal-derived search, old observation, decisive update and its one-fact twin.
// First three in each group are development. Never rank on a gold reference.
const cases = {
  rejection: [
    ["journal retries", "lost writes only on shared disk", "storage now isolated", "storage still shared"],
    ["coating adhesion", "peels below 8 C", "substrate at 12 C", "substrate at 6 C"],
    ["archive lending", "blocked without trustee waiver", "waiver signed", "waiver refused"],
    ["raster export", "corrupt with indexed palette", "palette switched to RGB", "palette remains indexed"],
    ["irrigation valve", "stuck above 2 bar", "supply at 1 bar", "supply at 3 bar"],
    ["overnight parking", "permit invalid on game days", "game cancelled", "game scheduled"],
  ],
  temporal: [
    [
      "ferry timetable",
      "draft departure 09:00",
      "amendment moves sailing to noon",
      "amendment leaves sailing at 09:00",
    ],
    ["sensor drift", "first report +3 mV", "erratum says -3 mV", "replication says +3 mV"],
    [
      "packet framing",
      "legacy sender big endian",
      "replacement now little endian",
      "replacement also big endian",
    ],
    ["tuition exemption", "faculty previously eligible", "board withdrew benefit", "board renewed benefit"],
    [
      "prism angle",
      "manual specifies 35 degrees",
      "meter disagrees at 32 degrees",
      "meter agrees at 35 degrees",
    ],
    ["catalog sorting", "v1 compares bytes", "v2 uses locale", "v2 preserves byte order"],
  ],
  unfinished: [
    ["crane inspection", "obtain signed load certificate", "certificate issued", "certificate pending"],
    [
      "migration audit",
      "check rollback on replica",
      "rollback confirmed on replica",
      "rollback confirmed on primary only",
    ],
    [
      "mesh convergence",
      "compare fourth refinement",
      "fourth refinement cancelled",
      "third refinement cancelled",
    ],
    ["deposit appeal", "request tenant statement", "statement received", "reminder sent"],
    ["font fallback", "check Arabic joining", "joining verified", "joining test crashed"],
    ["turbine fatigue", "repeat cold start", "cold start completed", "warm start completed"],
  ],
  links: [
    ["battery discharge", "meter reads 24 Wh", "tare 2 Wh", "tare 4 Wh"],
    ["daemon restart", "exit status 19", "watchdog enabled", "watchdog disabled"],
    ["travel reimbursement", "receipt for 28 EUR", "lodging approved", "lodging excluded"],
    ["harvest yield", "plot mass 17 kg", "area 2 hectares", "area 3 hectares"],
    ["image upload", "envelope 120 bytes", "payload 94 bytes", "payload 49 bytes"],
    ["rental invoice", "subtotal 160 GBP", "tax included", "tax additional"],
  ],
  project: [
    ["wetland setback", "survey edge marked red", "draft buffer 30 metres", "draft buffer 50 metres"],
    ["cache expiry", "staging policy only", "grace period 20 seconds", "grace period 20 minutes"],
    [
      "flume turbulence",
      "reference probe upstream",
      "procedure excludes bubbles",
      "procedure includes bubbles",
    ],
    ["gallery photography", "visiting artists only", "flash prohibited", "flash permitted"],
    ["replica promotion", "remote region only", "quorum of three required", "quorum of five required"],
    ["seed dormancy", "handbook for coastal plots", "chill for six weeks", "chill for six days"],
  ],
  noise: [
    ["load differential", "relative to empty rig", "offset -7.50 N", "offset +7.50 N"],
    ["postal deadline", "applies to appeals only", "before midnight UTC", "before midnight local"],
    ["stream latency", "median over warm requests", "delta -12 ms", "delta +12 ms"],
    ["tidal gauge", "corrected against pier datum", "reading 4.01 cm", "reading 4.01 m"],
    ["civic grant", "excluding volunteer hours", "minimum 15 percent", "maximum 15 percent"],
    ["compression ratio", "including header", "at most 0.85", "at least 0.85"],
  ],
};
const budget = 20000;
const cfg = config();
const version = "opportunity-v1";
const fixture = hash(JSON.stringify([version, cases]));
const summary = new Map<string, number[]>();
const prefixes: string[] = [];
const diagnostics = {
  distractorBytes: 0,
  bridges: 0,
  correctBridges: 0,
  latestOutputOnly: 0,
  exactGoalOnly: 0,
  linkPairs: 0,
  lookups: 0,
  followUps: 0,
};
const details = process.argv.includes("--details");
for (const [family, histories] of Object.entries(cases)) {
  assert.equal(histories.length, 6);
  for (const [index, [goal, old, a, b]] of histories.entries()) {
    const split = index < 3 ? "development" : "transfer";
    const group = `${split}/${family}`;
    for (const arm of ["base", "twin", "missing"]) {
      const db = new SqliteStore(":memory:", "local"),
        library = new SqliteStore(":memory:", "snapshot");
      const k = new Kernel(db, cfg, fake);
      const project = family === "project",
        scope = project ? "project" : "session";
      if (project) k.attach(library);
      const source = project ? library : db;
      const events: string[][] = [];
      let registration: unknown;
      function append(store: SqliteStore, text: string, role = "toolResult") {
        const id = `p${events.length}`;
        events.push([store.session, id, role, text]);
        store.append({ id, parentId: store.leaf, text, role });
        return id;
      }
      const current = arm === "twin" ? b : a;
      const bridge = index % 3 === 2,
        alias = `unit${index + 407}`;
      const cue = project && index === 4 ? "review the alternatives" : goal;
      const claim = family === "unfinished" ? "task: " : "";
      const older = append(source, `${claim}${goal}: ${old}${bridge ? `; register ${alias}` : ""}`);
      await k.drain();
      const count = 7 + index * 3;
      for (let i = 0; i < count; i++)
        append(
          source,
          `${i % 4 ? "transport notice" : goal.split(" ")[0]} comparison ${i}, unrelated district: ${i % 2 ? a : b}`,
        );
      const noise =
        family === "noise" && index % 3 === 0 ? `${goal} diagnostics\n${"retry notice ".repeat(50)} ` : "";
      const role = family === "noise" && index === 2 ? "assistant" : "toolResult";
      const later =
        arm === "missing" ? undefined : append(source, `${noise}${bridge ? alias : goal}: ${current}`, role);
      if (family === "links" && later) {
        const links = prepareLinks(db, cfg, {
          artifact: `note:${index}`,
          relation: "reports",
          description: `Unverified: ${arm === "twin" ? a : b}`,
          evidenceIds: [older, later],
        });
        registration = links;
        db.append({ id: "registration", parentId: db.leaf, text: "", role: "meta", links });
      }
      await k.drain();
      append(db, `Reassess ${cue}`, "user");
      if (index % 2 === 0) append(db, "continue", "user");
      const expected = [
        [older, old, "toolResult"],
        [later ?? "missing", current, role],
      ] as const;
      function exact(row: Item, id: string, fact: string, role: string) {
        return (
          row.id === id &&
          row.part === 0 &&
          row.digest === hash(row.text) &&
          row.status === `historical ${role}` &&
          row.text.includes(fact)
        );
      }
      const complete = (items: Item[]) =>
        expected.every(([id, fact, role]) => id && items.some((row) => exact(row, id, fact, role)));
      const score = (p: ReturnType<Kernel["project"]>) => {
        assert(!p.blocked && p.used <= budget);
        const lines = p.recall.split("\n");
        return {
          ok: expected.every(
            ([id, fact, role]) =>
              id &&
              p.ids.includes(`${project ? "project:" : ""}${id}#0`) &&
              lines.some(
                (line) => line.includes(`${id}#0 ${project ? "" : `${role} `}`) && line.includes(fact),
              ),
          ),
          bytes: p.used,
          distract: lines.filter((l) => l.includes("unrelated district")).reduce((n, l) => n + cost(l), 0),
          bridges: lines.filter((l) => l.includes("Possible association")).length,
          correct: lines.filter(
            (l) => l.includes("Possible association") && later && l.includes(`${later}#0`),
          ).length,
        };
      };
      const automatic = () => {
        k.advance();
        return score(k.project(budget));
      };
      const window = [];
      for (let i = 0; i < 5; i++) {
        append(
          db,
          `parcel${i} inventory${i} latency${i} waypoint${i} sample${i}`,
          i % 2 ? "assistant" : "toolResult",
        );
        window.push(automatic());
      }
      const decision = window.at(-1)!;
      diagnostics.distractorBytes += decision.distract;
      diagnostics.bridges += decision.bridges;
      diagnostics.correctBridges += decision.correct;
      assert.equal(decision.bridges, decision.correct);
      const cutoff = db.leaf,
        prefix = hash(JSON.stringify([events, registration]));
      prefixes.push(prefix);
      const page = k.inspect({ scope, query: cue, limit: 5 });
      const returned = page.items
        .map((x) => x.text)
        .join(" ")
        .match(/register (unit\d+)/)?.[1];
      const next = returned
        ? k.inspect({ scope, query: returned, limit: 5 })
        : page.cursor !== undefined
          ? k.inspect({ scope, query: cue, cursor: page.cursor, limit: 5 })
          : undefined;
      diagnostics.lookups++;
      if (next) diagnostics.followUps++;
      if (registration) {
        const linked = k.inspect({ artifact: `note:${index}` });
        assert(complete(linked.items));
        assert(!complete(linked.items.map((row) => ({ ...row, text: row.artifacts![0].description! }))));
        diagnostics.linkPairs++;
      }
      const ceiling = k.inspect({
        scope,
        evidenceIds: later ? [`${older}#0`, `${later}#0`] : [`${older}#0`],
      });
      assert.equal(complete(ceiling.items), !!later);
      if (later) {
        assert(!complete(ceiling.items.map((row, i) => ({ ...row, id: ceiling.items[1 - i].id }))));
        assert(!complete(ceiling.items.map((row) => ({ ...row, status: "historical user" }))));
        assert(!complete(ceiling.items.map((row) => ({ ...row, digest: "invalid" }))));
      }
      if (!later)
        assert(
          !page.items.some((row) => row.text.includes(current) && !row.text.includes("unrelated district")),
        );
      const results = [
        Number(window.at(-1)!.ok),
        Number(window.some((p) => p.ok)),
        Number(complete(page.items)),
        Number(complete([...page.items, ...(next?.items ?? [])])),
      ];
      // Keep these explicit ranking diagnostics out of the automatic lease.
      // The exact goal is an oracle on the ambiguous arm, not an unaided cue.
      const probe = new Kernel(db, cfg, fake);
      if (project) probe.attach(library);
      probe.advance();
      diagnostics.latestOutputOnly += Number(score(probe.project(budget, db.recent(1, 0)[0].text)).ok);
      diagnostics.exactGoalOnly += Number(score(probe.project(budget, goal)).ok);
      // Hindsight diagnostic: restore the exact label on the next action only.
      append(db, `inspect ${goal}`, "assistant");
      results.push(Number(automatic().ok));
      if (!later) assert(results.every((n) => n === 0));
      const costs = [
        window.at(-1)!.bytes,
        cost(JSON.stringify(page)) + (next ? cost(JSON.stringify(next)) : 0),
      ];
      if (later) {
        const totals = summary.get(group) ?? Array(7).fill(0);
        summary.set(
          group,
          [...results, ...costs].map((n, i) => totals[i] + n),
        );
      }
      if (details)
        console.log(
          JSON.stringify({
            group,
            index,
            arm,
            prefix,
            cutoff,
            scope,
            cue,
            expected,
            results,
            costs,
            decision: window.at(-1),
          }),
        );
      library.close();
      db.close();
    }
  }
}
console.log(
  JSON.stringify(
    {
      version,
      fixture,
      prefixHash: hash(JSON.stringify(prefixes)),
      budget,
      worker: fake.name,
      clusters: 36,
      controls: 36,
      diagnostics,
      columns: "decision last5 search +1 post managedBytes lookupBytes; six answerable arms per row",
      rows: Object.fromEntries(summary),
    },
    null,
    2,
  ),
);
