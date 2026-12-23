import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import timers from "node:timers/promises";
import type {
  ExtensionContext as Context,
  ContextWithSystemEvent,
  ExtensionAPI,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { buildSessionProjection, findCutPoint, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Access, workerModel } from "./access.js";
import type { Config } from "./config.js";
import { contextEstimate, keptEstimate, nativeDigests } from "./context.js";
import { type ImportSelection, identify } from "./discovery.js";
import { Generations, type Progress, privateDirectory } from "./generations.js";
import { bootstrap } from "./import.js";
import { Kernel, mechanical } from "./kernel.js";
import { NestedResults } from "./nested.js";
import { headroom, RECALL_WRAP, SUMMARY_WRAP } from "./projection.js";
import { type ExtractionQueue, tailDelay } from "./queue.js";
import { cost, hash, toSource } from "./source.js";
import { SqliteStore } from "./sqlite.js";
import { formatStatus } from "./status.js";
import { normalization } from "./text.js";
import { abortable, type FailureCode, type Worker, WorkerFailure } from "./worker.js";

const marker = "pmk:recall:v1";
const retryDelay = 60_000;
const probeDelay = 15 * 60_000;
const noRoom = "insufficient context headroom";
const recoveryPending = "checkpoint recovery pending; allow catch-up";
const anchorsBlocked = "protected user references unavailable or too large; review @anchors";
const owner = (leaf: string | null, kept: string, summary: string) =>
  hash(JSON.stringify(["pmk/1", leaf, kept, summary]));
export function validBoundary(entries: SessionEntry[], kept: string) {
  const pending = new Set<string>();
  let found = false;
  // A removed failed assistant is not an outstanding call. Conversely, a
  // removed result must not make a still-visible call safe to split.
  const projected = entries.some((e) => e.type === "context_edit" || e.type === "compaction")
    ? buildSessionProjection(entries).entries
    : entries.map((sourceEntry) => ({
        sourceEntry,
        messages: sourceEntry.type === "message" ? [sourceEntry.message] : [],
      }));
  for (const { sourceEntry, messages } of projected) {
    if (sourceEntry.id === kept) {
      if (pending.size) return false;
      found = true;
    }
    for (const m of messages) {
      if (m.role === "assistant") {
        for (const b of m.content)
          if (b.type === "toolCall") {
            if (pending.has(b.id)) return false;
            pending.add(b.id);
          }
      }
      if (m.role === "toolResult" && !pending.delete(m.toolCallId)) return false;
    }
  }
  return found && !pending.size;
}
function usage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null as number | null };
}
function report(
  total: ReturnType<typeof usage>,
  u: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number } },
) {
  for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) total[k] += u[k] || 0;
  if (u.cost?.total != null) total.cost = (total.cost ?? 0) + u.cost.total;
}
function resolveWorker(ctx: Context, c: Config, totals: ReturnType<typeof usage>, access: Access): Worker {
  const model = workerModel(ctx, c);
  if (!model) throw Error("model unavailable");
  return {
    name: `${model.provider}/${model.id}`,
    contextWindow: model.contextWindow,
    price: model.cost,
    maxOutput: model.maxTokens,
    async complete(prompt, maxTokens, signal) {
      signal.throwIfAborted();
      if (!access.valid(ctx)) throw Error("scope changed");
      // Pi's simple stream maps reasoning to each provider's native options.
      // Some adapters add a thinking budget up to the model ceiling, so bound both.
      const ceiling = Math.min(maxTokens, model.maxTokens);
      const response = await ctx.modelRegistry
        .streamSimple(
          { ...model, maxTokens: ceiling },
          { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
          {
            maxTokens: ceiling,
            reasoning: c.worker.reasoning === "off" ? undefined : c.worker.reasoning,
            signal,
            maxRetries: 0,
            cacheRetention: "none",
            sessionId: randomUUID(),
          },
        )
        .result();
      report(totals, response.usage);
      if (response.stopReason !== "stop")
        throw new WorkerFailure(response.stopReason === "length" ? "truncated" : "provider");
      return response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
    },
  };
}
export class Runtime {
  readonly db: SqliteStore;
  readonly nested = new NestedResults();
  readonly kernel: Kernel;
  readonly file: string;
  private dir: string;
  private otherOwner = false;
  private project?: SqliteStore;
  private progress?: Progress;
  private importing?: AbortController;
  get blocked() {
    return !!this.importing;
  }
  private leaf: string | null = null;
  private owned?: string;
  private matchingPolicy = false;
  private checkpointPolicy(key: string) {
    return hash(JSON.stringify([normalization, this.c.exclude, key]));
  }
  private transient?: string;
  // Last visible piece inherited on this branch, not a moving queue tail.
  private recoveryThrough?: number;
  private candidate?: string;
  private draft?: string;
  private nextPressureCheck = 0;
  private workerFailures = 0;
  private lastFailure: FailureCode | null = null;
  private contextIssue = "";
  private retryAt = 0;
  private probing = false;
  private extraction?: Promise<boolean>;
  private readonly queue: ExtractionQueue;
  private wakeAt: number | null = null;
  private nextTail = 0;
  private lastCheckpoint: string | null = null;
  private task?: Promise<void>;
  private wake?: ReturnType<typeof setTimeout>;
  private controller = new AbortController();
  paused = false;
  closed = false;
  private busy = false;
  private disableRecall = false;
  private failure = "";
  private totals = {
    main: usage(),
    worker: usage(),
    fallbacks: 0,
    compactions: 0,
    proactive: 0,
    deferred: 0,
    pressureRequests: 0,
    recallRequests: 0,
    readRoutes: 0,
    updates: 0,
    continuations: 0,
    suppressed: 0,
    projectRequests: 0,
    projectItems: 0,
    projectLookups: 0,
    projectLookupHits: 0,
    compactionMs: 0,
    managed: 0,
    unmanaged: 0,
    contextWindow: 0,
    piTokens: null as number | null,
    managedBudget: 0,
    postInput: 0,
  };
  private post = false;
  constructor(
    ctx: Context,
    readonly c: Config,
    readonly access: Access,
  ) {
    if (!access.valid(ctx)) throw Error("scope changed");
    const session = ctx.sessionManager.getSessionId();
    this.dir = join(access.parent, hash(session));
    this.file = ctx.sessionManager.getSessionFile() ? join(this.dir, "memory.sqlite") : ":memory:";
    if (this.file !== ":memory:") {
      privateDirectory(this.dir);
      if (existsSync(this.file) && !lstatSync(this.file).isFile()) throw Error("unsafe database");
    }
    this.db = new SqliteStore(this.file, session);
    try {
      this.kernel = new Kernel(this.db, c, resolveWorker(ctx, c, this.totals.worker, access));
      this.sync(ctx, true);
      this.queue = this.db.trackQueue();
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private observe(e: SessionEntry) {
    const s = toSource(e, this.c);
    if (s.target) this.kernel.abort();
    this.db.append(s);
    this.kernel.observeRead(e);
    if (e.type !== "compaction") return;
    this.kernel.reset();
    this.nextPressureCheck = 0;
    this.transient = undefined;
    this.owned =
      s.checkpoint?.key === owner(e.parentId, e.firstKeptEntryId, e.summary) && e.summary.startsWith("PMK/1")
        ? e.summary
        : undefined;
    // A valid Pi marker proves ownership, not that this summary was made
    // under the current indexing and exclusion policy.
    this.matchingPolicy =
      !!s.checkpoint &&
      (e.details as { pmkPolicy?: unknown })?.pmkPolicy === this.checkpointPolicy(s.checkpoint.key);
    if (e.fromHook && !this.owned) {
      this.otherOwner = true;
      this.kernel.abort();
    }
  }
  sync(ctx: Context, full = false) {
    if (!this.access.valid(ctx)) throw Error("scope changed");
    const sm = ctx.sessionManager;
    if (sm.getSessionId() !== this.db.session) throw Error("scope changed");
    const leaf = sm.getLeafId();
    if (!full && this.leaf === leaf) {
      this.checkRecovery(ctx);
      // A later boundary handler may discard a draft without appending an entry.
      if (this.draft) {
        this.db.cancel(this.draft);
        this.lastCheckpoint = "early draft discarded";
        this.draft = undefined;
        this.nextPressureCheck = 0;
      }
      return;
    }
    let at = leaf;
    const delta: SessionEntry[] = [];
    while (!full && at && at !== this.leaf && delta.length < 256) {
      const e = sm.getEntry(at);
      if (!e) throw Error("missing parent");
      delta.push(e);
      at = e.parentId;
    }
    const reset = full || at !== this.leaf;
    if (reset) {
      this.kernel.abort();
      this.kernel.reads.clear();
      this.owned = undefined;
      this.otherOwner = false;
    }
    const entries = reset ? sm.getBranch() : delta.reverse();
    this.db.batch(() => {
      if (reset && this.db.leaf !== leaf) this.db.select(leaf && this.db.hasSource(leaf) ? leaf : null);
      for (const e of entries) this.observe(e);
      if (this.db.leaf !== leaf) throw Error("lineage mismatch");
    });
    this.leaf = leaf;
    // Pi commits boundary drafts after all handlers and does not emit the
    // manual session_compact notification for them. Trust only the branch.
    if (this.draft) {
      if (this.db.checkpoint()?.key === this.draft) {
        this.lastCheckpoint = "early confirmed";
        this.totals.proactive++;
        this.totals.compactions++;
        this.post = true;
      } else {
        this.db.cancel(this.draft);
        this.lastCheckpoint = "early draft discarded";
      }
      this.draft = undefined;
    }
    if (reset) this.nextPressureCheck = 0;
    if (reset || entries.some((e) => e.type === "context_edit")) {
      this.nextTail = 0;
      if (!this.workerFailures) this.clearWake();
    }
    const checkpoint = entries.findLast((e) => e.type === "compaction");
    if (reset || checkpoint) {
      this.recoveryThrough =
        this.owned && checkpoint && this.db.checkpoint()?.confirmed !== checkpoint.id
          ? this.db.recent(1, 0)[0]?.pos
          : undefined;
    }
    this.checkRecovery(ctx);
    this.kernel.advance();
  }
  // Applied jobs cover a contiguous visible prefix. Pi persists a new user
  // message before requesting context, so waiting for an empty queue here
  // would treat every new turn as unfinished checkpoint reconstruction.
  private checkRecovery(ctx: Context) {
    if (this.recoveryThrough !== undefined && (this.db.pending(1)[0]?.pos ?? Infinity) > this.recoveryThrough)
      this.recoveryThrough = undefined;
    if (this.recoveryThrough === undefined && this.contextIssue === recoveryPending) this.contextWarning(ctx);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.nested.clear();
    this.clearWake();
    this.controller.abort();
    this.importing?.abort();
    this.project?.close();
    await this.kernel.settle();
    this.db.close();
  }
  warn(ctx: Context, reason: string) {
    if (this.failure !== reason) {
      ctx.ui.notify(`PMK: ${reason}`, "warning");
      ctx.ui.setStatus("pmk", `PMK: ${reason}`);
    }
    this.failure = reason;
  }
  private contextWarning(ctx: Context, issue = "") {
    if (issue === this.contextIssue) return;
    this.contextIssue = issue;
    if (issue) ctx.ui.notify(`PMK: ${issue}`, "warning");
    ctx.ui.setStatus("pmk-context", issue ? `PMK: ${issue}` : undefined);
  }
  private fallback(ctx: Context, reason: string) {
    this.totals.fallbacks++;
    this.lastCheckpoint = `fallback: ${reason}`;
    this.warn(ctx, `${reason}; native fallback (outside PMK budget)`);
    return undefined;
  }
  get active() {
    return !this.paused && !this.closed && !this.otherOwner;
  }
  private clearWake() {
    clearTimeout(this.wake);
    this.wake = undefined;
    this.wakeAt = null;
  }
  private schedule(ctx: Context, delay: number) {
    const at = Date.now() + delay;
    if (this.wakeAt !== null && this.wakeAt <= at) return;
    this.clearWake();
    this.wakeAt = at;
    this.wake = setTimeout(() => {
      this.clearWake();
      const wake = () => {
        if (
          this.active &&
          !this.blocked &&
          this.access.valid(ctx) &&
          ctx.sessionManager.getLeafId() === this.leaf
        )
          this.maintain(ctx, true);
      };
      if (this.task) void this.task.then(wake);
      else wake();
    }, delay);
    this.wake.unref();
  }
  private resume(ctx: Context) {
    if (!this.active || this.blocked || this.busy || this.workerFailures >= 2) return;
    if (!this.queue.lag) {
      this.clearWake();
      return;
    }
    this.schedule(ctx, Math.max(100, this.retryAt - Date.now() + 1));
  }
  // Imports hold exclusive runtime access. Only an actual provider dispatch
  // followed by commit can close the circuit, not a local outcome or cache hit.
  private async attempt(
    ctx: Context,
    kernel: Kernel,
    signal: AbortSignal,
    force: boolean,
    dispatched: () => number,
  ) {
    const [head] = kernel.db.pending(1);
    if (!head) return false;
    const local = mechanical(head);
    if (!local && Date.now() < this.retryAt) return false;
    this.probing = this.workerFailures >= 2 && !local;
    const before = dispatched();
    try {
      const progress = await kernel.run(
        signal,
        force || !!this.workerFailures,
        !this.workerFailures,
        kernel === this.kernel,
      );
      if (progress && dispatched() > before && this.workerFailures) {
        this.workerFailures = this.retryAt = 0;
        this.clearWake();
        this.failure = "";
        ctx.ui.setStatus("pmk", undefined);
      }
      return progress;
    } catch (error) {
      if (
        !this.active ||
        !this.access.valid(ctx) ||
        (this.blocked && kernel === this.kernel) ||
        signal.aborted ||
        (error instanceof WorkerFailure && error.code === "aborted")
      ) {
        if (this.probing && dispatched() > before) this.retryAt = Date.now() + probeDelay;
        throw new WorkerFailure("aborted");
      }
      if (local) {
        this.warn(ctx, "local archival unavailable");
        throw new WorkerFailure("commit");
      }
      const failure = error instanceof WorkerFailure ? error : new WorkerFailure("job");
      this.lastFailure = failure.code;
      this.workerFailures++;
      this.clearWake();
      if (this.workerFailures === 1) {
        this.retryAt = Date.now() + retryDelay;
        if (!this.blocked) this.schedule(ctx, retryDelay + 1);
        this.warn(ctx, `${failure.message}; one retry scheduled`);
      } else {
        this.retryAt = Date.now() + probeDelay;
        this.warn(ctx, `${failure.message}; worker circuit open; probe on later activity after cooldown`);
      }
      throw failure;
    } finally {
      this.probing = false;
    }
  }
  // Maintenance and a simultaneous checkpoint await and count one transaction.
  private extract(ctx: Context, signal: AbortSignal, force: boolean, automatic: boolean) {
    if (this.extraction) return this.extraction;
    if (automatic && this.workerFailures >= 2) return false;
    this.extraction = this.attempt(ctx, this.kernel, signal, force, () => this.kernel.metrics.calls)
      .then((progress) => {
        if (progress && !this.closed && this.recoveryThrough !== undefined) this.checkRecovery(ctx);
        return progress;
      })
      .catch(() => false)
      .finally(() => {
        this.extraction = undefined;
      });
    return this.extraction;
  }
  maintain(ctx: Context, automatic = false) {
    if (!this.active || this.blocked || this.busy || !this.access.valid(ctx)) return;
    if (this.task) {
      // Navigation or a fresh kick can race the cancelled job's finalizer.
      if (!this.extraction && this.queue.lag) this.resume(ctx);
      return;
    }
    this.task = this.maintainBatch(ctx, automatic).finally(() => {
      this.task = undefined;
    });
  }
  private async maintainBatch(ctx: Context, automatic: boolean) {
    try {
      for (let i = 0; i < 4 && !this.blocked && !this.busy && this.active && this.queue.lag; i++) {
        let force = this.recoveryThrough !== undefined;
        if (!force && !this.extraction && !this.workerFailures && !this.kernel.triggered()) {
          // The deadline belongs to the oldest piece, not the most recent
          // kick. New activity cannot postpone it or spend another idle call.
          const delay = Math.max(this.queue.due, this.nextTail) - Date.now();
          if (delay > 0) {
            this.schedule(ctx, delay);
            return;
          }
          this.nextTail = Date.now() + tailDelay;
          force = true;
        }
        if (!this.workerFailures) this.clearWake();
        const generation = this.db.generation;
        if (!(await this.extract(ctx, this.controller.signal, force, automatic))) {
          if (this.active && this.db.generation !== generation) this.resume(ctx);
          return;
        }
      }
      this.resume(ctx);
    } catch {
      if (this.active) this.warn(ctx, "maintenance unavailable");
    }
  }
  turn(message: unknown) {
    const m = message as { role: string; usage: Parameters<typeof report>[1] };
    if (m.role === "assistant" && m.usage) {
      report(this.totals.main, m.usage);
      if (this.disableRecall && (message as { stopReason?: string }).stopReason === "stop")
        this.disableRecall = false;
      if (this.post) {
        this.post = false;
        this.totals.postInput = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
      }
    }
  }
  // Manual ctx.compact() aborts an active run. A turn-end draft instead
  // preserves Pi's natural continuation, tool ordering and two-phase commit.
  async pressure(e: TurnEndEvent, ctx: Context, pi: ExtensionAPI) {
    if (
      !this.active ||
      this.busy ||
      this.blocked ||
      this.draft ||
      this.candidate ||
      e.entries.length ||
      ctx.signal?.aborted ||
      e.message.role !== "assistant" ||
      !["toolUse", "stop"].includes(e.message.stopReason)
    )
      return;
    const policy = pi.getSettings?.().compaction;
    if (policy?.enabled === false || !ctx.model) return;
    // Include the visible floor as well as usage: a single large result can
    // outrun a previous provider receipt, especially with multibyte text.
    const { contextWindow: window, unmanaged } = contextEstimate(ctx, e.context.contextMessages);
    const tokens = unmanaged - 1024;
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const reserve = Math.min(this.c.outputReserveTokens, ctx.model.maxTokens || this.c.outputReserveTokens);
    const full = Math.floor(window * (1 - this.c.tokenSafetyMarginRatio)) - reserve - 1024;
    const threshold = full - Math.min(this.c.managedMaxTokens, Math.floor(full / 3));
    if (full <= 0 || tokens < threshold || (tokens < this.nextPressureCheck && this.db.pending(1).length))
      return;
    const entries = ctx.sessionManager.getBranch();
    const start = entries.findLastIndex((x) => x.type === "compaction") + 1;
    const { firstKeptEntryIndex: at } = findCutPoint(
      entries,
      start,
      entries.length,
      Math.max(1, Math.min(policy?.keepRecentTokens ?? 16384, Math.floor(threshold / 4))),
    );
    if (at <= start || !entries[at]) return;
    // Leave room for the next attempt, without paying catch-up on every turn
    // during an outage or when the current tool batch alone fills the window.
    this.nextPressureCheck = tokens + Math.min(4096, Math.floor(window / 20));
    const result = await this.checkpoint(entries, entries[at].id, tokens, ctx.signal, ctx, pi, true);
    if (!result) return;
    const { summary, firstKeptEntryId, details } = result.compaction;
    return { entries: [{ type: "compaction" as const, summary, firstKeptEntryId, details }] };
  }
  async compact(
    e: SessionBeforeCompactEvent,
    ctx: Context,
    pi: ExtensionAPI,
  ): Promise<SessionBeforeCompactResult | undefined> {
    if (this.blocked) return { cancel: true as const };
    if (!this.active || this.busy) return;
    if (e.reason === "overflow") this.disableRecall = true;
    if (e.customInstructions) return this.fallback(ctx, "custom instructions");
    return this.checkpoint(
      e.branchEntries,
      e.preparation.firstKeptEntryId,
      e.preparation.tokensBefore,
      e.signal,
      ctx,
      pi,
      false,
    );
  }
  private async checkpoint(
    entries: SessionEntry[],
    kept: string,
    tokensBefore: number,
    abort: AbortSignal | undefined,
    ctx: Context,
    pi: ExtensionAPI,
    early: boolean,
  ) {
    const decline = (reason: string) => {
      if (early) {
        this.lastCheckpoint = `deferred: ${reason}`;
        this.totals.deferred++;
      } else this.fallback(ctx, reason);
      return undefined;
    };
    const start = performance.now();
    this.busy = true;
    const end = Date.now() + this.c.compactionCatchUpTimeoutMs;
    const remaining = () =>
      Math.min(end - Date.now(), this.c.compactionCatchUpTimeoutMs - (performance.now() - start));
    // Only the wait belongs to the checkpoint. A healthy shared job keeps
    // its original deadline, lease and branch fence after we stop waiting.
    const timeout = AbortSignal.timeout(this.c.compactionCatchUpTimeoutMs);
    const signal = AbortSignal.any([...(abort ? [abort] : []), this.controller.signal]);
    const cancel = () => this.kernel.abort();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.sync(ctx);
      if (this.otherOwner) return decline("other compactor detected");
      const leaf = this.leaf;
      if (!leaf || !validBoundary(entries, kept)) return decline("unsafe boundary");
      for (let i = 0; i < this.c.compactionCatchUpMaxChunks && this.queue.lag; i++) {
        signal.throwIfAborted();
        if (timeout.aborted || remaining() <= 0) return decline("checkpoint deadline");
        if (
          !this.extraction &&
          remaining() < this.kernel.expectedServiceMs &&
          !mechanical(this.db.pending(1)[0])
        )
          return decline("insufficient catch-up time");
        const job = this.extract(ctx, this.controller.signal, true, false);
        if (!job || !(await abortable(job, timeout))) break;
      }
      if (this.db.pending(1).length || leaf !== ctx.sessionManager.getLeafId() || this.closed || this.paused)
        return decline("incomplete coverage");
      const unmanaged = keptEstimate(entries, kept, ctx.getSystemPrompt(), pi.getAllTools());
      if (early && unmanaged >= tokensBefore * 0.8) return decline("insufficient reduction");
      const window = Math.min(
        ctx.model?.contextWindow ?? 0,
        ctx.getContextUsage?.()?.contextWindow ?? Infinity,
      );
      const budget = headroom(this.c, window, unmanaged, ctx.model?.maxTokens);
      this.kernel.reset();
      const p = this.kernel.project(budget);
      signal.throwIfAborted();
      if (timeout.aborted || remaining() <= 0) return decline("checkpoint deadline");
      if (p.blocked) return decline(p.blockedBy === "headroom" ? noRoom : anchorsBlocked);
      const key = owner(leaf, kept, p.summary);
      this.db.saveCheckpoint({ key, leaf, summary: p.summary, kept });
      this.lastCheckpoint = "awaiting confirmation";
      if (early) this.draft = key;
      else this.candidate = key;
      return {
        compaction: {
          summary: p.summary,
          firstKeptEntryId: kept,
          tokensBefore,
          details: { pmk: key, pmkPolicy: this.checkpointPolicy(key) },
        },
      };
    } catch {
      return decline(timeout.aborted ? "checkpoint deadline" : "checkpoint unavailable");
    } finally {
      this.busy = false;
      signal.removeEventListener("abort", cancel);
      if (!signal.aborted) this.resume(ctx);
      this.totals.compactionMs += performance.now() - start;
    }
  }
  confirm(ctx: Context, failed = false) {
    this.sync(ctx);
    const key = this.candidate;
    this.candidate = undefined;
    if (!key) {
      this.resume(ctx);
      return;
    }
    if (failed || this.db.checkpoint()?.key !== key) {
      this.lastCheckpoint = failed ? "failed" : "other compactor";
      this.db.cancel(key);
      this.warn(ctx, failed ? "compaction failed" : "other compactor detected; paused");
      if (!failed) {
        this.otherOwner = true;
        this.paused = true;
        this.kernel.abort();
      }
    } else {
      this.lastCheckpoint = "confirmed";
      this.totals.compactions++;
      this.post = true;
    }
  }
  // Only the full transcript tells us if the inherited summary is safe.
  // Join work already in progress, never start or cancel a worker for a request.
  private async joinRecovery(e: ContextWithSystemEvent, ctx: Context) {
    const generation = this.db.generation,
      leaf = this.leaf;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), Math.min(15000, this.c.compactionCatchUpTimeoutMs));
    const signal = AbortSignal.any([
      deadline.signal,
      this.controller.signal,
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    try {
      while (this.recoveryThrough !== undefined && this.extraction) {
        if (!(await abortable(this.extraction, signal))) break;
      }
    } catch {
      // Expiry is not a worker failure. Admission still requires a safe projection.
    } finally {
      clearTimeout(timer);
    }
    if (
      !this.active ||
      this.blocked ||
      !this.access.valid(ctx) ||
      ctx.signal?.aborted ||
      generation !== this.db.generation ||
      leaf !== ctx.sessionManager.getLeafId()
    ) {
      ctx.abort();
      return;
    }
    return this.context(e, ctx);
  }
  request(e: ContextWithSystemEvent, ctx: Context) {
    const result = this.admit(e, ctx, true);
    if (result === "join") return this.joinRecovery(e, ctx);
    return result;
  }
  context(e: ContextWithSystemEvent, ctx: Context) {
    const result = this.admit(e, ctx, false);
    if (result !== "join") return result;
  }
  private admit(e: ContextWithSystemEvent, ctx: Context, join: boolean) {
    if (this.blocked) {
      ctx.abort();
      return;
    }
    if (!this.active) return;
    this.sync(ctx);
    if (!this.active) return;
    const messages = e.messages.filter(
      (m) =>
        !(
          m.role === "custom" &&
          m.customType === marker &&
          (m.details as { pmk?: boolean } | undefined)?.pmk === true
        ),
    );
    const owned = messages.find(
      (m) =>
        m.role === "compactionSummary" &&
        this.owned !== undefined &&
        (m.summary === this.owned || m.summary === this.transient),
    );
    const estimate = contextEstimate(
      ctx,
      messages.filter((m) => m !== owned),
    );
    let budget = headroom(this.c, estimate.contextWindow, estimate.unmanaged, ctx.model?.maxTokens);
    // A large tool result or delayed extraction can cross the early trigger.
    // Only protected anchors can borrow from the transition reserve. Retain
    // at least 5% native safety and the entire output allowance. Never charge
    // the bridge to a larger budget or pretend a checkpoint was committed.
    const bridge = !!owned && budget < this.c.anchorsMaxTokens + RECALL_WRAP + 256;
    if (bridge) {
      const safe = headroom(
        { ...this.c, tokenSafetyMarginRatio: 0.05 },
        estimate.contextWindow,
        estimate.unmanaged,
        ctx.model?.maxTokens,
      );
      budget = Math.max(budget, Math.min(this.c.anchorsMaxTokens, safe));
    }
    const unsafe =
      owned &&
      this.recoveryThrough !== undefined &&
      (!this.matchingPolicy || this.db.epoch || cost(this.owned!) + SUMMARY_WRAP > budget);
    if (unsafe && join && this.extraction && !ctx.signal?.aborted) return "join" as const;
    if (bridge) this.totals.pressureRequests++;
    Object.assign(this.totals, estimate, { managed: 0, managedBudget: budget });
    // A fork or a missing sidecar can inherit a PMK checkpoint before its
    // evidence has been reprocessed. Never replace it with an empty frontier.
    if (owned && this.recoveryThrough !== undefined) {
      if (unsafe) {
        this.contextWarning(ctx, recoveryPending);
        ctx.abort();
      } else {
        this.contextWarning(ctx);
        this.totals.managed = cost(this.owned!) + SUMMARY_WRAP;
      }
      return;
    }
    if (!owned && budget <= RECALL_WRAP) {
      this.contextWarning(ctx, `${noRoom}; optional recall skipped`);
      return messages.length === e.messages.length ? undefined : { messages };
    }
    const p = this.kernel.project(
      bridge ? budget : budget - (owned ? RECALL_WRAP : 0),
      undefined,
      !!owned,
      bridge,
      () => nativeDigests(messages.slice(-64).filter((m) => m !== owned)),
    );
    if (p.blocked) {
      this.contextWarning(ctx, p.blockedBy === "headroom" ? noRoom : anchorsBlocked);
      if (owned) ctx.abort();
      return;
    }
    this.contextWarning(ctx, bridge ? "context pressure; protected references only" : "");
    // Never rewrite the expensive prefix just because relevance, a task or
    // an interpretation changed. The stored checkpoint remains self-contained;
    // requests use a protected header plus one replaceable late block.
    const allowed = !bridge && !this.disableRecall && !this.workerFailures;
    if (allowed && p.recovery) {
      this.totals.readRoutes += p.recovery.reads;
      this.totals.updates += p.recovery.updates;
      this.totals.continuations += p.recovery.continuations;
      this.totals.suppressed += p.recovery.suppressed;
    }
    if (allowed && p.recall) {
      this.totals.recallRequests++;
      const project = p.ids.filter(
        (id) => id.startsWith("project:") || id.startsWith("link:project:"),
      ).length;
      if (project) this.totals.projectRequests++;
      this.totals.projectItems += project;
    }
    const recall = (owned && !bridge ? p.summary.slice(p.header.length) : "") + (allowed ? p.recall : "");
    const used = (owned ? cost(p.header) + SUMMARY_WRAP : 0) + (recall ? cost(recall) + RECALL_WRAP : 0);
    if (used > budget) throw Error("aggregate overflow");
    if (owned) this.transient = p.header;
    this.totals.managed = used;
    if (!owned && !recall && messages.length === e.messages.length) return;
    const updated = messages.map((m) =>
      m === owned && m.role === "compactionSummary" ? { ...m, summary: p.header } : m,
    );
    if (recall)
      updated.push({
        role: "custom",
        customType: marker,
        content: recall,
        display: false,
        timestamp: 0,
        details: { pmk: true },
      });
    return { messages: updated };
  }
  // Avoid scanning an entire branch for diagnostics. A tree change or a
  // missing/long suffix has unknown lag until the next reconciliation.
  private evidenceLag(ctx: Context) {
    if (!this.access.valid(ctx)) return null;
    const sm = ctx.sessionManager;
    const leaf = this.db.leaf;
    let at = sm.getLeafId();
    for (let n = 0; n <= 256; n++) {
      if (at === leaf) return n;
      if (!at) break;
      const entry = sm.getEntry(at);
      if (!entry) break;
      at = entry.parentId;
    }
    return null;
  }
  projectLookup(hit: boolean) {
    this.totals.projectLookups++;
    if (hit) this.totals.projectLookupHits++;
  }
  status(ctx: Context) {
    const {
      entries: evidenceCoverage,
      coverage: semanticCoverage,
      lag: semanticLag,
      ...stats
    } = this.db.stats();
    const state = this.probing
      ? "half-open"
      : this.workerFailures >= 2
        ? "open"
        : this.workerFailures
          ? "backoff"
          : "closed";
    const batch = this.progress?.batch;
    const inFlight = this.blocked && batch && batch.elapsedMs === undefined;
    return {
      active: this.active && this.access.valid(ctx),
      conflict: this.otherOwner,
      paused: this.paused,
      recovering: this.recoveryThrough !== undefined,
      importing: this.blocked,
      import: inFlight ? { ...this.progress, inFlightMs: Date.now() - batch.startedAt } : this.progress,
      projectGeneration: this.project?.session,
      model: ctx.model?.id,
      workerModel: this.kernel.worker.name,
      workerReasoning: this.c.worker.reasoning,
      session: hash(this.db.session).slice(0, 12),
      archiveBytes: this.file === ":memory:" ? null : statSync(this.file).size,
      ...stats,
      evidenceCoverage,
      evidenceLag: this.evidenceLag(ctx),
      semanticCoverage,
      semanticLag,
      extractionState: !semanticLag
        ? "covered"
        : this.extraction
          ? "running"
          : this.blocked
            ? "deferred by import"
            : this.workerFailures
              ? "deferred by worker health"
              : stats.failures
                ? "failed job pending"
                : this.recoveryThrough !== undefined
                  ? "recovering"
                  : this.kernel.triggered()
                    ? "ready"
                    : "below trigger",
      queue: {
        ...this.queue.report(!!this.extraction && !this.workerFailures),
        attemptMs:
          this.kernel.metrics.attemptAt === null
            ? null
            : Math.max(0, Date.now() - this.kernel.metrics.attemptAt),
        wakeAt: this.wakeAt,
      },
      lastCheckpoint: this.lastCheckpoint,
      workerHealth: {
        state,
        consecutiveFailures: this.workerFailures,
        lastFailure: this.lastFailure,
        retryAt: this.retryAt || null,
      },
      ...this.totals,
      metrics: this.kernel.metrics,
      reason: this.failure || this.contextIssue,
      contextIssue: this.contextIssue || null,
      optionalRecall:
        this.active &&
        !this.blocked &&
        this.recoveryThrough === undefined &&
        !this.disableRecall &&
        !this.workerFailures &&
        !this.contextIssue,
    };
  }
  private audience(ctx: Context) {
    const parent = ctx.sessionManager.getHeader()?.parentSession,
      first = ctx.sessionManager.getBranch()[0];
    return {
      session: this.db.session,
      parentFileHash: parent ? hash(parent) : undefined,
      rootEvent: first ? hash(first.id) : undefined,
    };
  }
  async loadProject(ctx: Context) {
    const { identity } = await identify(this.access.root);
    if (!existsSync(join(this.access.parent, "projects", hash(identity), "catalog.sqlite"))) return;
    if (this.closed || !this.access.valid(ctx)) return;
    const catalog = new Generations(this.access.parent, identity);
    try {
      const project = catalog.open(this.audience(ctx));
      this.project?.close();
      this.project = project;
      this.kernel.attach(project, (id) => {
        // Use only reference hints from finalized visible project lookups.
        // Never ingest tool output as fresh evidence or reuse remembered prose.
        const entry = ctx.sessionManager.getEntry(id);
        if (entry?.type !== "message" || entry.message.role !== "toolResult") return [];
        const m = entry.message;
        if (m.isError || ("excludeFromContext" in m && m.excludeFromContext)) return [];
        const details = (
          m.toolName === "pmk_recall"
            ? m.details
            : (m.details as { pmkNested?: unknown } | undefined)?.pmkNested
        ) as { projectRefs?: unknown } | undefined;
        const refs = details?.projectRefs;
        return Array.isArray(refs)
          ? refs
              .slice(0, 8)
              .filter((s): s is string => typeof s === "string" && /^[dp][a-f0-9]{64}#\d{1,6}$/.test(s))
          : [];
      });
      const p = catalog.progress;
      this.progress =
        p && ["awaiting confirmation", "extracting", "validating"].includes(p.phase)
          ? { ...p, phase: "interrupted" }
          : p;
    } finally {
      catalog.close();
    }
  }
  async importProject(ctx: Context, selection: ImportSelection) {
    if (!this.active || !this.access.valid(ctx) || this.blocked || this.busy || !ctx.hasUI || !ctx.isIdle())
      throw Error("import not available");
    if (Date.now() < this.retryAt)
      return `Import deferred: worker cooling down until ${new Date(this.retryAt).toISOString()}. No files scanned.`;
    const controller = new AbortController();
    this.importing = controller;
    const signal = AbortSignal.any([
      controller.signal,
      this.controller.signal,
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    let unlisten: (() => void) | undefined;
    let tick: NodeJS.Timeout | undefined;
    const display = (p: Progress) => {
      const wait = Math.ceil((this.retryAt - Date.now()) / 1000);
      const batch = p.batch;
      const activity =
        wait > 0
          ? `retry in ${wait}s`
          : batch && batch.elapsedMs === undefined
            ? `${batch.slots} slots · ${Math.floor((Date.now() - batch.startedAt) / 1000)}s`
            : `indexed ${p.indexed ?? 0}`;
      const line = `PMK import: ${p.phase} · ${p.processed ?? 0}/${p.total ?? "?"} processed · ${p.calls ?? 0} calls · ${activity} · Esc cancels`;
      ctx.ui.setStatus("pmk", line);
      // The TUI can queue commands and hide/truncate footer status. Keep
      // progress visible independently of editor state or Enter encodings.
      if (ctx.mode === "tui" && p.phase === "extracting")
        ctx.ui.setWidget?.("pmk-import", [
          line,
          `Indexed ${p.indexed ?? 0} · reused ${p.reused ?? 0} · repairs ${p.repairs ?? 0} · reductions ${p.reductions ?? 0} · last rejection ${p.lastRejection ?? "none"}`,
        ]);
    };
    try {
      await this.kernel.settle();
      if (ctx.mode === "tui") {
        unlisten = ctx.ui.onTerminalInput((data) => {
          if (data === "\x1b" || data === "\x03") {
            controller.abort();
            return { consume: true };
          }
          // Pi's idle input loop awaits the import handler before dispatching
          // another command. Handle only exact status + Enter while it waits.
          if (
            this.progress?.phase !== "awaiting confirmation" &&
            ["\r", "\x1b[13u", "\x1b[13;1u", "\x1b[13;1:1u"].includes(data) &&
            ctx.ui.getEditorText?.().trim() === "/pmk:status"
          ) {
            ctx.ui.setEditorText("");
            ctx.ui.notify(formatStatus(this.status(ctx)), "info");
            return { consume: true };
          }
        });
        tick = setInterval(() => {
          if (!signal.aborted && this.progress?.phase === "extracting") display(this.progress);
        }, 1000);
        tick.unref();
      }
      const result = await bootstrap({
        parent: this.access.parent,
        cwd: this.access.root,
        sessionDir: ctx.sessionManager.getSessionDir(),
        ...selection,
        agentDir: getAgentDir(),
        audience: this.audience(ctx),
        config: this.c,
        worker: this.kernel.worker,
        price: this.kernel.worker.price,
        signal,
        runBatch: async (kernel, dispatched) => {
          const run = () => this.attempt(ctx, kernel, signal, true, dispatched);
          try {
            return await run();
          } catch (error) {
            if (this.workerFailures !== 1 || signal.aborted || !this.active || !this.access.valid(ctx))
              throw error;
            await timers.setTimeout(Math.max(1, this.retryAt - Date.now() + 1), undefined, { signal });
            signal.throwIfAborted();
            return run();
          }
        },
        report: (p) => {
          this.progress = p;
          display(p);
        },
        confirm: async (p) => {
          const estimate = p.estimatedUSD === null ? "unknown" : `$${p.estimatedUSD.toFixed(4)}`;
          const ok = await ctx.ui.confirm(
            "Import project memory?",
            [
              `Project: ${JSON.stringify(p.root)}`,
              ...(p.paths.length
                ? [
                    p.manifest
                      ? `Manifest: ${JSON.stringify(p.manifest.path)} · ${p.paths.length} distinct file${p.paths.length === 1 ? "" : "s"}\nSHA-256: ${p.manifest.digest}\nConfirm only if you reviewed this list.`
                      : `Paths: ${p.paths.map((path) => JSON.stringify(path)).join(", ")}`,
                    `${p.documents} documents: ${p.added} new, ${p.modified} changed, ${p.unchanged} unchanged; ${p.removed} prior documents will leave this scope. ${p.skipped} skipped.`,
                    "Plain text includes source code regardless of extension. Other imported paths and Pi history will be preserved.",
                  ]
                : [
                    `${p.sessions} historical Pi sessions; ${p.skipped} skipped. Current session stays separate. Imported documents will be preserved.`,
                  ]),
              `${p.unique} events, ${p.duplicates} duplicates, ~${p.bytes} bytes.`,
              `Worker ${p.worker} (reasoning: ${this.c.worker.reasoning}): ~${p.estimatedCalls} cold calls, ~${p.estimatedInput} input / ${p.estimatedOutput} output tokens, estimated USD ${estimate}.`,
              ...(p.denseOutput !== undefined
                ? [
                    `Dense selection scenario: ~${p.denseOutput} output tokens, total USD ${p.denseUSD == null ? "unknown" : `$${p.denseUSD.toFixed(4)}`} if all eligible selections are used.`,
                  ]
                : []),
              `Illustrative at 3 bytes/token${p.paths.length ? ", sparse estimate ~1 passage/KiB, 18 bytes per selection" : ", response assumed half full"}. Not a ceiling: excludes reasoning, retries and adaptive resizing. Reuse, pricing and actual billing may vary.`,
              "The provider will receive potentially sensitive content. Confirm only if authorized.",
              p.resume ? "Resume staged work." : "A new generation will be staged.",
              "Future sessions in this project can read imported history.",
            ].join("\n"),
            { signal },
          );
          if (ok && ctx.mode === "rpc")
            void ctx.ui
              .confirm("Cancel import?", "Choose yes to cancel. Otherwise wait for completion.", { signal })
              .then((cancel) => {
                if (cancel) controller.abort();
              })
              .catch(() => controller.abort());
          return ok;
        },
      });
      if (this.progress?.phase === "empty")
        return selection.manifest || selection.paths?.length
          ? "No eligible documents. Existing memory unchanged."
          : "No eligible historical sessions. Existing memory unchanged.";
      if (this.progress?.phase !== "cancelled") await this.loadProject(ctx);
      return this.progress?.phase === "cancelled"
        ? "Cancelled; previous memory retained."
        : result.changed
          ? "Project memory activated."
          : "Already current.";
    } catch (error) {
      this.progress = { ...this.progress, phase: signal.aborted ? "cancelled" : "failed" };
      if (signal.aborted) return "Cancelled; previous memory retained.";
      if (error instanceof WorkerFailure)
        return `Import stopped (${error.message}); previous memory retained. Check /pmk:status before resuming.`;
      throw error;
    } finally {
      controller.abort();
      clearInterval(tick);
      unlisten?.();
      this.importing = undefined;
      this.resume(ctx);
      if (ctx.mode === "tui") ctx.ui.setWidget?.("pmk-import", undefined);
      ctx.ui.setStatus("pmk", undefined);
    }
  }
}
