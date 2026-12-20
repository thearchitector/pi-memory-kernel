import type { MemoryStore, Piece, RecordVersion, Ref } from "./contract.js";
import { hash, short } from "./text.js";

export const ref = (p: Pick<Ref, "id" | "part">) => `${p.id}#${p.part}`;

// Prefer a window containing several distinct cues. Never splice unrelated
// regions together or change the part/digest that an excerpt points to.
export function excerpt(text: string, query: string[], width = 240) {
  if (text.length <= width) return text;
  const lower = text.toLowerCase();
  const hits = query
    .map((word) => {
      const token = word.toLowerCase().replace(/[./-]+$/, "");
      return { token, at: token ? lower.indexOf(token) : -1 };
    })
    .filter((h) => h.at >= 0);
  let start = 0,
    score = 0;
  // When the same cues recur, discount windows dominated by a repeated
  // banner. Never outweigh a distinct additional cue.
  function repetition(s: string) {
    const tokens = words(s);
    return tokens.length >= 12 ? Math.max(0, 0.5 - new Set(tokens).size / tokens.length) : 0;
  }
  // First occurrences can be isolated banners. Compare the last cluster
  // too. Keep one contiguous quote, never stitch two windows.
  const positions = new Set(hits.flatMap(({ at, token }) => [at, lower.lastIndexOf(token)]));
  for (const at of [...positions].sort((a, b) => a - b)) {
    const left = Math.max(0, Math.min(text.length - width, at - Math.floor(width / 3)));
    const window = lower.slice(left, left + width);
    const value = hits.reduce(
      (n, h) => n + (window.includes(h.token) ? 1 + Math.min(12, h.token.length) : 0),
      0,
    );
    const adjusted = value - (value >= score && positions.size > 1 ? repetition(window) : 0);
    if (adjusted > score) {
      score = adjusted;
      start = left;
    }
  }
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  const body = short(text.slice(start), width);
  return `${start ? "[…] " : ""}${body}${start + body.length < text.length ? " […]" : ""}`;
}

// Deliberately conservative lexical bridges. A shared identifier can suggest
// another observation, never a semantic edge, equivalence or contradiction.
function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
}
function identifiers(text: string) {
  const cues = words(text).filter(
    (w) => w.length >= 5 && w.length <= 64 && /\p{L}/u.test(w) && /[0-9_-]/.test(w),
  );
  // Explicitly named concepts can bridge ordinary prose without a code or
  // a digit. Do not expand arbitrary words or common JSON property names.
  for (const match of text.matchAll(/["“‘`]([\p{L}]{5,64})["”’`](?!\s*:)/gu))
    cues.push(match[1].toLowerCase());
  return [...new Set(cues)];
}
function neighbors(store: MemoryStore, cue: string) {
  const results = store.search({ query: cue, phrase: true, limit: 6 });
  // A very common cue or a saturated result set is not discriminative.
  return results.length >= 6 ? [] : results.filter((p) => words(p.text).includes(cue));
}
export function associations(
  store: MemoryStore,
  seeds: Piece[],
  query: string[],
  rendered?: ReadonlyMap<string, string>,
) {
  query = query.map((q) => q.toLowerCase().replace(/[./-]+$/, "")).filter(Boolean);
  const seen = new Set(seeds.map(ref));
  const proposals = new Map<string, Piece>();
  for (const p of seeds.slice(0, 3)) {
    // Projection may select a different window or drop a seed entirely.
    // Use the actual visible quote, not another occurrence elsewhere.
    const body = rendered ? rendered.get(ref(p)) : excerpt(p.text, query, 320);
    if (!body) continue;
    if (/\b(?:not|never|unrelated|except|exclude\w*|incomparable|ignore\w*|without|no)\b/i.test(body))
      continue;
    const cues = identifiers(body).filter((t) => !query.some((q) => q.toLowerCase().includes(t)));
    if (cues.length !== 1 || !query.some((q) => body.toLowerCase().includes(q.toLowerCase()))) continue;
    proposals.set(cues[0], p);
  }
  const results: { cue: string; seed: Piece; piece: Piece }[] = [];
  for (const [cue, seed] of [...proposals].slice(0, 2)) {
    for (const piece of neighbors(store, cue)) {
      if (seen.has(ref(piece))) continue;
      seen.add(ref(piece));
      results.push({ cue, seed, piece });
      if (results.length === 2) return results;
    }
  }
  return results;
}

// Stored against an interpretation, not the archive. Detect turnover in a
// small exact-cue neighborhood without treating a new hit as a refutation.
function neighborhood(store: MemoryStore, pieces: Piece[]) {
  const cues = [...new Set(pieces.flatMap((p) => identifiers(p.text)))].slice(0, 2);
  const nearby = cues.map((t) => neighbors(store, t).map(ref).sort());
  return hash(JSON.stringify(nearby));
}
export function support(store: MemoryStore, pieces: Piece[]) {
  return {
    snapshot: store.session,
    refs: pieces.map(({ id, part, digest }) => ({ id, part, digest })),
    neighborhood: neighborhood(store, pieces),
  };
}
export function review(r: RecordVersion, store?: MemoryStore) {
  if (!r.project) return;
  if (!store) return "unavailable";
  const pieces: Piece[] = [];
  for (const { id, part, digest } of r.project.refs) {
    const p = store.evidence(id, part);
    if (!p || p.digest !== digest) return "unavailable";
    pieces.push(p);
  }
  if (r.project.snapshot !== store.session && r.project.neighborhood !== neighborhood(store, pieces))
    return "related evidence changed";
  return "present";
}

// Prefer exact visible references and recent, finalized lookup receipts.
// Additional lexical matches are only candidates; the worker must still
// cite a fresh local event and explicitly select any project support.
export function contextEvidence(library: MemoryStore, parts: Piece[], query: string[], lookups: string[]) {
  const out = new Map<string, Piece>();
  const add = (p: Piece) => out.set(ref(p), p);
  const explicit = parts.flatMap((p) => p.text.match(/\b[dp][a-f0-9]{64}#\d{1,6}\b/g) ?? []);
  for (const key of [...new Set([...explicit, ...lookups])].slice(0, 8)) {
    const [id, n] = key.split("#");
    const p = library.evidence(id, Number(n));
    if (p) add(p);
  }
  if (out.size < 6 && query.length) {
    const hits = library.search({ query: query.join(" "), limit: 4 });
    hits.slice(0, 2).forEach(add);
    for (const { piece } of associations(library, hits, query)) add(piece);
    hits.forEach(add);
  }
  return [...out.values()].slice(0, 6);
}
