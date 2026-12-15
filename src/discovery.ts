import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CURRENT_SESSION_VERSION, parseSessionEntries } from "@earendil-works/pi-coding-agent";

const maxDocument = 1024 * 1024;
const maxDepth = 16;
const unsafe = () => new Error("Unsafe or ambiguous import scope");

async function info(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function identify(cwd: string): Promise<{ root: string; identity: string }> {
  if (!cwd.trim()) throw unsafe();
  const root = await realpath(cwd);
  if (root === dirname(root) || root === homedir() || !(await lstat(root)).isDirectory()) throw unsafe();
  return { root, identity: createHash("sha256").update(root).digest("hex") };
}

const tree =
  /^(?:docs?|documentation|knowledge|notes|adr|wiki|instructions|decisions|memory|artifacts|experiments|benchmarks|results|ledgers)$/i;
const manifests = [
  "package.json",
  "pyproject.toml",
  "setup.py",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "CMakeLists.txt",
  "deno.json",
  "deno.jsonc",
  "Gemfile",
];
const sessionId = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
function allowed(part: string) {
  return (
    !!part &&
    !/[\\:\p{Cc}\uFFFD]/u.test(part) &&
    !/[. ]$/.test(part) &&
    (!part.startsWith(".") || part === ".pi") &&
    !/^(node_modules|vendor|target|dist|build|coverage|out|tmp|temp|cache|generated|venv|__pycache__|src|packages|projects|subprojects|examples?|tests?)$/i.test(
      part,
    ) &&
    !/(?:^|[^a-z0-9])(?:fixtures?|exports?|sessions?|transcripts?|dumps?|backups?|local|private|secrets?|credentials?|passwords?|tokens?|api[ _-]?keys?|keys?|env|sensitive)(?:[^a-z0-9]|$)/i.test(
      part,
    )
  );
}
function directory(parts: string[]) {
  if (parts.length === 1 && parts[0] === ".pi") return true;
  return tree.test(parts[0]) && parts.every((part) => !part.startsWith(".") && allowed(part));
}
function artifact(parts: string[]) {
  const name = parts[parts.length - 1];
  if (!allowed(name)) return false;
  if (parts.length > 1) {
    if (!directory(parts.slice(0, -1))) return false;
    if (parts[0] === ".pi") return /^(?:APPEND_)?SYSTEM\.md$/.test(name);
    if (/\.(?:md|markdown|mdown|rst|adoc|asciidoc|org|mdc|txt)$/i.test(name)) return true;
  }
  return (
    /^(?:ledger|experiments|results|decisions|knowledge|memory|benchmarks)\.(?:csv|tsv|txt)$/i.test(name) ||
    /^(?:readme|agents|claude|instructions|architecture|decisions|notes|memory|knowledge|contributing|changelog|roadmap|todo)(?:\.(?:md|markdown|mdown|rst|adoc|asciidoc|org|mdc|txt))?$/i.test(
      name,
    )
  );
}

// Recheck after open. Never follow a symlink, block on a FIFO or accept a hardlinked file.
async function regular(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || (await realpath(path)) !== path) throw unsafe();
  return stat;
}
async function checkedOpen(path: string) {
  const before = await regular(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const after = await file.stat();
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino)
      throw unsafe();
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readDocument(root: string, path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const parts = path.split("/");
  if (parts.length > maxDepth || path.length > 1024 || !artifact(parts)) throw unsafe();
  if ((await identify(root)).root !== root) throw unsafe();
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir) throw unsafe();
    for (const marker of manifests) {
      signal.throwIfAborted();
      if (await info(join(dir, marker))) throw unsafe();
    }
  }
  const file = await checkedOpen(join(root, path));
  try {
    const start = await file.stat({ bigint: true });
    if (start.size > maxDocument) throw unsafe();
    const buffer = Buffer.allocUnsafe(32 * 1024);
    const decoder = new TextDecoder("utf8", { fatal: true });
    let size = 0,
      text = "";
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > maxDocument) throw unsafe();
      text += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
    }
    text += decoder.decode();
    if (
      text.includes("\0") ||
      BigInt(size) !== start.size ||
      (await file.stat({ bigint: true })).ctimeNs !== start.ctimeNs
    )
      throw unsafe();
    return text;
  } finally {
    await file.close();
  }
}

