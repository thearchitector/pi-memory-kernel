import type { ToolCallEvent, ToolExecutionEndEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { type ArtifactReceipt, fingerprint, receipts } from "./artifacts.js";
import type { Config } from "./config.js";
import { cost, hash } from "./text.js";

// Pi does not persist the child tool result. Carry validated child receipts to
// the enclosing result, not to SQLite. Only subsequent branch ingestion commits.
type Group = {
  parent: string;
  memory: boolean;
  links: Map<string, ArtifactReceipt>;
  reserved: number;
  projects: Set<string>;
  fresh: string[];
  memoryText: string | undefined;
  bytes: number;
};
const span = z.strictObject({
  block: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  length: z.int().positive().max(16384),
  quoted: z.literal(true).optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
type Span = z.infer<typeof span>;
const overlaps = (a: Span, b: Span) =>
  a.block === b.block && a.offset < b.offset + b.length && b.offset < a.offset + a.length;
export function freshText(content: unknown, spans: unknown): string[] {
  const parsed = z.array(span).max(16).safeParse(spans);
  if (!parsed.success || !Array.isArray(content)) return [];
  let total = 0;
  const parts: string[] = [];
  // Child execution order is not display order (e.g. Promise.all).
  // Normalize in the visible order, including when replaying a receipt.
  parsed.data.sort((a, b) => a.block - b.block || a.offset - b.offset);
  for (const [i, s] of parsed.data.entries()) {
    const { block, offset, length, digest } = s;
    if (parsed.data.slice(0, i).some((other) => overlaps(s, other))) return [];
    const b = content[block];
    if (b?.type !== "text" || typeof b.text !== "string") return [];
    const text = b.text.slice(offset, offset + length);
    total += cost(text);
    if (total > 16384 || text.length !== length || hash(text) !== digest) return [];
    if (s.quoted) {
      try {
        const decoded: unknown = JSON.parse(text);
        if (typeof decoded !== "string" || JSON.stringify(decoded) !== text) return [];
        parts.push(decoded);
      } catch {
        return [];
      }
    } else parts.push(text);
  }
  return parts;
}
export class NestedResults {
  private parents = new Map<string, Group>();
  private children = new Map<string, Group>();
  private issued = new Map<string, string[]>();
  private nested = new Set<string>();
  clear() {
    this.parents.clear();
    this.children.clear();
    this.issued.clear();
    this.nested.clear();
  }
  begin(e: ToolCallEvent) {
    const parent = e.parentToolCallId;
    if (!parent) {
      this.parents.delete(e.toolCallId);
      return;
    }
    // Pi persists only the outermost result. Refuse deeper memory calls
    // rather than letting an intermediate tool discard their provenance.
    if (this.nested.has(parent) && (e.toolName === "pmk_link" || e.toolName === "pmk_recall"))
      return { block: true, reason: "Call PMK directly or one level inside a tool." };
    this.nested.add(e.toolCallId);
    const group = this.parents.get(parent) ?? {
      parent,
      memory: false,
      links: new Map(),
      reserved: 0,
      projects: new Set<string>(),
      fresh: [],
      memoryText: "",
      bytes: 0,
    };
    this.parents.set(parent, group);
    if (e.toolName === "pmk_link" || e.toolName === "pmk_recall") {
      group.memory = true;
      this.children.set(e.toolCallId, group);
    }
  }
  parent(id: string) {
    return this.children.get(id)?.parent;
  }
  reserve(id: string, links: ArtifactReceipt[]) {
    const group = this.children.get(id);
    if (!group) return false;
    if (group.reserved + links.length > 8) throw Error("too many nested targets");
    group.reserved += links.length;
    this.issued.set(id, links.map(fingerprint));
    return true;
  }
  end(e: ToolExecutionEndEvent, c: Config) {
    this.nested.delete(e.toolCallId);
    const issued = this.issued.get(e.toolCallId);
    this.issued.delete(e.toolCallId);
    this.children.delete(e.toolCallId);
    this.parents.delete(e.toolCallId);
    if (!e.parentToolCallId) return;
    const group = this.parents.get(e.parentToolCallId);
    if (!group) return;
    const { details, content } = e.result ?? {};
    // Reject ambiguous matches even if PMK ran after the non-memory child.
    if (e.toolName === "pmk_link" || e.toolName === "pmk_recall") {
      if (e.isError || !Array.isArray(content)) group.memoryText = undefined;
      else
        for (const b of content)
          if (typeof b.text === "string" && group.memoryText !== undefined) {
            group.memoryText =
              group.memoryText.length + b.text.length <= 65536 ? `${group.memoryText}\n${b.text}` : undefined;
          }
    }
    if (e.isError) return;
    if (e.toolName === "pmk_link") {
      const links = receipts(details, c);
      if (
        !issued ||
        !links ||
        issued.length !== links.length ||
        links.some((link, i) => fingerprint(link) !== issued[i])
      )
        return;
      for (const link of links) group.links.set(fingerprint(link), link);
    } else if (e.toolName === "pmk_recall") {
      if (Array.isArray(details?.projectRefs))
        for (const ref of details.projectRefs)
          if (group.projects.size < 8 && typeof ref === "string" && /^[dp][a-f0-9]{64}#\d{1,6}$/.test(ref))
            group.projects.add(ref);
    } else if (
      !details?.pmkNested &&
      !details?.fullOutputPath &&
      !details?.truncation?.truncated &&
      Array.isArray(content)
    ) {
      // No extraction from an opaque mixture. Only remember a non-memory
      // child's complete text block if the parent also exposes it verbatim.
      for (const b of content) {
        if (b?.type !== "text" || typeof b.text !== "string" || !b.text.trim()) continue;
        const bytes = cost(b.text);
        if (group.fresh.length >= 16 || group.bytes + bytes > 16384) {
          // A skipped child could hide an ambiguous match or a split exclusion.
          group.memoryText = undefined;
          return;
        }
        group.fresh.push(b.text);
        group.bytes += bytes;
      }
    }
  }
  finish(e: ToolResultEvent) {
    const group = this.parents.get(e.toolCallId);
    const details =
      e.details && typeof e.details === "object" ? ({ ...e.details } as Record<string, unknown>) : {};
    if (!group?.memory) {
      if ("pmkNested" in details) {
        delete details.pmkNested;
        return { details };
      }
      return;
    }
    const fresh: Span[] = [];
    if (
      !e.isError &&
      group.memoryText !== undefined &&
      !details.fullOutputPath &&
      !(details.truncation as { truncated?: boolean })?.truncated &&
      !e.content.some((b) => b.type === "text" && b.text.startsWith("Warning: truncated output"))
    ) {
      const candidates: Span[] = [];
      for (const text of group.fresh) {
        if (
          group.fresh.some((other) => other !== text && (other.includes(text) || text.includes(other))) ||
          group.memoryText.includes(text) ||
          group.memoryText.includes(JSON.stringify(text).slice(1, -1))
        )
          continue;
        const matches: Span[] = [];
        for (const [block, b] of e.content.entries()) {
          if (b.type !== "text" || matches.length > 1) continue;
          for (const value of [text, JSON.stringify(text)]) {
            const offset = b.text.indexOf(value);
            if (offset < 0 || value.length > 16384) continue;
            const quoted = value !== text;
            const left = b.text[offset - 1],
              right = b.text[offset + value.length];
            if (
              quoted
                ? (left && !/[\s[:,]/.test(left)) || (right && !/[\s\]},]/.test(right))
                : (left && left !== "\n") || (right && right !== "\n")
            )
              continue;
            const hit = {
              block,
              offset,
              length: value.length,
              digest: hash(value),
              ...(quoted ? { quoted: true as const } : {}),
            };
            matches.push(hit);
            if (b.text.indexOf(value, offset + 1) >= 0) matches.push(hit);
          }
        }
        if (matches.length === 1) candidates.push(matches[0]);
      }
      for (const s of candidates)
        if (!candidates.some((other) => other !== s && overlaps(s, other))) fresh.push(s);
    }
    // A failed outer call is never a receipt, even when its partial output
    // contains a successful child acknowledgement.
    details.pmkNested = e.isError
      ? {}
      : { pmkLinks: [...group.links.values()], projectRefs: [...group.projects], fresh };
    return { details };
  }
}
