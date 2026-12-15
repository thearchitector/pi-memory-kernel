import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { discover, identify, readDocument } from "../src/discovery.js";

const signal = new AbortController().signal;
async function setup(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pmk-scope-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "project"),
    sub = join(root, "sub"),
    storage = join(base, "storage");
  await mkdir(sub, { recursive: true });
  await mkdir(storage);
  async function put(path: string, data: string | Buffer) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
    return path;
  }
  async function session(name: string, fields: Record<string, unknown> = {}, dir = storage) {
    const header = {
      type: "session",
      id: name,
      version: 3,
      timestamp: "2025-01-01T00:00:00Z",
      cwd: root,
      ...fields,
    };
    return put(join(dir, `${name}.jsonl`), `${JSON.stringify(header)}\ninvalid body\n`);
  }
  return { base, root, sub, storage, session, put };
}

test("identity is the exact canonical cwd, stable across replacement at that path", async (t) => {
  const { base, root, sub, put } = await setup(t);
  const alias = join(base, "alias");
  await symlink(root, alias);
  const expected = { root, identity: createHash("sha256").update(root).digest("hex") };
  assert.deepEqual(await identify(alias), expected);
  assert.notEqual((await identify(sub)).identity, expected.identity);
  await rename(root, join(base, "old"));
  await mkdir(root);
  assert.deepEqual(await identify(root), expected);
  await assert.rejects(identify(await put(join(root, "file"), "text")));
  await assert.rejects(identify(""));
});

test("only exact cwd and closed, unique fork chains; no chronology or message inference", async (t) => {
  const { base, root, sub, storage, session } = await setup(t);
  const alias = join(base, "alias");
  await symlink(root, alias);
  const parent = await session("z", { timestamp: "2030-01-01T00:00:00Z" });
  const child = await session("a", { parentSession: parent });
  const grandchild = await session("b", { parentSession: child });
  const outside = await session("elsewhere", { cwd: base });
  const fork = await session("fork", { parentSession: outside });
  await session("clone", { parentSession: fork });
  await session("missing", { parentSession: join(storage, "deleted.jsonl") });
  const dup = await session("duplicateA", { id: "duplicate" });
  await session("duplicateB", { id: "duplicate", cwd: sub });
  await session("ambiguous", { parentSession: dup });
  const active = await session("active");
  await session("currentFork", { parentSession: active });
  await session("alias", { cwd: alias });
  await session("sub", { cwd: sub });
  await session("escape", { cwd: `${sub}/..` });
  await session("relative", { parentSession: "z.jsonl" });
  await session("noncanonical", { parentSession: `${storage}/./z.jsonl` });
  const cycle = await session("cycle", { parentSession: join(storage, "other.jsonl") });
  await session("other", { parentSession: cycle });
  await session("cycleChild", { parentSession: cycle });
  const result = await discover(alias, storage, "active", signal);
  assert.deepEqual(await identify(root), { root: result.root, identity: result.identity });
  assert.deepEqual(result.sessions, [
    { id: "z", path: parent },
    { id: "a", path: child, parent: "z" },
    { id: "b", path: grandchild, parent: "a" },
  ]);
  assert.equal(result.skipped, 17);
});

test("only the supplied flat directory; no parent, sibling or nested storage search", async (t) => {
  const { base, root, sub, storage, session } = await setup(t);
  const bucket = join(storage, "--project-sub--");
  const here = await session("here", { cwd: sub }, bucket);
  await session("parent", { cwd: root }, bucket);
  await session("collision", { cwd: join(base, "project-sub") }, bucket);
  await session("outside", { cwd: sub, id: "here" });
  const sibling = await session("sibling", { cwd: sub }, join(storage, "--project--"));
  await session("fork", { cwd: sub, parentSession: sibling }, bucket);
  await session("nested", { cwd: sub }, join(bucket, "nested"));
  const result = await discover(sub, bucket, "active", signal);
  assert.deepEqual(result.sessions, [{ id: "here", path: here }]);
  assert.equal(result.skipped, 3);
  const alias = join(base, "alias");
  await symlink(bucket, alias);
  for (const dir of [alias, "", join(base, "absent")])
    assert.deepEqual((await discover(sub, dir, "active", signal)).sessions, []);
  assert.deepEqual((await discover(sub, bucket, "", signal)).sessions, []);
});

