import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cues, identity } from "./artifacts.js";
import { excerpt, ref } from "./association.js";
import type { Config } from "./config.js";
import type { MemoryStore, Piece } from "./contract.js";
import { excluded, hash } from "./text.js";

// Ranking hint only: a negative outcome is neither a rule nor an
// independent reason to retrieve unrelated evidence.
export function conditional(text: string) {
  return /\b(?:failed|rejected|refused|incompatible|invalid|unless|except|retry only|reopen|ruled out|not supported)\b/i.test(
    text,
  );
}
// Two visible observations sharing a specific objective cue and independent
// vocabulary can corroborate relevance, not truth. No transitive expansion.
export function objectiveHits(rows: Piece[], probes: string[]) {
  const candidates = rows.map((p) => {
    const words = new Set(
      p.text
        .toLowerCase()
        .match(/[\p{L}\p{N}_./-]+/gu)
        ?.map((t) => t.replace(/[./-]+$/, "")),
    );
    return { p, words, overlap: probes.filter((t) => words.has(t)) };
  });
  return candidates
    .filter(({ p, words, overlap }) => {
      if (overlap.length >= 2) return true;
      const cue = overlap[0];
      if (!cue || cue.length < 5 || p.text.length > 400) return false;
      const pair = candidates.filter((c) => c.words.has(cue));
      if (pair.length !== 2) return false;
      const other = pair.find((c) => c.p.id !== p.id);
      return (
        !!other &&
        other.p.text.length <= 400 &&
        [...words].filter((w) => w !== cue && w.length >= 4 && /\p{L}/u.test(w) && other.words.has(w))
          .length >= 2
      );
    })
    .sort(
      (a, b) =>
        b.overlap.length - a.overlap.length || Number(conditional(b.p.text)) - Number(conditional(a.p.text)),
    )
    .slice(0, 2)
    .map((c) => c.p);
}

export function continuation(p: Piece) {
  return !p.omission && /^(?:continue|proceed|go on|resume|[a-z]?)\s*[.! ]*$/i.test(p.text.trim());
}

// An ephemeral index of completed direct reads. Rebuilt by the normal Pi
// branch walk, not an artifact registration or an assertion about a file.
// Never guess from script code, truncated child metadata, or a nearby call.
export class ReadRoutes {
  private action?: { id: string; calls: Map<string, string> };
  private paths = new Map<string, { action: string; result: string }>();
  clear() {
    this.paths.clear();
    this.action = undefined;
  }
  observe(entry: SessionEntry, db: MemoryStore, c: Config) {
    if (entry.type !== "message") {
      if (entry.type === "context_edit" || entry.type === "compaction") this.action = undefined;
      return;
    }
    const m = entry.message;
    if (m.role === "assistant") {
      this.action = undefined;
      if (m.stopReason === "error" || m.stopReason === "aborted" || m.content.length > 64) return;
      const calls = new Map<string, string>();
      const ids = new Set<string>();
      for (const block of m.content) {
        if (block.type !== "toolCall") continue;
        if (!block.id || block.id.length > 512 || ids.has(block.id)) return;
        ids.add(block.id);
        if (block.name !== "read") continue;
        const label = identity.safeParse(block.arguments?.path);
        if (!label.success || excluded(label.data, c)) continue;
        calls.set(block.id, label.data);
      }
      if (calls.size) {
        const a = db.evidence(entry.id);
        if (a?.role === "assistant" && !a.omission) this.action = { id: entry.id, calls };
      }
      return;
    }
    if (m.role !== "toolResult") {
      this.action = undefined;
      return;
    }
    const label = this.action?.calls.get(m.toolCallId);
    if (!label || !this.action) return;
    this.action.calls.delete(m.toolCallId);
    const details = m.details as
      | { fullOutputPath?: string; truncation?: { truncated?: boolean } }
      | undefined;
    if (
      m.toolName !== "read" ||
      m.isError ||
      ("truncated" in m && m.truncated) ||
      details?.fullOutputPath ||
      details?.truncation?.truncated ||
      m.content.some((b) => b.type !== "text")
    )
      return;
    const result = db.evidence(entry.id);
    if (!result || result.omission) return;
    this.paths.delete(label);
    if (this.paths.size >= 512) this.paths.delete(this.paths.keys().next().value!);
    this.paths.set(label, { action: this.action.id, result: entry.id });
  }
  find(db: MemoryStore, label: string) {
    const pair = this.paths.get(label);
    if (!pair || db.evidence(pair.action)?.role !== "assistant") return;
    const p = db.evidence(pair.result);
    if (p?.role === "toolResult") return { action: pair.action, piece: p };
  }
  match(db: MemoryStore, text: string) {
    if (this.paths.size)
      for (const label of cues(text)) {
        if (label.length < 5 || !/[./]/.test(label)) continue;
        const hit = this.find(db, label);
        if (hit) return hit;
      }
  }
}

// Local pointers, not additional claims. Do not implicitly return text
// from a different entry in a scoped or exact lookup.
function contextOf(db: MemoryStore, p: Piece) {
  const before = p.part ? db.evidence(p.id, p.part - 1) : undefined;
  const after = db.evidence(p.id, p.part + 1);
  const change = db.disposition(p);
  return { before, after, change };
}
export function pointers(db: MemoryStore, p: Piece) {
  const { before, after, change } = contextOf(db, p);
  return {
    ...(before ? { previousPart: ref(before) } : {}),
    ...(after ? { nextPart: ref(after) } : {}),
    ...(change
      ? {
          relatedDisposition: {
            record: change.record,
            revision: change.revision,
            status: change.status,
            source: ref(change.update),
          },
        }
      : {}),
  };
}

// Quote independently with role and locator. Never splice text across a
// boundary. If the full neighbor won't fit, keep the direction/disposition.
export function connected(db: MemoryStore, p: Piece, terms: string[], native?: ReadonlySet<string>) {
  const { before, after, change } = contextOf(db, p);
  let label = "",
    extra = "";
  if (change) {
    const { record, status, update } = change;
    label += ` [related interpretation ${record} ${status}: ${ref(update)}]`;
    extra += `\nUpdate: ${ref(update)} ${update.role} ${JSON.stringify(excerpt(update.text, terms, 220))}`;
  }
  if (before) label += ` [previous ${ref(before)}]`;
  if (after) {
    label += ` [next ${ref(after)}]`;
    extra += `\nContinuation: ${ref(after)} ${after.role} ${JSON.stringify(excerpt(after.text, [], 220))}`;
  }
  // A partial match must not suppress a missing qualification or reversal.
  let redundant = false;
  if (native?.size && !change && !before && (!after || !db.evidence(p.id, p.part + 2))) {
    const digest = after ? hash(p.text + after.text) : p.digest;
    redundant = native.has(digest) || native.has(`${p.role}:${digest}`);
  }
  return { label, extra, change, after, redundant };
}
