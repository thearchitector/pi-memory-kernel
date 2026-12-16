import { z } from "zod";
import type { Config } from "./config.js";
import type { MemoryStore, RecordVersion, Ref } from "./contract.js";
import { clean, cost, hash, idSchema } from "./text.js";

// An identity is an opaque, case-sensitive label. Never resolve, open or fetch it.
const field = (length: number) =>
  z
    .string()
    .min(1)
    .max(length)
    .refine((s) => s === s.trim() && s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s));
export const identity = field(512);
const sha = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/)
  .transform((s) => s.toLowerCase());
export const evidenceId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}(#[0-9]{1,6})?$/);
const linkId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}#[0-7]$/);
const metadata = z.strictObject({
  artifact: identity,
  relation: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/),
  locator: field(256).optional(),
  description: field(384).optional(),
  version: field(128).optional(),
  sha256: sha.optional(),
  bytes: z.int().nonnegative().optional(),
});
const input = metadata.extend({
  recordIds: z.array(idSchema).min(1).max(8).optional(),
  evidenceIds: z.array(evidenceId).min(1).max(8).optional(),
  supersedes: linkId.optional(),
});
const receipt = metadata.extend({
  via: z.enum(["agent", "tool"]),
  tool: field(128).optional(),
  evidence: z.strictObject({ id: idSchema, part: z.int().min(0).max(999999), digest: sha }),
  target: z.strictObject({ id: idSchema, rev: idSchema }).optional(),
  supersedes: linkId.optional(),
});
export type ArtifactReceipt = z.output<typeof receipt>;
export type ArtifactHit = {
  id: string;
  entry: string;
  link: ArtifactReceipt;
  superseded: boolean;
  record?: RecordVersion;
};
export type ArtifactSearch = {
  artifacts?: string[];
  recordIds?: string[];
  evidenceIds?: string[];
  historical?: boolean;
  id?: string;
  fingerprint?: string;
  limit: number;
  offset?: number;
};
export function fingerprint(link: ArtifactReceipt) {
  return hash(JSON.stringify(receipt.parse(link)));
}

// Reject rather than partially redact an identifier, which could alias two resources.
function safe(link: ArtifactReceipt, c: Config) {
  const { artifact, relation, locator, description, version, sha256 } = link;
  const fields = [artifact, relation, locator, description, version, sha256, link.tool];
  if (
    cost(JSON.stringify(link)) > 2304 ||
    fields.some(
      (s) =>
        s &&
        (clean(s, c) !== s ||
          /(?:[a-z][\w+.-]*:\/\/[^/\s]*@|[?&](?:sig|signature|key|access_token|x-amz-signature)=)/i.test(s)),
    )
  )
    throw Error("unsafe metadata");
  return link;
}

// Only Pi's finalized tool result becomes durable. Preparing a tool call does
// not mutate SQLite or create a branch entry outside Pi's normal tool ordering.
export function prepareLinks(db: MemoryStore, c: Config, args: unknown) {
  const { recordIds = [], evidenceIds = [], supersedes, ...meta } = input.parse(args);
  const targets = recordIds.length + evidenceIds.length;
  if (!targets || targets > 8 || (supersedes && targets !== 1)) throw Error("invalid targets");
  const links = new Map<string, ArtifactReceipt>();
  function add(evidence: Ref, r?: RecordVersion) {
    const p = db.evidence(evidence.id, evidence.part, evidence.digest);
    if (!p || /\[(?:excluded|redacted)\]/.test(p.text)) throw Error("unavailable evidence");
    const link = safe(
      receipt.parse({
        ...meta,
        via: "agent",
        evidence,
        target: r ? { id: r.id, rev: r.rev } : undefined,
        supersedes,
      }),
      c,
    );
    const key = fingerprint(link);
    if (db.artifacts({ fingerprint: key, limit: 1 }).length) return;
    if (supersedes) {
      const old = db.artifacts({ id: supersedes, limit: 1 })[0]?.link;
      if (
        !old ||
        old.via !== "agent" ||
        old.target?.id !== link.target?.id ||
        old.target?.rev !== link.target?.rev ||
        old.evidence.id !== evidence.id ||
        old.evidence.part !== evidence.part
      )
        throw Error("unavailable prior link");
    }
    links.set(key, link);
  }
  for (const id of recordIds) {
    const [r] = db.records({ ids: [id], limit: 1 });
    if (!r) throw Error("unavailable record");
    add(r.evidence[0], r);
  }
  for (const key of evidenceIds) {
    const [id, n] = key.split("#"),
      part = Number(n ?? 0);
    const p = db.evidence(id, part);
    if (!p) throw Error("unavailable evidence");
    add({ id, part, digest: p.digest });
  }
  return Array.from(links.values());
}

// Third-party tools may describe their OWN result only. Never treat arbitrary
// details, model-generated JSON in content, or a claimed verification flag as proof.
export function receipts(
  details: unknown,
  c: Config,
  self?: Ref,
  toolName?: unknown,
): ArtifactReceipt[] | undefined {
  try {
    if (!details || typeof details !== "object") return;
    if (self && "pmkArtifacts" in details) {
      if (!Array.isArray(details.pmkArtifacts) || details.pmkArtifacts.length > 8) return;
      const tool = field(128).parse(toolName);
      const items = z.array(metadata).min(1).max(8).parse(details.pmkArtifacts);
      return items.map((meta) => safe({ ...meta, evidence: self, via: "tool", tool }, c));
    }
    if (!self && "pmkLinks" in details) {
      if (!Array.isArray(details.pmkLinks) || details.pmkLinks.length > 8) return;
      const items = z.array(receipt).min(1).max(8).parse(details.pmkLinks);
      if (items.every((l) => l.via === "agent" && !l.tool)) return items.map((l) => safe(l, c));
    }
  } catch {
    /* A malformed optional envelope cannot break normal ingestion. */
  }
}

export function remapLinks(links: (ArtifactReceipt | null)[] | undefined, ids: Map<string, string>) {
  return links?.map((link) => {
    if (!link) return null;
    const id = ids.get(link.evidence.id);
    const [prior, slot] = link.supersedes?.split("#") ?? [];
    const previous = prior && ids.get(prior);
    // Never renumber slots or create dangling corrections when an edit hid evidence.
    if (!id || (prior && !previous)) return null;
    return {
      ...link,
      evidence: { ...link.evidence, id },
      supersedes: previous ? `${previous}#${slot}` : undefined,
    };
  });
}

// Look up complete literals only, including quoted labels with spaces. Never
// turn focus text into a glob, path, URL request or unbounded substring scan.
export function cues(text: string) {
  const values = new Set<string>();
  const sample = text.slice(0, 6000);
  if (sample.length <= 512) values.add(sample);
  for (const m of sample.matchAll(/["'`]([^"'`\n]{1,512})["'`]|[^\s"'`<>()[\]{},]+/gu)) {
    if (values.size >= 48) break;
    const s = m[1] ?? m[0];
    if (s.length <= 512) {
      values.add(s);
      values.add(s.replace(/[.:;!?]+$/, ""));
    }
  }
  return Array.from(values).filter(Boolean);
}