// SessionManager.list builds message previews for *all* files before filtering cwd.
// Parse the header alone with Pi, without opening/migrating a SessionManager.
async function header(path: string, signal: AbortSignal) {
  const file = await checkedOpen(path);
  try {
    const bytes = Buffer.allocUnsafe(16384);
    for (let pos = 0; pos < bytes.length; ) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, pos, Math.min(512, bytes.length - pos));
      const end = bytes.subarray(pos, pos + bytesRead).indexOf(10);
      if (end >= 0 || !bytesRead) {
        const line = new TextDecoder("utf8", { fatal: true }).decode(
          bytes.subarray(0, pos + Math.max(0, end)),
        );
        const [entry] = parseSessionEntries(line);
        if (
          entry?.type !== "session" ||
          typeof entry.id !== "string" ||
          entry.id.length > 128 ||
          !sessionId.test(entry.id)
        )
          throw unsafe();
        return entry;
      }
      pos += bytesRead;
    }
    throw unsafe();
  } finally {
    await file.close();
  }
}

type Session = { id: string; path: string; parent?: string };

// Follow only children reachable from valid roots. Missing parents, cycles,
// ambiguous IDs and all their descendants therefore remain unreachable.
function lineage(candidates: Session[], duplicates: Set<string>) {
  const children = new Map<string, Session[]>();
  const result: Session[] = [];
  for (const item of candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (duplicates.has(item.id)) continue;
    if (item.parent === undefined) {
      result.push({ id: item.id, path: item.path });
      continue;
    }
    const siblings = children.get(item.parent) ?? [];
    siblings.push(item);
    children.set(item.parent, siblings);
  }
  for (let i = 0; i < result.length; i++) {
    const parent = result[i];
    for (const { path, id } of children.get(parent.path) ?? []) result.push({ id, path, parent: parent.id });
  }
  return result;
}

export async function discover(cwd: string, sessionDir: string, currentId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const { root, identity } = await identify(cwd);
  const storage = isAbsolute(sessionDir) && resolve(sessionDir) === sessionDir ? sessionDir : undefined;
  const documents: string[] = [];
  let skipped = 0,
    remaining = 25000;
  async function scan(prefix: string[]) {
    signal.throwIfAborted();
    const dir = join(root, ...prefix);
    if (dir === storage) return;
    if ((await realpath(dir)) !== dir) throw unsafe();
    // Decide whether this tree is a separate project before considering any children.
    const children: string[][] = [],
      files: string[] = [];
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (--remaining < 0) throw new Error("Project discovery limit exceeded");
      if (prefix.length && manifests.includes(entry.name)) return;
      const parts = [...prefix, entry.name];
      const path = parts.join("/");
      if (path.length > 1024) continue;
      if (entry.isDirectory() && parts.length < maxDepth && directory(parts)) children.push(parts);
      else if (entry.isFile() && artifact(parts)) files.push(path);
    }
    for (const path of files) {
      signal.throwIfAborted();
      const stat = await regular(join(root, path)).catch(() => undefined);
      if (stat && stat.size <= maxDocument) documents.push(path);
      else skipped++;
    }
    for (const child of children) await scan(child);
  }
  await scan([]);
  documents.sort();
  const candidates: Session[] = [];
  const seen = new Set<string>(),
    duplicates = new Set([currentId]);
  let count = 0;
  if (storage && currentId.length <= 128 && sessionId.test(currentId)) {
    const stat = await info(storage);
    if (stat && (!stat.isDirectory() || (await realpath(storage)) !== storage)) {
      skipped++;
    } else if (stat) {
      let budget = 10000;
      for await (const file of await opendir(storage)) {
        signal.throwIfAborted();
        if (--budget < 0) throw new Error("Session discovery limit exceeded");
        if (!file.name.endsWith(".jsonl")) continue;
        count++;
        if (!file.isFile() || file.name.includes("\uFFFD")) continue;
        const path = join(storage, file.name);
        const entry = await header(path, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (!entry) continue;
        const { id, cwd: origin, parentSession } = entry;
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
        if (
          entry.version !== CURRENT_SESSION_VERSION ||
          origin !== root ||
          typeof entry.timestamp !== "string" ||
          !Number.isFinite(Date.parse(entry.timestamp)) ||
          (parentSession !== undefined && typeof parentSession !== "string")
        )
          continue;
        candidates.push({ id, path, parent: parentSession });
      }
    }
  }
  signal.throwIfAborted();
  const sessions = lineage(candidates, duplicates);
  return { root, identity, sessions, documents, skipped: skipped + count - sessions.length };
}
