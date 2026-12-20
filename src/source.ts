import { type ArtifactReceipt, receipts } from "./artifacts.js";
import type { Config } from "./config.js";
import { freshText } from "./nested.js";
import { cost, excluded, hash, idSchema, normalize } from "./text.js";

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
  // A literal marker in the text is not evidence of an omission.
  omission?: "excluded" | "image" | "truncated";
  target?: string;
  checkpoint?: { key: string; kept: string; digest: string };
  time?: string;
};
function visible(content: any, src: Source): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "toolCall" && b.name !== "pmk_recall" && b.name !== "pmk_link")
        return JSON.stringify([b.name, b.arguments]);
      if (b.type === "image") {
        if (src.role === "user" || src.role === "edit") src.omission = "image";
        return "[image omitted]";
      }
      return "";
    })
    .filter(Boolean);
}

function capture(src: Source, blocks: string[], c: Config, truncated = false) {
  if (truncated) {
    if (src.role === "user") src.omission = "truncated";
    blocks.push("[truncated upstream]");
  }
  const text = blocks.join("\n");
  // An explicit exclusion can cross a boundary between visible blocks.
  if (excluded(text, c) || (c.exclude.length && blocks.length > 1 && excluded(blocks.join(""), c))) {
    src.omission = "excluded";
    src.text = "[excluded]";
  } else src.text = normalize(text);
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
        if (!m.truncated && !m.details?.fullOutputPath && !m.details?.truncation?.truncated) {
          const fresh = freshText(m.content, m.details?.pmkNested?.fresh);
          if (fresh.length) {
            // Check explicit exclusions outside the retained spans without indexing the wrapper.
            if (c.exclude.length) {
              const parent = visible(m.content, src).join("\n");
              if (excluded(parent, c) || excluded(parent.replace(/[\r\n]+/g, ""), c))
                return { ...src, text: "[excluded]", omission: "excluded" };
            }
            capture(src, fresh, c);
          }
        }
      }
      return src;
    }
    capture(
      src,
      m.role === "bashExecution" ? [m.command, m.output] : visible(m.content, src),
      c,
      m.truncated || m.details?.truncation?.truncated,
    );
    if (m.role === "toolResult" && !m.isError && src.text && m.details?.pmkArtifacts && !src.omission) {
      const first = split(src.text).next().value;
      if (first) src.links = receipts(m.details, c, { id: src.id, part: 0, digest: hash(first) }, m.toolName);
    }
  } else if (e.type === "custom_message" && !String(e.customType).startsWith("pmk")) {
    src.role = "custom";
    capture(src, visible(e.content, src), c);
  } else if (e.type === "context_edit") {
    src.target = idSchema.parse(e.targetId);
    src.role = "edit";
    capture(src, visible(e.replacement?.content ?? e.replacement, src), c);
  } else if (e.type === "compaction") {
    src.role = "compaction";
    if (typeof e.details?.pmk === "string")
      src.checkpoint = { key: e.details.pmk, kept: e.firstKeptEntryId, digest: hash(e.summary) };
  }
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
