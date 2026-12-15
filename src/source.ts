import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";
export const idSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const cost = (s: string) => Buffer.byteLength(s, "utf8");
export const short = (s: string, n: number) =>
  Array.from(s.slice(0, n))
    .slice(0, n)
    .join("")
    .replace(/[\uD800-\uDBFF]$/u, "");
export type Origin = {
  session: string;
  entry: string;
  family: string;
  path?: string;
  fileHash?: string;
  rootEvent?: string;
};
export type Source = {
  origin?: Origin;
  id: string;
  parentId: string | null;
  role: string;
  text: string;
  target?: string;
  checkpoint?: { key: string; kept: string; digest: string };
  time?: string;
};
function visible(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) =>
      b.type === "text"
        ? b.text
        : b.type === "toolCall" && b.name !== "pmk_recall"
          ? JSON.stringify([b.name, b.arguments])
          : b.type === "image"
            ? "[image omitted]"
            : "",
    )
    .filter(Boolean)
    .join("\n");
}
export function clean(s: string, c: Config) {
  if (c.exclude.some((t) => s.includes(t))) return "[excluded]";
  return s
    .replace(
      /(?:Bearer\s+|sk-|gh[pousr]_|AKIA)[\w./+=-]{8,}|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
      "[redacted]",
    )
    .replaceAll("\0", "\\0")
    .toWellFormed();
}
export function toSource(e: any, c: Config): Source {
  const src: Source = {
    id: idSchema.parse(e.id),
    parentId: idSchema.nullable().parse(e.parentId),
    time: e.timestamp,
    role: "meta",
    text: "",
  };
  const m = e.message;
  if (
    e.type === "message" &&
    m &&
    !m.excludeFromContext &&
    m.toolName !== "pmk_recall" &&
    ["user", "assistant", "toolResult", "bashExecution"].includes(m.role)
  ) {
    src.role = m.role;
    src.text = clean(
      (m.role === "bashExecution" ? `${m.command}\n${m.output}` : visible(m.content)) +
        (m.truncated || m.details?.truncation?.truncated ? "\n[truncated upstream]" : ""),
      c,
    );
  } else if (e.type === "custom_message" && !String(e.customType).startsWith("pmk")) {
    src.role = "custom";
    src.text = clean(visible(e.content), c);
  } else if (e.type === "context_edit") {
    src.target = idSchema.parse(e.targetId);
    src.role = "edit";
    src.text = clean(visible(e.replacement?.content ?? e.replacement), c);
  } else if (e.type === "compaction") {
    src.role = "compaction";
    if (typeof e.details?.pmk === "string")
      src.checkpoint = { key: e.details.pmk, kept: e.firstKeptEntryId, digest: hash(e.summary) };
  }
  if (
    src.role === "user" &&
    /\[(?:redacted|excluded|image omitted)\]/.test(src.text) &&
    !src.text.startsWith("[excluded]")
  )
    src.text = `[redacted] ${src.text}`;
  return src;
}
export function* split(s: string, maxBytes = 1536) {
  let chunk = "",
    n = 0;
  for (const ch of s) {
    const size = cost(ch);
    if (n + size > maxBytes) {
      yield chunk;
      chunk = "";
      n = 0;
    }
    chunk += ch;
    n += size;
  }
  if (chunk) yield chunk;
}
