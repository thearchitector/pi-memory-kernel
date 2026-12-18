import type { ToolCallEvent, ToolExecutionEndEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { type ArtifactReceipt, fingerprint, receipts } from "./artifacts.js";
import type { Config } from "./config.js";
import { cost, hash } from "./text.js";

// Pi does not persist the child tool result. Carry validated child receipts to
// the enclosing result, not to SQLite. Only subsequent branch ingestion commits.
type Group = {
  memory: boolean;
  links: Map<string, ArtifactReceipt>;
  reserved: number;
  projects: Set<string>;
  fresh: string[];
  bytes: number;
};
const span = z.strictObject({
  block: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  length: z.int().positive().max(16384),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
type Span = z.infer<typeof span>;
export function freshText(content: unknown, spans: unknown) {
  const parsed = z.array(span).max(16).safeParse(spans);
  if (!parsed.success || !Array.isArray(content)) return "";
  let total = 0;
  const parts: string[] = [];
  for (const { block, offset, length, digest } of parsed.data) {
    const b = content[block];
    if (b?.type !== "text" || typeof b.text !== "string") return "";
    const text = b.text.slice(offset, offset + length);
    total += cost(text);
    if (total > 16384 || text.length !== length || hash(text) !== digest) return "";
    parts.push(text);
  }
  return parts.join("\n");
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
      memory: false,
      links: new Map(),
      reserved: 0,
      projects: new Set<string>(),
      fresh: [],
      bytes: 0,
    };
    this.parents.set(parent, group);
    if (e.toolName === "pmk_link" || e.toolName === "pmk_recall") {
      group.memory = true;
      this.children.set(e.toolCallId, group);
    }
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
    if (!e.parentToolCallId || e.isError) return;
    const group = this.parents.get(e.parentToolCallId);
    if (!group) return;
    const { details, content } = e.result ?? {};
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
    } else if (!details?.pmkNested && Array.isArray(content)) {
      // No extraction from an opaque mixture. Only remember a non-memory
      // child's complete text block if the parent also exposes it verbatim.
      for (const b of content) {
        if (b?.type !== "text" || typeof b.text !== "string" || !b.text.trim() || group.fresh.length >= 16)
          continue;
        const bytes = cost(b.text);
        if (group.bytes + bytes > 16384) continue;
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
    if (!e.isError)
      for (const text of new Set(group.fresh)) {
        for (const [block, b] of e.content.entries()) {
          if (b.type !== "text") continue;
          const offset = b.text.indexOf(text);
          if (offset < 0) continue;
          fresh.push({ block, offset, length: text.length, digest: hash(text) });
          break;
        }
      }
    // A failed outer call is never a receipt, even when its partial output
    // contains a successful child acknowledgement.
    details.pmkNested = e.isError
      ? {}
      : { pmkLinks: [...group.links.values()], projectRefs: [...group.projects], fresh };
    return { details };
  }
}
