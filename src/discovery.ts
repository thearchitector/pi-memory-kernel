import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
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

export interface ImportSelection {
  paths?: readonly string[];
  manifest?: string;
}
// Whitespace separates arguments outside quotes. No shell, glob or environment expansion.
export function parseImport(args: string): ImportSelection {
  if (args.length > 8192) throw unsafe();
  const paths: string[] = [];
  const tokens = /\s*(?:"([^"]*)"|'([^']*)'|([^\s'"]+))(?=\s|$)/gy;
  const text = args.trim();
  while (tokens.lastIndex < text.length) {
    const match = tokens.exec(text);
    if (!match) throw unsafe();
    paths.push(match[1] ?? match[2] ?? match[3]);
  }
  if (paths[0] === "--manifest") {
    if (paths.length !== 2 || paths[1].endsWith("/")) throw unsafe();
    return { manifest: normalizePath(paths[1]) };
  }
  return { paths: normalize(paths) };
}

function normalizePath(input: string) {
  const path = input.replace(/^\.\//, "").replace(/\/$/, "");
  const parts = path.split("/");
  if (!path || path.length > 1024 || path.startsWith("-") || parts.length > maxDepth || !parts.every(allowed))
    throw unsafe();
  return path;
}
function normalize(paths: readonly string[]) {
  if (paths.length > 32) throw unsafe();
  return [...new Set(paths.map(normalizePath))].sort();
}

// Report a line number without copying a potentially sensitive path into the UI.
export class ManifestError extends Error {
  constructor(line: number) {
    super(`PMK cannot import manifest line ${line}. Check the project-relative file, directory or glob.`);
  }
}

type Selector = { base: string; directory: boolean; glob?: string[] };
const magic = /[*?[]/;
function selector(input: string): Selector {
  if (!magic.test(input)) return { base: normalizePath(input), directory: input.endsWith("/") };
  const parts = input.replace(/^\.\//, "").split("/");
  const start = parts.findIndex((part) => magic.test(part));
  const glob = parts.slice(start);
  // Only simple segment wildcards, character classes and one recursive **.
  // Never hand brace expansion, extglobs or negation to the matcher.
  if (
    input.length > 1024 ||
    parts.length > maxDepth ||
    parts.some((part) => !part || part === "." || part === "..") ||
    glob.some(
      (part) =>
        part.startsWith(".") ||
        part.startsWith("!") ||
        /[\\:{}\p{Cc}\p{Cf}]|[?*+@!]\(/u.test(part) ||
        (part !== "**" && part.includes("**")) ||
        /[[\]]/.test(part.replace(/\[[^[\]]+\]/g, "")) ||
        (part.match(/\*/g)?.length ?? 0) > 4,
    ) ||
    glob.filter((part) => part === "**").length > 1
  )
    throw unsafe();
  return { base: start ? normalizePath(parts.slice(0, start).join("/")) : "", directory: true, glob };
}

// Hidden descendants do not become part of an ancestor's scope by implication.
export function selected(path: string, roots: readonly string[]) {
  return roots.some(
    (root) => path === root || (path.startsWith(`${root}/`) && !path.slice(root.length).includes("/.")),
  );
}
const projectMarkers = [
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
    part === part.trim() &&
    part.isWellFormed() &&
    !/[\\:*?[\]\p{Cc}\p{Cf}\uFFFD]/u.test(part) &&
    !part.endsWith(".") &&
    !/^(?:\.git|\.ssh|\.aws|\.gnupg|\.kube|\.config|\.npm|\.venv|\.cache|node_modules|vendor|target|dist|build|coverage|out|tmp|temp|cache|generated|venv|__pycache__)$/i.test(
      part,
    ) &&
    !/(?:^|[^a-z0-9])(?:fixtures?|exports?|sessions?|transcripts?|dumps?|backups?|local|private|secrets?|credentials?|passwords?|tokens?|api[ _-]?keys?|keys?|env|sensitive|auth|id_rsa)(?:[^a-z0-9]|$)/i.test(
      part,
    )
  );
}
function safeFile(name: string) {
  return !name.startsWith(".") && !/^(?:settings|models|pmk)\.json$/i.test(name);
}

async function directorySafe(dir: string, signal: AbortSignal) {
  if (!(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir) throw unsafe();
  for (const marker of projectMarkers) {
    signal.throwIfAborted();
    if (await info(join(dir, marker))) return false;
  }
  return true;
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

export async function readDocument(
  root: string,
  path: string,
  signal: AbortSignal,
  roots: readonly string[] = [path],
  explicit = roots.includes(path),
): Promise<string | undefined> {
  signal.throwIfAborted();
  const parts = path.split("/");
  if (normalizePath(path) !== path || !safeFile(parts.at(-1)!) || !selected(path, roots)) throw unsafe();
  // Mixed directories may contain non-text files. A named file must qualify.
  const skip = () => {
    if (explicit) throw unsafe();
    return undefined;
  };
  if ((await identify(root)).root !== root) throw unsafe();
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!(await directorySafe(dir, signal))) throw unsafe();
  }
  const file = await checkedOpen(join(root, path));
  try {
    const start = await file.stat({ bigint: true });
    if (start.size > maxDocument) throw unsafe();
    const buffer = Buffer.allocUnsafe(Number(start.size));
    for (let offset = 0; offset < buffer.length; ) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, offset, Math.min(32768, buffer.length - offset));
      if (!bytesRead) throw unsafe();
      offset += bytesRead;
    }
    signal.throwIfAborted();
    const end = await file.stat({ bigint: true });
    if (end.size !== start.size || end.ctimeNs !== start.ctimeNs) throw unsafe();
    if (buffer.includes(0) || !isUtf8(buffer)) return skip();
    const text = buffer.toString("utf8");
    // A copied Pi history is not a document. Do not bypass lineage or edit checks.
    const first = text.trimStart().split("\n", 1)[0];
    if (first?.startsWith("{")) {
      let header: { type?: unknown } | undefined;
      try {
        header = JSON.parse(first);
      } catch {
        // Most plain text and pretty-printed JSON have no JSONL header.
      }
      if (header?.type === "session") return skip();
    }
    return text;
  } finally {
    await file.close();
  }
}

// SessionManager.list builds message previews for *all* files before filtering cwd.
// Parse the header alone with Pi, without opening a SessionManager.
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

export async function discover(
  cwd: string,
  sessionDir: string,
  currentId: string,
  signal: AbortSignal,
  paths: readonly string[] = [],
  {
    protectedDirs = [],
    manifest,
    expectedDigest,
  }: { protectedDirs?: readonly string[]; manifest?: string; expectedDigest?: string } = {},
) {
  signal.throwIfAborted();
  const { root, identity } = await identify(cwd);
  const storage = isAbsolute(sessionDir) && resolve(sessionDir) === sessionDir ? sessionDir : undefined;
  const roots = normalize(paths);
  let skipped = 0;
  const documents: string[] = [];
  if (roots.length || manifest !== undefined) {
    const blocked = await Promise.all(
      [...protectedDirs, ...(sessionDir ? [sessionDir] : [])].map(async (p) =>
        (await info(p)) ? realpath(p) : resolve(p),
      ),
    );
    const reserved = (dir: string) => blocked.some((b) => dir === b || dir.startsWith(`${b}/`));
    const matches = new Map<string, { line: number; explicit: boolean }>();
    let duplicates = 0;
    const visited = new Set<string>();
    async function expand(rule: Selector, line: number) {
      const { base, glob } = rule;
      if (base === manifest) throw unsafe();
      let dir = root;
      for (const part of base.split("/").slice(0, -1)) {
        dir = join(dir, part);
        if (reserved(dir) || !(await directorySafe(dir, signal))) throw unsafe();
      }
      const recursive = glob?.indexOf("**") ?? -1;
      async function scan(path: string, depth: number) {
        signal.throwIfAborted();
        const file = join(root, path),
          explicit = depth === 0;
        const reject = () => {
          if (explicit) throw unsafe();
          skipped++;
        };
        if (reserved(file) || path === manifest) return reject();
        const stat = await lstat(file);
        if (!stat.isDirectory()) {
          if (
            (explicit && rule.directory) ||
            !stat.isFile() ||
            !safeFile(path.split("/").at(-1)!) ||
            stat.size > maxDocument ||
            stat.nlink !== 1 ||
            (await realpath(file)) !== file
          )
            return reject();
          const prior = matches.get(path);
          if (prior) duplicates++;
          if (!prior || explicit) matches.set(path, { line, explicit });
          return;
        }
        if (path && (path.split("/").includes(".pi") || !(await directorySafe(file, signal))))
          return reject();
        if (!glob) {
          if (visited.has(path)) return;
          visited.add(path);
        }
        const deep = recursive >= 0 && depth >= recursive;
        const part = glob?.[depth];
        const expectDirectory = !!glob && depth + 1 < glob.length;
        // A literal suffix after a wildcard is a direct lookup, not a scan
        // of every artifact beside it (e.g. runs/*/conclusion.md).
        if (part && !deep && !magic.test(part)) {
          const child = path ? `${path}/${part}` : part;
          if (!allowed(part) || child.length > 1024 || reserved(join(root, child))) return;
          const hit = await info(join(root, child));
          if (hit && hit.isDirectory() === expectDirectory) await scan(child, depth + 1);
          return;
        }
        for await (const item of await opendir(file)) {
          signal.throwIfAborted();
          const child = path ? `${path}/${item.name}` : item.name;
          if (
            item.name.startsWith(".") ||
            !allowed(item.name) ||
            child.length > 1024 ||
            child.split("/").length > maxDepth
          ) {
            skipped++;
            continue;
          }
          if (glob) {
            if (deep) {
              const relative = base ? child.slice(base.length + 1) : child;
              if (!item.isDirectory() && !posix.matchesGlob(relative, glob.join("/"))) continue;
            } else if (!part || item.isDirectory() !== expectDirectory || !posix.matchesGlob(item.name, part))
              continue;
          }
          await scan(child, depth + 1);
        }
      }
      await scan(base, 0);
    }
    let list: { path: string; digest: string; duplicates: number } | undefined;
    if (manifest !== undefined) {
      if (roots.length || reserved(join(root, manifest))) throw unsafe();
      const raw = await readDocument(root, manifest, signal);
      if (!raw) throw unsafe();
      const digest = createHash("sha256").update(raw).digest("hex");
      if (expectedDigest !== undefined && digest !== expectedDigest) throw unsafe();
      const lines = raw
        .replace(/^\uFEFF/, "")
        .replace(/\r?\n$/, "")
        .split(/\r?\n/, 25001);
      if (lines.length > 25000) throw unsafe();
      const seen = new Set<string>();
      for (const [index, name] of lines.entries()) {
        if (!name) continue;
        try {
          const rule = selector(name);
          const key = JSON.stringify(rule);
          if (seen.has(key)) {
            duplicates++;
            continue;
          }
          seen.add(key);
          await expand(rule, index + 1);
        } catch {
          signal.throwIfAborted();
          throw new ManifestError(index + 1);
        }
      }
      if (!seen.size) throw unsafe();
      roots.push(manifest);
      list = { path: manifest, digest, duplicates };
    } else {
      for (const path of roots) await expand({ base: path, directory: false }, 0);
    }
    return {
      root,
      identity,
      roots,
      sessions: [] as Session[],
      documents: [...matches.keys()].sort(),
      skipped,
      entries: list ? matches : undefined,
      manifest: list,
    };
  }
  // Bare command: inspect only Pi's supplied session directory, never the project tree.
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
  return { root, identity, roots, sessions, documents, skipped: skipped + count - sessions.length };
}
