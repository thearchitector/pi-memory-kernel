import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { discover, identify, parseImport, readDocument } from "../src/discovery.js";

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

test("bare discovery ignores the entire project, paths select only explicit files and trees", async (t) => {
  const { root, storage, put, session } = await setup(t);
  await session("past");
  const text = `${"a".repeat(32767)}🌍`;
  const docs = [
    ".research/notes.md",
    ".research/readings.json",
    ".research/data.jsonl",
    ".research/table.csv",
    ".research/notes/grid.tsv",
    ".research/protocol.yaml",
    ".research/observations",
    ".research/paper.tex",
    ".research/config.ts",
    ".research/data.bin",
    "AGENTS.md",
    "odd folder/design.rst",
  ].sort();
  for (const path of docs) await put(join(root, path), text);
  for (const path of [
    "README.md",
    "docs/overview.md",
    ".research/.hidden/notes.md",
    ".research/.env",
    ".research/settings.json",
    ".research/node_modules/output.md",
    ".research/secret.txt",
    ".research/nested/README.md",
  ])
    await put(join(root, path), "not selected");
  await put(join(root, ".research/nested/package.json"), "{}");
  const bare = await discover(root, storage, "live", signal);
  assert.deepEqual(bare.documents, []);
  assert.equal(bare.sessions.length, 1);
  const { paths } = parseImport(`./.research/ AGENTS.md '.research/notes.md' "odd folder" AGENTS.md`);
  const selected = await discover(root, storage, "live", signal, paths);
  assert.deepEqual(selected.sessions, []);
  assert.deepEqual(selected.documents, docs);
  for (const path of docs) assert.equal(await readDocument(root, path, signal, paths), text);
  await assert.rejects(readDocument(root, "README.md", signal, paths));
  await assert.rejects(readDocument(root, ".research/.hidden/notes.md", signal, paths));
  assert.deepEqual((await discover(root, storage, "live", signal, [".research/.hidden"])).documents, [
    ".research/.hidden/notes.md",
  ]);
  await put(join(root, ".research/go.mod"), "");
  await assert.rejects(readDocument(root, ".research/notes.md", signal, paths));
});
test("invalid paths do not broaden selection or turn into a session import", async (t) => {
  const { root, storage, put } = await setup(t);
  assert.deepEqual(parseImport(" "), { paths: [] });
  assert.deepEqual(parseImport('--manifest "my list.txt"'), { manifest: "my list.txt" });
  for (const arg of [
    ".",
    "..",
    "/tmp",
    "*.txt",
    "--all",
    "docs/../tmp",
    "docs//other",
    "''",
    '"unfinished',
    '"a"b',
    ".git",
    ".ssh/id_rsa",
    "a\\b",
    "secrets.md",
    "--manifest",
    '--manifest ""',
    "--manifest ../list",
    "--manifest list extra",
    "docs --manifest list",
    "--manifest list/",
    "--manifest --manifest",
  ])
    assert.throws(() => parseImport(arg), arg);
  await put(join(root, "receipts/data.jsonl"), `${JSON.stringify({ type: "session", version: 3 })}\n`);
  await assert.rejects(readDocument(root, "receipts/data.jsonl", signal));
  await assert.rejects(discover(root, storage, "live", signal, ["missing"]));
  await assert.rejects(
    discover(root, storage, "live", signal, ["receipts"], { protectedDirs: [join(root, "receipts")] }),
  );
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
  assert.deepEqual((await discover(root, storage, "active", signal, ["AGENTS.md", "docs"])).documents, [
    "AGENTS.md",
  ]);
  for (const path of ["docs/history", "docs/history/file.md", "docs/away", "docs/link.md", "docs/hard.md"])
    await assert.rejects(discover(root, storage, "active", signal, [path]));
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

test("broad manifest selectors exclude their own list, hidden trees, nested projects, links and storage", async (t) => {
  const { root, base, put } = await setup(t);
  const storage = join(root, "select/history");
  for (const path of [
    "select/kept.md",
    "select/child/kept.md",
    "select/.hidden/other.md",
    "select/history/other.md",
    "select/agent/other.md",
    "select/nested/other.md",
  ])
    await put(join(root, path), "text");
  await put(join(root, "select/nested/package.json"), "{}");
  const outside = await put(join(base, "outside.md"), "outside");
  await symlink(outside, join(root, "select/alias.md"));
  await symlink(base, join(root, "select/other"));
  const manifest = "select/list.md";
  for (const line of ["select", "select/", "select/**/*.md"]) {
    await put(join(root, manifest), line);
    const scope = await discover(root, storage, "active", signal, [], {
      manifest,
      protectedDirs: [join(root, "select/agent")],
    });
    assert.deepEqual(scope.documents, ["select/child/kept.md", "select/kept.md"], line);
    assert.deepEqual(scope.sessions, []);
  }
});

test("cancellation, binary and oversized files", async (t) => {
  const { root, storage, put } = await setup(t);
  await put(join(root, "docs/too-big.md"), Buffer.alloc(1024 * 1024 + 1));
  await put(join(root, "docs/invalid.md"), Buffer.from([0xff]));
  await put(join(root, "docs/binary.md"), "a\0b");
  const result = await discover(root, storage, "active", signal, ["docs"]);
  assert.deepEqual(result.documents, ["docs/binary.md", "docs/invalid.md"]);
  for (const path of ["too-big.md", "invalid.md", "binary.md"])
    await assert.rejects(readDocument(root, `docs/${path}`, signal));
  await assert.rejects(discover(root, storage, "active", AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(readDocument(root, "docs/binary.md", AbortSignal.abort()), { name: "AbortError" });
});
