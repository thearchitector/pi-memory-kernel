import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { config } from "../src/config.js";
import type { Job, Piece, RecordVersion } from "../src/contract.js";
import { toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";

const a = { id: "a", parentId: null, role: "user", text: "alpha" };
const b = { id: "b", parentId: "a", role: "assistant", text: "beta" };
function fact(j: Job, p: Piece): RecordVersion {
  return {
    id: `${p.id}R`,
    rev: `${p.id}V`,
    kind: "decision",
    statement: p.text,
    job: j.key,
    operation: "INSERT",
    authority: "inferred",
    status: "proposed",
    topics: ["topic"],
    deps: [],
    evidence: [p],
  };
}
test("historical search retains lexical winner plus both ends of a noisy episode without page overlap", (t) => {
  const db = new SqliteStore(":memory:", "bookends");
  t.after(() => db.close());
  const append = (id: string, text: string, role = "toolResult") =>
    db.append({ id, parentId: db.leaf, text, role });
  append("before", "experimental pressure");
  append("cp", "", "compaction");
  append("first", "Starting conditions: experimental pressure high");
  for (let i = 0; i < 25; i++) append(`m${i}`, "experimental pressure");
  append("last", "After repeated tests: experimental pressure low");
  append("after", "unrelated experimental remark");
  const opts = { query: "experimental pressure", limit: 3 };
  const all = db.search({ ...opts, historical: true, limit: 50 });
  assert.equal(all[0].id, db.search(opts)[0].id);
  assert.deepEqual(
    all.slice(1, 3).map((x) => x.id),
    ["last", "first"],
  );
  assert.equal(new Set(all.map((x) => x.id)).size, 29);
  assert.deepEqual(
    Array.from({ length: 10 }, (_, i) => db.search({ ...opts, historical: true, offset: i * 3 })).flat(),
    all,
  );
  db.append({ id: "edit", parentId: db.leaf, role: "edit", target: "first", text: "" });
  assert.ok(!db.search({ ...opts, historical: true }).some((p) => p.id === "first"));
});

test("identity, edit masking, digest, transactional rollback and branch visibility", () => {
  const db = new SqliteStore(":memory:", "x");
  db.append(a);
  db.append(a);
  assert.throws(() => db.append({ ...a, text: "bad" }));
  assert.throws(() => db.append({ ...b, parentId: "no" }));
  db.append(b);
  assert.equal(db.evidence("a")?.text, "alpha");
  assert.throws(() => db.evidence("a", 0, "false"));
  const parts = db.pending(5),
    j = db.begin(parts, "test");
  const r = fact(j, parts[0]);
  assert.throws(() => db.apply(j, parts, [r, r]));
  assert.equal(db.stats().records, 0);
  assert.equal(db.pending(5).length, 2);
  assert.throws(() => db.apply(j, parts, [{ ...r, evidence: [{ ...parts[0], digest: "forged" }] }]));
  db.apply(j, parts, [r]);
  assert.equal(db.search({ query: "beta", limit: 1 })[0].id, "b");
  assert.equal(db.records({ query: "alpha", limit: 2 })[0].id, "aR");
  db.select("a");
  assert.equal(db.pending(3).length, 1);
  assert.equal(db.history("aR").length, 0);
  assert.equal(db.evidence("b"), undefined);
  const job = db.begin(db.pending(1), "t");
  db.select("b");
  assert.throws(() => db.apply(job, [parts[0]], []));
  assert.equal(db.pending(2).length, 0);
  db.append({ id: "c", role: "edit", target: "a", parentId: "b", text: "replacement" });
  assert.equal(db.search({ query: "alpha", limit: 2 }).length, 0);
  assert.equal(db.anchors(2)[0].text, "replacement");
  assert.equal(db.history("aR").length, 0);
  db.append({ id: "d", role: "edit", target: "a", parentId: "c", text: "" });
  assert.equal(db.anchors(1).length, 0);
  db.select("b");
  assert.equal(db.history("aR").length, 1);
  db.close();
});
test("edits fence in-flight work, retain the unaffected chain across epochs and reselect the original sibling", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-epochs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "db");
  let db = new SqliteStore(file, "edit");
  const commit = () => {
    const pieces = db.pending(8);
    const job = db.begin(pieces, "worker");
    db.apply(job, pieces, [fact(job, pieces[0])]);
  };
  db.append(a);
  commit();
  db.append(b);
  commit();
  db.append({ ...b, id: "c", parentId: "b" });
  const parts = db.pending(1),
    lease = db.begin(parts, "worker");
  db.append({ id: "d", target: "c", parentId: "c", role: "edit", text: "" });
  assert.throws(() => db.apply(lease, parts, []), /stale/);
  assert.equal(db.stats().jobs, 2);
  assert.equal(db.pending(1).length, 0);
  db.append({ ...b, id: "e", parentId: "d" });
  commit();
  db.append({ id: "f", target: "b", parentId: "e", role: "edit", text: "replacement" });
  assert.equal(db.stats().jobs, 1);
  assert.deepEqual(
    db.pending(3).map((x) => x.id),
    ["e", "f"],
  );
  assert.equal(db.history("aR")[0].rev, "aV");
  assert.equal(db.history("bR").length, 0);
  db.close();
  db = new SqliteStore(file, "edit");
  t.after(() => db.close());
  db.select("e");
  assert.equal(db.stats().jobs, 3);
  assert.equal(db.history("bR")[0].rev, "bV");
  db.select("f");
  assert.equal(db.stats().jobs, 1);
  assert.equal(db.history("aR")[0].rev, "aV");
  db.select("b");
  assert.equal(db.stats().jobs, 2);
});
test("failed job retains only a diagnostic code until a valid receipt replaces it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "db");
  let db = new SqliteStore(file, "test");
  db.append(a);
  const parts = db.pending(1),
    first = db.begin(parts, "test");
  db.fail(first, "transition");
  db.close();
  const receipt = () => {
    const sql = new DatabaseSync(file, { readOnly: true });
    try {
      return JSON.parse(String(sql.prepare("SELECT receipt FROM job WHERE k=?").get(first.key)?.receipt));
    } finally {
      sql.close();
    }
  };
  assert.deepEqual(receipt(), { failure: "transition" });
  db = new SqliteStore(file, "test");
  assert.equal(db.stats().coverage, 0);
  assert.equal(db.stats().failures, 1);
  const next = db.begin(parts, "test");
  db.fail(first, "provider");
  db.apply(next, parts, []);
  db.close();
  assert.deepEqual(
    receipt(),
    parts.map((p) => [p.id, p.part, p.digest]),
  );
});

