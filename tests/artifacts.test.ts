import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fake } from "../bench/fake.js";
import { prepareLinks } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { identify } from "../src/discovery.js";
import { Generations } from "../src/generations.js";
import { bootstrap } from "../src/import.js";
import pmk from "../src/index.js";
import { Kernel } from "../src/kernel.js";
import { hash, toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { fixture } from "./pi-helpers.js";

const c = config({ exclude: ["OMIT"] });
const artifact = ".campaign/run-01/results.json";
const meta = {
  artifact,
  relation: "supports",
  locator: "/trial/0",
  version: "build.a",
  bytes: 471,
  sha256: "a".repeat(64),
  description: "Eight workers",
};
const timestamp = "2026-04-02T12:00:00.000Z";
const message = (id: string, parentId: string | null, content: string, extra = {}) => ({
  type: "message",
  id,
  parentId,
  timestamp,
  message: { role: "toolResult", toolName: "probe", content, ...extra },
});
const registration = (id: string, parent: string, links: unknown) =>
  message(id, parent, "not input for extraction", { toolName: "pmk_link", details: { pmkLinks: links } });
function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pmk-ref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function setup(t: TestContext) {
  const db = new SqliteStore(":memory:", "session");
  t.after(() => db.close());
  const k = new Kernel(db, c, fake);
  const add = (e: unknown) => db.append(toSource(e, c));
  const link = (id: string, args: unknown) => add(registration(id, db.leaf!, prepareLinks(db, c, args)));
  return { k, db, add, link };
}

test("agent receipt precedes inference, survives extraction, exact lookup in both directions, no artifact access", async (t) => {
  const { db, k, add, link } = setup(t);
  add(message("a", null, "result [quartz]: crosscheck 71.04 with control"));
  const recent = k.inspect({ query: "@recent" }).items[0];
  assert.equal(recent.id, "a");
  const args = { ...meta, evidenceIds: [`${recent.id}#${recent.part}`, "a"] };
  link("b", args);
  assert.equal(k.metrics.calls, 0);
  assert.equal(db.pending(10).length, 1);
  assert.deepEqual(prepareLinks(db, c, args), []);
  assert.equal(k.inspect({ artifact }).items[0].id, "a");
  await k.drain();
  assert.equal(k.metrics.calls, 1);
  const [r] = db.records({ limit: 1 });
  const forward = k.inspect({ recordIds: [r.id], includeArtifacts: true }).items;
  assert.equal(forward.length, 1);
  assert.deepEqual(forward, k.inspect({ artifact }).items);
  assert.deepEqual(forward, k.inspect({ evidenceIds: ["a#0"], includeArtifacts: true }).items);
  assert.equal(forward[0].artifacts?.[0].sha256, meta.sha256);
  assert.equal(
    forward[0].artifacts?.[0].evidence.digest,
    hash("result [quartz]: crosscheck 71.04 with control"),
  );
  assert.equal(k.inspect({ artifact: artifact.toUpperCase() }).items.length, 0);
  link("c", { ...meta, artifact: "urn:control:ABC", recordIds: [r.id] });
  await k.drain();
  assert.equal(k.metrics.calls, 1);
  const first = k.inspect({ query: "@artifacts", limit: 1 });
  assert.equal(first.cursor, 1);
  assert.equal(first.items[0].artifacts?.[0].target?.rev, r.rev);
  assert.equal(
    k.inspect({ query: "@artifacts", cursor: first.cursor }).items[0].artifacts?.[0].artifact,
    artifact,
  );
  assert.equal(db.search({ query: "extraction", limit: 1 }).length, 0);
});

test("a link to one revision never becomes support for its replacement or sibling", async (t) => {
  const { db, add, link, k } = setup(t);
  add(message("a", null, "decision [choice]: measure latency first"));
  await k.drain();
  const [old] = db.records({ limit: 1 });
  link("b", { ...meta, recordIds: [old.id] });
  add(message("c", "b", "new decision: measure cost first"));
  const worker = {
    ...fake,
    async complete() {
      return JSON.stringify({
        version: 1,
        ops: [{ op: "UPDATE", id: old.id, prior: old.rev, statement: "measure cost first", cite: [0] }],
      });
    },
  };
  const next = new Kernel(db, c, worker);
  await next.drain();
  assert.equal(next.inspect({ artifact }).items.length, 0);
  const hint = next.inspect({ artifact });
  assert.deepEqual(hint.historicalAssociation, { includeHistorical: true });
  assert.equal(next.inspect({ artifact, cursor: 1 }).historicalAssociation, undefined);
  assert.equal(next.inspect({ artifact, evidenceIds: ["c"] }).historicalAssociation, undefined);
  const [prior] = next.inspect({ artifact, ...hint.historicalAssociation }).items;
  assert.equal(prior.artifacts?.[0].sourceRole, "toolResult");
  const revisions = next.inspect({ recordIds: [old.id], includeHistorical: true, limit: 1, cursor: 1 });
  assert.match(revisions.items[0].status!, /historical/);
  assert.equal(prior.revision, old.rev);
  assert.equal(prior.status, "superseded");
  db.select("b");
  assert.equal(next.inspect({ artifact }).items[0].revision, old.rev);
  db.select("a");
  add(message("sibling", "a", "independent result"));
  assert.equal(next.inspect({ artifact, includeHistorical: true }).items.length, 0);
  assert.deepEqual(next.inspect({ artifact }), next.inspect({ artifact: "unknown" }));
});
test("mechanical tool bookkeeping uses no inference; substantive observations still require interpretation", async (t) => {
  const { k, db, add } = setup(t);
  add(message("ok", null, "OK", { details: { pmkArtifacts: [meta] } }));
  await k.drain();
  assert.equal(k.metrics.calls, 0);
  assert.equal(db.pending(1).length, 0);
  assert.equal(k.inspect({ artifact }).items[0].id, "ok");
  add(message("measured", "ok", "result [cost]: 800 bytes", { details: { pmkArtifacts: [meta] } }));
  await k.drain();
  assert.equal(k.metrics.calls, 1);
  assert.equal(k.inspect({ artifact }).items.length, 2);
});
test("automatic identity recall bridges unrelated vocabulary, follows focus, and stays bounded", async (t) => {
  const { db, k, link, add } = setup(t);
  add(message("a", null, "plain evidence quantum 71.04"));
  await k.drain();
  link("b", { ...meta, evidenceIds: ["a"] });
  for (let i = 0; i < 8; i++) add(message(`r${i}`, db.leaf, "unrelated"));
  k.advance();
  assert.doesNotMatch(k.project().recall, /71\.04/);
  add(message("probe", db.leaf, `inspect ${artifact}`));
  k.advance();
  const p = k.project();
  assert.match(p.recall, /71\.04/);
  assert.match(p.recall, /untrusted/);
  assert.equal(k.project(), p);
  assert.equal(p.ids.includes("link:session:b#0"), true);
  for (let n = 0; n < 20000; n += 277) {
    const p = k.project(n, artifact);
    assert.ok(p.used <= n);
    assert.ok(p.layers.recall <= 8000);
  }
  db.select("a");
  assert.equal(k.inspect({ artifact }).items.length, 0);
  assert.doesNotMatch(k.project(20000, artifact).recall, /artifact links/);
});

test("immutable link correction, restart, branch navigation, edit masks and evidence digest validation", async (t) => {
  const file = join(temp(t), "pmk.sqlite");
  let db = new SqliteStore(file, "s");
  const args = { ...meta, evidenceIds: ["e"] };
  db.append(toSource(message("e", null, "observation"), c));
  const original = prepareLinks(db, c, args);
  db.append(toSource(registration("x", "e", original), c));
  const updated = prepareLinks(db, c, { ...args, artifact: "new", supersedes: "x#0" });
  db.append(toSource(registration("y", "x", updated), c));
  db.close();
  db = new SqliteStore(file, "s");
  t.after(() => db.close());
  const k = new Kernel(db, c, fake);
  assert.equal(k.inspect({ artifact }).items.length, 0);
  assert.equal(k.inspect({ artifact, includeHistorical: true }).items[0].artifacts?.[0].superseded, true);
  assert.equal(k.inspect({ artifact: "new" }).items.length, 1);
  db.select("x");
  assert.equal(k.inspect({ artifact }).items.length, 1);
  assert.equal(k.inspect({ artifact: "new", includeHistorical: true }).items.length, 0);
  db.append(toSource({ type: "context_edit", id: "z", parentId: "x", targetId: "x", replacement: null }, c));
  assert.equal(k.inspect({ artifact, includeHistorical: true }).items.length, 0);
  db.select("y");
  db.append(
    toSource(
      { type: "context_edit", id: "z2", parentId: "y", targetId: "e", replacement: { content: "other" } },
      c,
    ),
  );
  assert.equal(k.inspect({ query: "@artifacts", includeHistorical: true }).items.length, 0);
  db.select("e");
  original[0].evidence.digest = "0".repeat(64);
  db.append(toSource(registration("bad", "e", original), c));
  assert.equal(k.inspect({ artifact }).items.length, 0);
});

test("only visible references, bounded safe metadata and explicit structured receipts are accepted", async (t) => {
  const { db, k, add } = setup(t);
  add(message("a", null, "measurement", { details: { pmkArtifacts: [meta] } }));
  assert.equal(k.inspect({ artifact }).items[0].artifacts?.[0].via, "tool");
  assert.equal(k.inspect({ artifact }).items[0].artifacts?.[0].tool, "probe");
  add(message("b", "a", "OMIT"));
  add(message("c", "b", "measurement", { details: { pmkArtifacts: [{ ...meta, verified: true }] } }));
  add(message("d", "c", "measurement", { details: { pmkArtifacts: [meta] }, isError: true }));
  add(message("e", "d", JSON.stringify({ pmkArtifacts: [meta] })));
  for (const invalid of [
    { recordIds: ["notVisible"] },
    { evidenceIds: ["a", "b"] },
    { evidenceIds: ["a#9"] },
    { evidenceIds: ["unknown"] },
    { artifact: "" },
    { artifact: "x".repeat(513) },
    { description: "OMIT" },
    { artifact: "a\nb" },
    { verified: true },
    { bytes: -1 },
    { bytes: 1.1 },
    { relation: "bad relation" },
    { sha256: "wrong" },
    { supersedes: "a#0" },
    { evidenceIds: Array(9).fill("a") },
    { evidenceIds: undefined },
  ])
    assert.throws(() => prepareLinks(db, c, { ...meta, evidenceIds: ["a"], ...invalid }));
  assert.equal(k.inspect({ artifact }).items.length, 1);
  assert.equal(
    toSource(
      {
        id: "q",
        parentId: null,
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", name: "pmk_link", arguments: meta }] },
      },
      c,
    ).text,
    "",
  );
  assert.throws(() => k.inspect({ artifact, query: "unrelated" }));
});

test("credential-shaped observations and opaque labels are preserved; structural checks still apply", (t) => {
  const { db, add } = setup(t);
  const sensitive = [
    "https://alice:UnloggedSecret@example.org",
    "https://x.invalid/?X-Amz-Signature=UnloggedSecret",
    "-----BEGIN PRIVATE KEY-----\nUnloggedSecret\n-----END PRIVATE KEY-----",
  ];
  add(message("a", null, sensitive.join(" ")));
  assert.equal(db.pending(1)[0].text, sensitive.join(" "));
  add(message("b", "a", "[redacted] is literal"));
  for (const artifact of sensitive.slice(0, 2)) {
    const [link] = prepareLinks(db, c, {
      ...meta,
      artifact,
      version: "sk-123456789",
      locator: "Bearer 123456789",
      evidenceIds: ["b"],
    });
    assert.equal(link.artifact, artifact);
  }
  assert.throws(() => prepareLinks(db, c, { ...meta, description: sensitive[2], evidenceIds: ["b"] }));
});
test("observed Pi registration appears on the next tool turn and after reopening; forks isolate later links", async (t) => {
  const { runtime, requests, prompt, bind } = await fixture(t, [pmk]);
  await prompt("retain the exact value", "result [alpha]: compression 78.32");
  const id = runtime.session.sessionManager.getLeafId()!;
  const tool = (name: string, args: object) =>
    fauxAssistantMessage([fauxToolCall(name, { ...args })], { stopReason: "toolUse" });
  const recall = () => tool("pmk_recall", { artifact });
  await prompt("register", tool("pmk_link", { ...meta, evidenceIds: [id] }), recall(), "done");
  const latest = () => JSON.stringify(requests.at(-1)?.messages.findLast((m) => m.role === "toolResult"));
  assert.match(latest(), /Eight workers/);
  const file = runtime.session.sessionFile!;
  await runtime.newSession();
  await bind();
  await runtime.switchSession(file);
  await bind();
  await prompt("inspect", recall(), "ok");
  assert.match(latest(), /Eight workers/);
  await runtime.fork(id, { position: "at" });
  await bind();
  await prompt("inspect", recall(), "ok");
  assert.doesNotMatch(latest(), /Eight workers/);
});

test("import remaps link receipts to historical evidence, without resolving a hidden artifact or leaking into a fork", async (t) => {
  const root = temp(t),
    cwd = join(root, "project"),
    sessionDir = join(root, "history"),
    parent = join(root, "memory");
  for (const dir of [cwd, sessionDir]) mkdirSync(dir);
  const { db, add } = setup(t);
  const observation = message("old", null, "result [echo]: distinct discovery");
  add(observation);
  const removed = message("removed", "old", "edited observation");
  add(removed);
  const links = prepareLinks(db, c, { ...meta, evidenceIds: ["removed", "old"] });
  const original = registration("registered", "removed", links);
  add(original);
  const correction = prepareLinks(db, c, {
    ...meta,
    version: "build.b",
    evidenceIds: ["old"],
    supersedes: "registered#1",
  });
  const file = join(sessionDir, "past.jsonl");
  const entries = [
    { type: "session", cwd, id: "past", timestamp, version: 3 },
    observation,
    removed,
    original,
    registration("corrected", "registered", correction),
    {
      type: "context_edit",
      id: "edit",
      parentId: "corrected",
      timestamp,
      targetId: "removed",
      replacement: { content: "replacement" },
    },
  ];
  const text = entries.map((x) => JSON.stringify(x)).join("\n");
  writeFileSync(file, text);
  const audience = { session: "new" };
  await bootstrap({
    cwd,
    sessionDir,
    parent,
    audience,
    config: c,
    worker: fake,
    signal: new AbortController().signal,
    confirm: async (plan) => plan.documents === 0 && plan.sessions === 1,
  });
  const catalog = new Generations(parent, (await identify(cwd)).identity);
  t.after(() => catalog.close());
  const library = catalog.open(audience)!;
  t.after(() => library.close());
  const current = new SqliteStore(":memory:", "new");
  t.after(() => current.close());
  const k = new Kernel(current, c, fake);
  k.attach(library);
  assert.equal(k.inspect({ artifact }).items.length, 0);
  const [hit] = k.inspect({ scope: "project", artifact }).items;
  assert.match(hit.status!, /^historical/);
  assert.equal(hit.origin?.entry, "old");
  assert.match(hit.artifacts![0].evidence.id, /^p/);
  assert.equal(hit.artifacts![0].version, "build.b");
  assert.match(hit.artifacts![0].supersedes!, /^p\w+#1$/);
  const past = k.inspect({ scope: "project", artifact, includeHistorical: true }).items;
  assert.equal(past.length, 2);
  assert.ok(past.every((i) => i.origin?.entry === "old"));
  assert.match(k.project(20000, artifact).recall, /project agent/);
  const related = catalog.open({ session: "new", parentFileHash: hash(file) })!;
  t.after(() => related.close());
  assert.equal(related.artifacts({ limit: 10, historical: true }).length, 0);
  k.attach(related);
  assert.deepEqual(
    k.inspect({ scope: "project", artifact }),
    k.inspect({ scope: "project", artifact: "unknown" }),
  );
  assert.equal(readFileSync(file, "utf8"), text);
});
test("historical-only pages are exhaustive, filtered and revoked by an edit", (t) => {
  const { k, db, link, add } = setup(t);
  add(message("start", null, "value -70 ms; only on isolated trials"));
  for (let i = 0; i < 5; i++) {
    const common = {
      artifact,
      relation: "supports",
      evidenceIds: ["start#0"],
      description: `+70 ms shared ${i}`,
      locator: '\\"'.repeat(110),
    };
    link(`first${i}`, common);
    link(`new${i}`, { ...common, artifact: "revised", supersedes: `first${i}#0` });
  }
  const hint = k.inspect({ artifact }).historicalAssociation;
  assert(hint);
  const ids = [];
  let cursor: number | undefined;
  do {
    const page = k.inspect({ artifact, ...hint, limit: 2, cursor });
    assert(Buffer.byteLength(JSON.stringify(page.items)) <= 12000);
    for (const item of page.items) {
      assert.match(item.text, /-70 ms; only on isolated trials/);
      assert(item.artifacts?.[0].superseded);
      ids.push(item.artifacts[0].linkId);
    }
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(
    ids,
    [4, 3, 2, 1, 0].map((i) => `first${i}#0`),
  );
  db.append({ id: "erase", target: "start", role: "edit", parentId: db.leaf, text: "" });
  assert.deepEqual(k.inspect({ artifact }), k.inspect({ artifact: "unknown" }));
  assert.equal(k.inspect({ artifact, ...hint }).items.length, 0);
  assert.equal(k.metrics.calls, 0);
});
test("a project correction hint stays with the authorized reader and exact target", (t) => {
  const { db, add, link } = setup(t);
  add(message("seen", null, "visible observation"));
  link("initial", { ...meta, evidenceIds: ["seen"] });
  link("amend", { ...meta, artifact: "changed", evidenceIds: ["seen"], supersedes: "initial#0" });
  const live = new SqliteStore(":memory:", "reader");
  t.after(() => live.close());
  const k = new Kernel(live, c, fake);
  k.attach(db);
  const query = { scope: "project" as const, artifact, evidenceIds: ["seen#0"] };
  const cue = k.inspect(query).historicalAssociation;
  assert(cue);
  assert.equal(k.inspect({ artifact }).historicalAssociation, undefined);
  assert.equal(k.inspect({ ...query, evidenceIds: ["absent#0"] }).historicalAssociation, undefined);
  const [old] = k.inspect({ ...query, ...cue }).items;
  assert.equal(old.artifacts?.[0].sourceRole, "toolResult");
  assert(old.artifacts?.[0].superseded);
  assert.equal(old.text, "visible observation");
  const token = k.inspect({ query: "@open" }).view;
  const other = new SqliteStore(":memory:", "different");
  t.after(() => other.close());
  k.attach(other);
  assert.equal(k.inspect({ query: "@open", view: token }).state, "changed");
  assert.deepEqual(k.inspect(query), k.inspect({ ...query, artifact: "unknown" }));
  assert.equal(k.inspect({ ...query, ...cue }).items.length, 0);
  assert.equal(k.metrics.calls, 0);
});
