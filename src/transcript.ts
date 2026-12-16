import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { hash, idSchema } from "./source.js";

const known = new Set([
  "message",
  "compaction",
  "context_edit",
  "custom",
  "custom_message",
  "usage",
  "thinking_level_change",
  "model_change",
  "label",
  "session_info",
  "branch_summary",
]);
export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw Error("invalid input");
}
// Recheck immutable bytes without parsing unrelated JSONL bodies again.
export async function sessionDigest(path: string, signal: AbortSignal) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, {
    signal,
    flags: (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) as unknown as string,
  }))
    digest.update(chunk);
  return digest.digest("hex");
}
export async function* entries(
  path: string,
  digest = createHash("sha256"),
  expectedId?: string,
  signal?: AbortSignal,
) {
  const stream = createReadStream(path, {
    signal,
    flags: (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) as unknown as string,
  });
  stream.on("data", (chunk) => digest.update(chunk));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let header = false;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (!header) {
        requireValid(e.type === "session" && e.version === 3 && typeof e.id === "string");
        requireValid(!expectedId || e.id === expectedId);
        header = true;
        continue;
      }
      idSchema.parse(e.id);
      idSchema.nullable().parse(e.parentId);
      requireValid(typeof e.type === "string" && e.type !== "session");
      if (e.type === "compaction") requireValid(typeof e.summary === "string");
      if (e.type === "message") requireValid(typeof e.message?.role === "string");
      if (e.type === "context_edit")
        requireValid(e.replacement === null || e.replacement?.content !== undefined);
      yield { e, stamp: hash(line) };
    }
    requireValid(header);
  } finally {
    lines.close();
    stream.destroy();
  }
}
export async function analyze(path: string, expectedId?: string, signal?: AbortSignal) {
  const digest = createHash("sha256");
  const index = new Map<string, { parent: string | null; stamp: string; target?: string }>();
  let last: string | null = null,
    unknown = 0,
    branches = 0,
    hook = 0,
    edits = 0,
    pending = 0;
  const sizes: number[] = [],
    post: (number | null)[] = [];
  for await (const { e, stamp } of entries(path, digest, expectedId, signal)) {
    requireValid(!index.has(e.id) && (e.parentId === null || index.has(e.parentId)));
    index.set(e.id, {
      parent: e.parentId,
      stamp,
      target: e.type === "context_edit" ? idSchema.parse(e.targetId) : undefined,
    });
    if (last !== e.parentId) branches++;
    last = e.id;
    if (!known.has(e.type)) unknown++;
    if (e.type === "context_edit") edits++;
    if (e.type === "compaction") {
      if (e.fromHook) hook++;
      sizes.push(Array.from(e.summary).length);
      post.push(null);
    }
    const m = e.message;
    if (
      e.type === "message" &&
      m.role === "assistant" &&
      ["stop", "length", "toolUse"].includes(m.stopReason) &&
      pending < post.length
    ) {
      const u = m.usage,
        parts = [u?.input, u?.cacheRead ?? 0, u?.cacheWrite ?? 0];
      const n = parts.every((v) => Number.isSafeInteger(v) && v >= 0) ? parts[0] + parts[1] + parts[2] : null;
      while (pending < post.length) post[pending++] = n;
    }
  }
  const first = sizes[0] ?? null,
    end = sizes.at(-1) ?? null;
  return {
    index,
    last,
    report: {
      sha256: digest.digest("hex"),
      entries: index.size + 1,
      branches,
      unknown,
      edits,
      compactions: sizes.length,
      hook,
      summaryChars: [first, end],
      growth: first && end !== null ? Number((end / first).toFixed(2)) : null,
      postInput: [post[0] ?? null, post.at(-1) ?? null],
      missingPost: post.filter((v) => v === null).length,
    },
  };
}

export function ancestry(input: Awaited<ReturnType<typeof analyze>>, requested?: string) {
  const selected = new Set<string>();
  const leaf = requested ?? input.last;
  requireValid(leaf && input.index.has(leaf));
  for (let p: string | null = leaf; p; p = input.index.get(p)!.parent) selected.add(p);

  return { selected, leaf };
}
