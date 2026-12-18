import { type ArtifactReceipt, receipts } from "./artifacts.js";
import type { Config } from "./config.js";
import { freshText } from "./nested.js";
import { clean, cost, hash, idSchema } from "./text.js";

export { clean, cost, hash, idSchema, short } from "./text.js";
export type Origin = {
  session: string;
  entry: string;
  family: string;
  path?: string;
  bytes?: number;
  fileHash?: string;
  rootEvent?: string;
};
export type Source = {
  origin?: Origin;
  // A masked import target leaves a null slot so subsequent correction IDs remain stable.
  links?: (ArtifactReceipt | null)[];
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
        : b.type === "toolCall" && b.name !== "pmk_recall" && b.name !== "pmk_link"
          ? JSON.stringify([b.name, b.arguments])
          : b.type === "image"
            ? "[image omitted]"
            : "",
    )
    .filter(Boolean)
    .join("\n");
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
    if (m.role === "toolResult" && m.toolName === "pmk_link") {
      if (!m.isError) src.links = receipts(m.details, c);
      return src;
    }
    src.role = m.role;
    // Wrapper logs are not receipts. Even without a bridge (failed script,
    // canceled execution), never feed a nested lookup back as observation.
    if (
      m.role === "toolResult" &&
      (m.details?.pmkNested ||
        [m.nestedCalls?.calls, m.details?.calls].some(
          (calls) =>
            Array.isArray(calls) && calls.some((x) => x?.name === "pmk_recall" || x?.name === "pmk_link"),
        ))
    ) {
      if (!m.isError) {
        src.links = receipts(m.details?.pmkNested, c);
        src.text = clean(freshText(m.content, m.details?.pmkNested?.fresh), c);
      }
      return src;
    }
    src.text = clean(
      (m.role === "bashExecution" ? `${m.command}\n${m.output}` : visible(m.content)) +
        (m.truncated || m.details?.truncation?.truncated ? "\n[truncated upstream]" : ""),
      c,
    );
    if (
      m.role === "toolResult" &&
      !m.isError &&
      src.text &&
      m.details?.pmkArtifacts &&
      !/\[(?:excluded|redacted)\]/.test(src.text)
    ) {
      const first = split(src.text).next().value;
      if (first) src.links = receipts(m.details, c, { id: src.id, part: 0, digest: hash(first) }, m.toolName);
    }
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
