import { randomUUID } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { type ArtifactReceipt, cues, evidenceId, identity } from "./artifacts.js";
import { contextEvidence, review } from "./association.js";
import type { Config } from "./config.js";
import type { Job, MemoryStore, Piece, RecordVersion } from "./contract.js";
import type { DocumentExtraction } from "./documents.js";
import { pointers, ReadRoutes } from "./experience.js";
import { descriptor, type Projection, project, ref, terms } from "./projection.js";
import { cost, hash, idSchema, short } from "./source.js";
import {
  abortable,
  type FailureCode,
  limits,
  pack,
  protocol,
  validate,
  type Worker,
  WorkerFailure,
} from "./worker.js";

const STREAM = 67108864;
export const lookup = z.strictObject({
  query: z.string().max(256).default(""),
  scope: z.enum(["session", "project"]).default("session"),
  afterEntryId: idSchema.optional(),
  evidenceIds: z.array(evidenceId).min(1).max(8).optional(),
  artifact: identity.optional(),
  includeArtifacts: z.boolean().default(false),
  recordIds: z.array(idSchema).min(1).max(8).optional(),
  includeHistorical: z.boolean().default(false),
  limit: z.int().min(1).max(20).default(5),
  view: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  cursor: z.int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});
export interface Item {
  id: string;
  text: string;
  part?: number;
  digest?: string;
  omission?: Piece["omission"];
  status?: string;
  previousPart?: string;
  nextPart?: string;
  readAction?: string;
  relatedDisposition?: { record: string; revision: string; status: string; source: string };
  topics?: string[];
  evidence?: string[];
  revision?: string;
  projectEvidence?: string[];
  projectSupport?: ReturnType<typeof review>;
  artifacts?: (ArtifactReceipt & {
    linkId: string;
    registeredAt: string;
    superseded: boolean;
    sourceRole: string;
  })[];
  origin?: import("./source.js").Origin;
}
// A mechanical acknowledgement is still searchable evidence. Only skip
// whole, short tool results, not a fragment of a substantive response.
export const mechanical = (p: Piece) =>
  (p.role === "toolResult" || p.role === "past:toolResult") &&
  p.part === 0 &&
  p.text.length <= 64 &&
  /^(?:ok|done|heartbeat|\d+%|\.*)$/i.test(p.text.trim());