test("SQLite restart, retry before commit and no replay after commit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = join(dir, "db");
  let db = new SqliteStore(f, "test");
  db.append(a);
  const j = db.begin(db.pending(1), "test");
  db.close();
  db = new SqliteStore(f, "test");
  const p = db.pending(1),
    retry = db.begin(p, "test");
  assert.equal(retry.key, j.key);
  assert.equal(retry.attempt, 2);
  assert.throws(() => db.apply(j, p, []));
  assert.throws(() => db.saveCheckpoint({ key: "x", leaf: "a", kept: "a", summary: "" }));
  db.apply(retry, p, []);
  db.close();
  assert.throws(() => new SqliteStore(f, "sibling"));
  db = new SqliteStore(f, "test");
  assert.equal(db.pending(1).length, 0);
  db.close();
});
test("live stores and snapshot readers reject unsupported schemas without changing data", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.sqlite");
  const foreign = join(dir, "foreign.sqlite");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE other(data TEXT)");
  other.close();
  assert.throws(() => new SqliteStore(foreign, "test"), /unsupported database schema/);
  const store = new SqliteStore(file, "test");
  store.append(a);
  store.close();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=99");
  db.close();
  assert.throws(() => new SqliteStore(file, "test"), /unsupported database schema/);
  assert.throws(() => new SqliteStore(file, "test", { session: "reader" }), /unsupported database schema/);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 99);
    assert.equal(check.prepare("SELECT body FROM piece").get()?.body, "alpha");
  } finally {
    check.close();
  }
});
test("source adapter omits hidden and recursive inputs, marks exclusions and truncation", () => {
  const parse = (message: any) =>
    toSource({ type: "message", ...a, message }, config({ exclude: ["private"] })).text;
  assert.equal(
    parse({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "answer" },
      ],
    }),
    "answer",
  );
  assert.equal(parse({ role: "toolResult", toolName: "pmk_recall", content: "bad" }), "");
  assert.equal(parse({ role: "user", content: "private" }), "[excluded]");
  assert.match(
    parse({ role: "toolResult", truncated: true, content: "token=abcd" }),
    /^token=abcd\n\[truncated upstream\]$/,
  );
});