test("malformed, unsupported, oversized and linked session sources fail closed", async (t) => {
  const { base, root, storage, session, put } = await setup(t);
  const bad = [
    { id: undefined },
    { id: "x".repeat(129) },
    { id: "../other" },
    { version: 2 },
    { timestamp: null },
    { type: "message" },
    { parentSession: 42 },
    { cwd: undefined },
  ];
  for (const [i, fields] of bad.entries()) await session(`bad${i}`, fields);
  await session("oversize", { extra: "a".repeat(16384) });
  await put(join(storage, "broken.jsonl"), "{\n");
  await symlink(await session("outside", {}, base), join(storage, "linked.jsonl"));
  await link(await session("hard"), join(base, "hard.jsonl"));
  const result = await discover(root, storage, "active", signal);
  assert.deepEqual(result.sessions, []);
  assert.equal(result.skipped, bad.length + 4);
});

test("only named root files and documentation/artifact trees, with identical read policy", async (t) => {
  const { root, storage, put } = await setup(t);
  const text = `${"a".repeat(32767)}🌍`;
  const docs = [
    ".pi/SYSTEM.md",
    "AGENTS.md",
    "README",
    "artifacts/results.csv",
    "docs/overview.txt",
    "docs/adr/01.rst",
    "knowledge/design.md",
    "ledger.tsv",
  ].sort();
  for (const path of docs) await put(join(root, path), text);
  const bad = [
    "src/file.md",
    "private.md",
    "test/exports/README.md",
    "local-notes.md",
    "docs/credentials.md",
    "random.md",
    "scratch/docs/readme.md",
    "sub/adr/01.rst",
    "docs/.env.md",
    "docs/.pi/SYSTEM.md",
    ".pi/other.md",
    "docs/vendor/x.md",
    "docs/fixtures/x.md",
    "docs/exports/x.md",
    "artifacts/all.csv",
    "docs/package/README.md",
    "knowledge/app/docs/other.md",
  ];
  for (const path of bad) await put(join(root, path), "not docs");
  await put(join(root, "docs/package/package.json"), "{}");
  await put(join(root, "knowledge/app/pyproject.toml"), "");
  await put(join(root, "package.json"), "{}");
  assert.deepEqual((await discover(root, storage, "active", signal)).documents, docs);
  for (const path of docs) assert.equal(await readDocument(root, path, signal), text);
  for (const path of bad) await assert.rejects(readDocument(root, path, signal), path);
  await put(join(root, "docs/go.mod"), "");
  await assert.rejects(readDocument(root, "docs/overview.txt", signal));
});

test("no traversal, ambiguous paths, linked files/directories, or session storage as documents", async (t) => {
  const { root, base, put } = await setup(t);
  const storage = join(root, "docs/history");
  await put(join(storage, "file.md"), "no");
  const other = await put(join(base, "outside.md"), "outside");
  await symlink(other, join(root, "docs/link.md"));
  await link(other, join(root, "docs/hard.md"));
  await symlink(base, join(root, "docs/away"));
  const name = await put(join(root, "AGENTS.md"), "yes");
  assert.deepEqual((await discover(root, storage, "active", signal)).documents, ["AGENTS.md"]);
  await rm(name);
  await symlink(other, name);
  for (const path of [
    "AGENTS.md",
    "docs/link.md",
    "docs/hard.md",
    "../outside.md",
    other,
    "docs/away/outside.md",
    "docs/../AGENTS.md",
    "docs//history/file.md",
    "docs\\history/file.md",
  ])
    await assert.rejects(readDocument(root, path, signal));
});

test("cancellation, binary and oversized files", async (t) => {
  const { root, storage, put } = await setup(t);
  await put(join(root, "docs/too-big.md"), Buffer.alloc(1024 * 1024 + 1));
  await put(join(root, "docs/invalid.md"), Buffer.from([0xff]));
  await put(join(root, "docs/binary.md"), "a\0b");
  const result = await discover(root, storage, "active", signal);
  assert.deepEqual(result.documents, ["docs/binary.md", "docs/invalid.md"]);
  for (const path of ["too-big.md", "invalid.md", "binary.md"])
    await assert.rejects(readDocument(root, `docs/${path}`, signal));
  await assert.rejects(discover(root, storage, "active", AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(readDocument(root, "docs/binary.md", AbortSignal.abort()), { name: "AbortError" });
});