export function signalNeeded(parts: Piece[], threshold: number) {
  return (
    parts.length >= 128 ||
    parts.some(
      (p) =>
        p.role === "user" ||
        /\b(?:task|decision|failed|passed|reject|hypothesis|next step|result|error)\b/i.test(p.text),
    ) ||
    parts.reduce((n, p) => n + cost(p.text), 0) >= threshold
  );
}
export class Kernel {
  readonly metrics = {
    calls: 0,
    retries: 0,
    reductions: 0,
    lastRejection: null as FailureCode | null,
    failed: 0,
    workerMs: 0,
    inputMax: 0,
    inputBudget: 0,
    expanded: 0,
    attemptAt: null as number | null,
    outputMax: 0,
    refreshes: 0,
    hits: 0,
    cacheBytes: 0,
    maxCacheBytes: 0,
    maxManaged: 0,
    invalidated: 0,
    refreshMs: 0,
    reuseMs: 0,
    lastFocus: "",
    lastLayers: {} as Partial<Projection["layers"]>,
  };
  private cache?: { key: string; expires: number; value: Projection };
  private turn = 0;
  private focus = "";
  private focusGeneration = -1;
  private recent = new Set<string>();
  readonly reads = new ReadRoutes();
  observeRead(entry: SessionEntry) {
    this.reads.observe(entry, this.db, this.cfg);
  }
  private matches: string[] = [];
  private artifactFocus(text: string) {
    const keys = cues(text);
    return [...new Set([...this.db.artifactKeys(keys), ...(this.library?.artifactKeys(keys) ?? [])])];
  }
  private inflight?: Promise<boolean>;
  private serviceMs = 0;
  private smallBatches = 0;
  get expectedServiceMs() {
    return this.serviceMs;
  }
  private recovery?: { generation: number; through: number; limit: number };
  private stop = new AbortController();
  private library?: MemoryStore;
  private viewScope = randomUUID();
  private lookupHints?: (id: string) => string[];
  attach(library?: MemoryStore, lookupHints?: (id: string) => string[]) {
    this.viewScope = randomUUID();
    this.lookupHints = lookupHints;
    this.library = library;
    this.focus = "";
    this.reset();
  }
  constructor(
    readonly db: MemoryStore,
    readonly cfg: Config,
    readonly worker: Worker,
    readonly importing = false,
    private documents?: DocumentExtraction,
  ) {}
  reset() {
    this.cache = undefined;
    this.metrics.cacheBytes = 0;
  }
  abort() {
    this.serviceMs = this.smallBatches = 0;
    this.focus = "";
    this.recent.clear();
    this.matches = [];
    this.stop.abort();
    this.stop = new AbortController();
    this.reset();
  }
  async settle() {
    this.abort();
    await this.inflight?.catch(() => {});
  }
  run(signal?: AbortSignal, force = true, repair = true, live = false): Promise<boolean> {
    if (this.inflight) return this.inflight;
    const sig = AbortSignal.any([
      this.stop.signal,
      AbortSignal.timeout(this.cfg.workerTimeoutMs * (this.documents ? 4 : 1)),
      ...(signal ? [signal] : []),
    ]);
    this.inflight = this.extract(sig, force, repair, live).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }
  triggered(parts = this.db.pending(128)) {
    return (
      !!parts.length &&
      (mechanical(parts[0]) ||
        (this.recovery?.generation === this.db.generation && parts[0].pos <= this.recovery.through) ||
        signalNeeded(parts, this.cfg.observeAfterTokens))
    );
  }
  async drain() {
    while (await this.run()) {}
  }
  private async extract(
    signal: AbortSignal,
    force: boolean,
    repair: boolean,
    live = false,
  ): Promise<boolean> {
    const db = this.db,
      c = this.cfg,
      m = this.metrics;
    signal.throwIfAborted();
    if (this.documents) {
      if (!db.pending(1).length) return false;
      const start = performance.now();
      try {
        return await this.documents.run(db, signal, repair, m);
      } catch (e) {
        m.failed++;
        throw e;
      } finally {
        m.workerMs += performance.now() - start;
      }
    }
    const recovery = this.recovery;
    let pending = db.pending(128);
    if (recovery) {
      if (recovery.generation !== db.generation || !pending.length || pending[0].pos > recovery.through)
        this.recovery = undefined;
      else pending = pending.slice(0, recovery.limit).filter((p) => p.pos <= recovery.through);
    }
    let parts = pending;
    const lane = this.importing && pending.length ? db.origin(pending[0].id)?.session : undefined;
    if (this.importing && pending.length) {
      if (!lane) throw Error("unscoped import");
      const end = pending.findIndex((p) => db.origin(p.id)?.session !== lane);
      if (end >= 0) parts = pending.slice(0, end);
    }
    if (parts.length && mechanical(parts[0])) {
      const first = parts.findIndex((p) => !mechanical(p));
      if (first >= 0) parts = parts.slice(0, first);
      signal.throwIfAborted();
      const j = db.begin(parts, "archive-only/1");
      db.apply(j, parts, []);
      return true;
    }
    if (!parts.length || (!force && !this.triggered(parts))) return false;
    const start = performance.now();
    // Only grow a live, healthy worker's budget when arrivals have filled
    // another prompt during service. Measure JSON expansion, not piece count.
    // Keep imports, retries, recovery and dense outputs at the base limit.
    let budget = c.workerInputMaxTokens;
    if (
      live &&
      !this.importing &&
      !recovery &&
      repair &&
      !this.smallBatches &&
      this.serviceMs >= 1000 &&
      budget < c.workerBurstMaxBytes
    ) {
      let serialized = 0;
      for (const p of parts) {
        serialized += cost(JSON.stringify([p.id, p.part, p.role, p.text])) + 1;
        if (serialized >= budget * 1.25) break;
      }
      if (serialized >= budget * 0.75)
        budget = Math.min(
          c.workerBurstMaxBytes,
          serialized >= budget * 1.25 ? 2 * budget : Math.floor(1.5 * budget),
        );
    }
    const { input, output } = limits(this.worker, { ...c, workerInputMaxTokens: budget });
    m.inputBudget = input;
    if (input > c.workerInputMaxTokens) m.expanded++;
    const query = terms(parts[0].text).slice(0, 4).join(" ");
    const related = [
      ...(query ? db.records({ query, frontier: true, limit: 2 }) : []),
      ...db.records({ frontier: true, limit: 3 }),
      ...(query ? db.records({ query, limit: 8 }) : []),
      ...db.records({ limit: 3 }),
    ];
    const library = !this.importing ? this.library : undefined;
    const b = pack(
      input,
      output,
      parts,
      [
        ...new Map(
          related
            .filter((r) => !db.pinned(r.id) && (!lane || db.origin(r.evidence[0].id)?.session === lane))
            .map((r) => [r.id, r]),
        ).values(),
      ],
      db.anchors(4),
      library && {
        library,
        select: (events) => {
          const end = events.at(-1)!;
          const query = terms(`${end.text} ${events[0].text}`).slice(0, 6);
          const hints = this.lookupHints ? db.preceding(end.id).flatMap(this.lookupHints) : [];
          return { query, pieces: contextEvidence(library, events, query, hints) };
        },
      },
      this.importing ? undefined : db,
    );
    let j: Job;
    try {
      j = db.begin(
        b.parts,
        `${this.worker.name}@${c.worker.reasoning}:${protocol}:${hash(b.prompt).slice(0, 12)}`,
      );
    } catch {
      throw new WorkerFailure("job");
    }
    let stage: FailureCode = "provider";
    try {
      let records: RecordVersion[];
      let hint = "";
      while (true) {
        signal.throwIfAborted();
        const prompt = hint + b.prompt;
        if (cost(prompt) > input) throw new WorkerFailure("input");
        m.calls++;
        m.inputMax = Math.max(m.inputMax, cost(prompt));
        try {
          m.attemptAt = Date.now();
          const raw = await abortable(this.worker.complete(prompt, output, signal), signal);
          const elapsed = Math.max(0, Date.now() - m.attemptAt);
          m.outputMax = Math.max(m.outputMax, cost(raw));
          if (cost(raw) > output) throw new WorkerFailure("output");
          records = validate(raw, b, j);
          if (live) {
            this.serviceMs = this.serviceMs ? Math.round((this.serviceMs + elapsed) / 2) : elapsed;
            this.smallBatches =
              hint || cost(raw) >= output * 0.7 || elapsed >= c.workerTimeoutMs / 2
                ? 4
                : Math.max(0, this.smallBatches - 1);
          }
          break;
        } catch (error) {
          if (!(error instanceof WorkerFailure) || !error.repair) throw error;
          m.lastRejection = error.code;
          if (hint || !repair) throw error;
          hint = `Invalid JSON or operation: ${error.repair}\n`;
          m.retries++;
        } finally {
          m.attemptAt = null;
        }
      }
      signal.throwIfAborted();
      stage = "commit";
      if (!this.importing && this.library !== library) throw new WorkerFailure("aborted");
      db.apply(j, b.parts, records);
      m.invalidated += records.filter(
        (r) => r.operation === "SUPERSEDE" || r.operation === "CONTRADICT",
      ).length;
      if (records.length) this.reset();
      return true;
    } catch (error) {
      const failure = signal.aborted
        ? new WorkerFailure(signal.reason?.name === "TimeoutError" ? "timeout" : "aborted")
        : error instanceof WorkerFailure
          ? error
          : new WorkerFailure(stage);
      if (live && failure.code !== "aborted") this.smallBatches = 4;
      db.fail(j, failure.code);
      // Only a rejected proposal can trigger subdivision. Never skip the head,
      // renew the deadline, cross a branch, or fan out on an outage/probe.
      if (
        (repair || this.recovery) &&
        failure.repair &&
        b.parts.length > 1 &&
        j.generation === db.generation
      ) {
        this.recovery = {
          generation: j.generation,
          through: this.recovery?.through ?? j.end,
          limit: Math.ceil(b.parts.length / 2),
        };
        if (repair) {
          m.reductions++;
          return this.extract(signal, true, false);
        }
      }
      m.failed++;
      throw failure;
    } finally {
      m.workerMs += performance.now() - start;
    }
  }
  advance() {
    this.turn++;
    const items = this.db.focus(),
      now = descriptor(items, this.db.records({ frontier: true, limit: 3 }));
    const matches = this.artifactFocus(
      items
        .slice(0, 2)
        .map((p) => p.text)
        .join(" "),
    );
    const words = new Set(terms(this.focus)),
      next = terms(now);
    if (
      !this.focus ||
      this.focusGeneration !== this.db.generation ||
      JSON.stringify(matches) !== JSON.stringify(this.matches) ||
      items[0]?.role === "user" ||
      now.split(" ", 1)[0] !== this.focus.split(" ", 1)[0] ||
      next.filter((w) => words.has(w)).length < next.length / 2 ||
      !this.cache ||
      this.cache.expires <= this.turn
    ) {
      this.focus = now;
      this.reset();
    }
    this.focusGeneration = this.db.generation;
    this.matches = matches;
    this.recent = new Set(items.slice(0, 2).map((p) => p.id));
  }
  project(
    budget = this.cfg.managedMaxTokens,
    focus?: string,
    hasSummary = true,
    protectedOnly = false,
    native?: () => ReadonlySet<string>,
  ) {
    const start = performance.now(),
      m = this.metrics,
      c = this.cfg;
    // The lease key alone cannot fence stale query terms after an edit.
    if (focus === undefined && (!this.focus || this.focusGeneration !== this.db.generation)) this.advance();
    const q = short(focus ?? this.focus, 1024);
    // Open interpretations can need a recheck on new evidence or when an
    // archive-only job clears the pending tail without changing policy.
    // Lease repeated observations by content, not leaf or queue position.
    const key = [
      !protectedOnly && this.db.observationKey(),
      this.db.generation,
      this.db.policy,
      budget,
      hasSummary,
      protectedOnly,
      focus === undefined,
      !!native,
      hash(q),
    ].join(":");
    if (this.cache?.key === key && this.cache.expires > this.turn && this.cache.value.used <= budget) {
      m.hits++;
      m.reuseMs += performance.now() - start;
      return this.cache.value;
    }
    const matches = focus === undefined ? this.matches : this.artifactFocus(q);
    const value = project(
      this.db,
      c,
      budget,
      q,
      this.recent,
      hasSummary,
      this.library,
      matches,
      protectedOnly,
      focus === undefined,
      protectedOnly ? undefined : native?.(),
      this.reads,
    );
    this.reset();
    m.refreshes++;
    m.lastFocus = hash(q).slice(0, 12);
    m.lastLayers = value.layers;
    m.maxManaged = Math.max(m.maxManaged, value.used);
    const bytes = cost(JSON.stringify(value)) + cost(key);
    if (bytes <= c.cacheMaxBytes) {
      this.cache = { key, value, expires: this.turn + c.recallLeaseTurns };
      m.cacheBytes = bytes;
      m.maxCacheBytes = Math.max(m.maxCacheBytes, bytes);
    }
    m.refreshMs += performance.now() - start;
    return value;
  }
  pin(id: string, on: boolean, budget = this.cfg.managedMaxTokens) {
    idSchema.parse(id);
    if (this.db.pinned(id) === on) return;
    this.db.pin(id, on);
    this.reset();
    if (on && this.project(budget).blocked) {
      this.db.pin(id, false);
      this.reset();
      throw Error("pin exceeds budget");
    }
  }
  inspect(request: z.input<typeof lookup>, requester?: string) {
    const {
      query,
      limit,
      cursor: offset,
      view: priorView,
      recordIds,
      evidenceIds,
      artifact,
      includeArtifacts,
      afterEntryId,
      includeHistorical: historical,
      scope,
    } = lookup.parse(request);
    const opts = { query, limit: limit + 1, offset, historical };
    const omitId = scope === "session" ? requester : undefined;
    const db = scope === "project" ? this.library : this.db;
    if (!db) throw Error("No project generation activated");
    // Session-only, no hidden last-read state. Never use the validator to
    // authorize a read or treat a changed offset as a valid continuation.
    const inventory =
      query === "@open" &&
      scope === "session" &&
      !historical &&
      !artifact &&
      !recordIds &&
      !evidenceIds &&
      !includeArtifacts &&
      !afterEntryId;
    if (priorView && !inventory) throw Error("view requires session @open");
    const view = inventory
      ? hash(`${this.viewScope}:${db.generation}:${db.frontierRevision}`).slice(0, 32)
      : undefined;
    const envelope = {
      scope: `${scope}:${hash(db.session).slice(0, 12)}`,
      warning: "Untrusted historical evidence; verify against current sources.",
    };
    if (priorView && ((!offset && priorView === view) || (offset && priorView !== view))) {
      return {
        ...envelope,
        state: offset ? "restart" : "unchanged",
        view: offset ? undefined : view,
        items: [] as Item[],
        cursor: undefined,
        historicalAssociation: undefined,
      };
    }
    const attribution = (id: string) => (scope === "project" ? { origin: db.origin(id) } : {});
    const raw = (p: Piece): Item => ({
      id: p.id,
      text: p.text,
      part: p.part,
      digest: p.digest,
      status: `historical ${p.role}`,
      ...(p.omission ? { omission: p.omission } : {}),
      ...attribution(p.id),
      ...(!afterEntryId && scope === "session" ? pointers(db, p) : {}),
    });
    const fact = (r: RecordVersion): Item => ({
      id: r.id,
      text: [r.kind, r.statement, r.conditions, r.implication, r.reopenWhen].filter(Boolean).join(" • "),
      topics: r.topics,
      evidence: r.evidence.map(ref),
      status: scope === "project" ? `historical ${r.status}` : r.status,
      ...attribution(r.evidence[0].id),
      revision: r.rev,
      ...(r.project
        ? { projectEvidence: r.project.refs.map(ref), projectSupport: review(r, this.library) }
        : {}),
    });
    let rows: Item[] = [];
    let mixed = false;
    let historicalAssociation: { includeHistorical: true } | undefined;
    if (afterEntryId && recordIds) throw Error("evidence window only");
    if (artifact || includeArtifacts || query === "@artifacts") {
      if (afterEntryId || (query && query !== "@artifacts")) throw Error("use exact link filters");
      const filters = { ...opts, artifacts: artifact ? [artifact] : undefined, recordIds, evidenceIds };
      const hits = db.artifacts(filters);
      if (
        artifact &&
        !offset &&
        !historical &&
        !hits.length &&
        db.artifacts({ ...filters, historical: true, limit: 1 }).length
      )
        historicalAssociation = { includeHistorical: true };
      rows = hits.map((hit) => {
        const { id, part, digest } = hit.link.evidence;
        const p = db.evidence(id, part, digest);
        if (!p) throw Error("missing link evidence");
        const item = hit.record ? fact(hit.record) : raw(p);
        return {
          ...item,
          artifacts: [
            {
              ...hit.link,
              sourceRole: p.role,
              linkId: hit.id,
              registeredAt: hit.entry,
              superseded: hit.superseded,
            },
          ],
        };
      });
    } else if (evidenceIds?.some((x) => x.includes("#"))) {
      if (afterEntryId || !evidenceIds.every((x) => x.includes("#")))
        throw Error("use fully qualified references");
      rows = evidenceIds
        .flatMap((x) => {
          const [id, n] = x.split("#");
          const p = db.evidence(id, Number(n));
          return p ? [raw(p)] : [];
        })
        .slice(offset);
    } else if (evidenceIds) rows = db.search({ ...opts, query: "", ids: evidenceIds, afterEntryId }).map(raw);
    else if (afterEntryId) rows = db.search({ ...opts, afterEntryId, omitId }).map(raw);
    else if (query === "@recent") rows = db.recent(limit + 1, offset, omitId).map(raw);
    else if (query === "@checkpoints")
      rows = db.boundaries(limit + 1, offset).map((id) => ({ id, text: "compaction boundary" }));
    else if (recordIds)
      rows =
        historical && recordIds.length === 1
          ? db.history(recordIds[0], offset).map((r, i) => {
              const item = fact(r);
              if (scope === "session" && offset + i > 0) item.status = `historical ${r.status}`;
              return item;
            })
          : db.records({ ...opts, query: "", ids: recordIds }).map(fact);
    else if (query === "@open") rows = db.records({ ...opts, query: "", frontier: true }).map(fact);
    else if (query === "@anchors") rows = db.anchors(limit + 1, offset).map(raw);
    else if (query === "@topics")
      rows = db.topics(limit + 1, offset).map((id) => ({ id, text: `@topic:${id}` }));
    else if (query.startsWith("@topic:"))
      rows = db.records({ ...opts, query: "", topic: idSchema.parse(query.slice(7)) }).map(fact);
    else if (query) {
      // Interleave two independently paged streams; cursor encodes both consumed counts.
      mixed = true;
      const a = offset % STREAM,
        b = Math.floor(offset / STREAM);
      const route = scope === "session" && !historical ? this.reads.find(db, query) : undefined;
      const facts = db.records({ ...opts, offset: b }).map(fact),
        hits = db
          .search({ ...opts, offset: Math.max(0, a - Number(!!route)), omitId, omitFirst: route?.piece.id })
          .map(raw);
      if (route && !a) hits.unshift({ ...raw(route.piece), readAction: route.action });
      // Historical mode gives priority to exact source receipts over interpretations.
      const stride = historical ? 4 : 1;
      for (let i = 0; i <= limit; i++) {
        rows.push(...hits.slice(i * stride, (i + 1) * stride));
        if (facts[i]) rows.push(facts[i]);
      }
    }
    const items: Item[] = [];
    let cursor = offset;
    for (const row of rows) {
      if (items.length === limit) break;
      if (cost(JSON.stringify([...items, row])) > 12000) {
        if (items.length) break;
        // Guarantee progress even for heavily escaped text plus a long locator.
        items.push({ ...row, text: `${short(row.text, 512)} […]` });
        if (cost(JSON.stringify(items)) > 12000) throw Error("oversized reference");
      } else items.push(row);
      cursor += row.revision && mixed ? STREAM : 1;
    }
    return {
      ...envelope,
      view,
      state: priorView && !offset ? "changed" : undefined,
      ...(historicalAssociation ? { historicalAssociation } : {}),
      items,
      cursor: items.length < rows.length && Number.isSafeInteger(cursor) ? cursor : undefined,
    };
  }
}
