import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionContext as Context,
  ContextWithSystemEvent,
  ExtensionAPI,
  SessionBeforeCompactEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { type Access, workerModel } from "./access.js";
import type { Config } from "./config.js";
import { identify } from "./discovery.js";
import { Generations, type Progress, privateDirectory } from "./generations.js";
import { bootstrap } from "./import.js";
import { Kernel } from "./kernel.js";
import { headroom, RECALL_WRAP, SUMMARY_WRAP } from "./projection.js";
import { cost, hash, toSource } from "./source.js";
import { SqliteStore } from "./sqlite.js";
import type { Worker } from "./worker.js";

const marker = "pmk:recall:v1";
const size = (v: unknown) => cost(JSON.stringify(v));
const owner = (leaf: string | null, kept: string, summary: string) =>
  hash(JSON.stringify(["pmk/1", leaf, kept, summary]));
export function validBoundary(entries: SessionEntry[], kept: string) {
  const pending = new Set<string>();
  let found = false;
  for (const e of entries) {
    if (e.id === kept) {
      if (pending.size) return false;
      found = true;
    }
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "assistant") {
      for (const b of m.content) if (b.type === "toolCall") pending.add(b.id);
    }
    if (m.role === "toolResult" && !pending.delete(m.toolCallId)) return false;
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
      if (!access.valid(ctx)) throw Error("permission changed");
      const response = await ctx.modelRegistry.complete(
        model,
        { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
        {
          maxTokens: Math.min(maxTokens, model.maxTokens),
          signal,
          maxRetries: 0,
          cacheRetention: "none",
          sessionId: randomUUID(),
        },
      );
      report(totals, response.usage);
      if (response.stopReason !== "stop") throw Error("worker incomplete");
      return response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
    },
  };
}
export class Runtime {
  readonly db: SqliteStore;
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
  private transient?: string;
  private recovering = false;
  private candidate?: string;
  private cooling = 0;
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
    compactionMs: 0,
    managed: 0,
    unmanaged: 0,
    postInput: 0,
  };
  private post = false;
  constructor(
    ctx: Context,
    readonly c: Config,
    readonly access: Access,
  ) {
    if (!access.valid(ctx)) throw Error("permission changed");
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
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private observe(e: SessionEntry) {
    const s = toSource(e, this.c);
    this.db.append(s);
    if (e.type !== "compaction") return;
    this.transient = undefined;
    this.owned =
      s.checkpoint?.key === owner(e.parentId, e.firstKeptEntryId, e.summary) && e.summary.startsWith("PMK/1")
        ? e.summary
        : undefined;
    if (e.fromHook && !this.owned) {
      this.otherOwner = true;
      this.kernel.abort();
    }
  }
  sync(ctx: Context, full = false) {
    if (!this.access.valid(ctx)) throw Error("permission changed");
    const sm = ctx.sessionManager;
    if (sm.getSessionId() !== this.db.session) throw Error("scope changed");
    const leaf = sm.getLeafId();
    if (!full && this.leaf === leaf) return;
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
    if (reset) this.recovering = !!this.owned && !this.db.checkpoint();
    this.kernel.advance();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.wake);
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
  private fallback(ctx: Context, reason: string) {
    this.totals.fallbacks++;
    this.warn(ctx, `${reason}; native fallback (outside PMK budget)`);
  }
  get active() {
    return !this.paused && !this.closed && !this.otherOwner;
  }
  maintain(ctx: Context) {
    if (
      !this.active ||
      this.blocked ||
      this.task ||
      this.busy ||
      Date.now() < this.cooling ||
      !this.access.valid(ctx)
    )
      return;
    const k = this.kernel;
    this.task = (async () => {
      let full = false;
      try {
        for (let i = 0; i < 4 && !this.blocked && !this.busy && this.active; i++) {
          if (!(await k.run(this.controller.signal, this.recovering || !!this.cooling))) break;
          full = i === 3;
          this.cooling = 0;
          this.failure = "";
          ctx.ui.setStatus("pmk", undefined);
        }
      } catch {
        if (!this.blocked && !this.closed && !this.busy && !this.paused) {
          this.cooling = Date.now() + 60000;
          this.warn(ctx, "worker unavailable; native fallback, retry scheduled");
          clearTimeout(this.wake);
          this.wake = setTimeout(() => this.maintain(ctx), 60001);
          this.wake.unref();
        }
      } finally {
        this.task = undefined;
        if (
          (this.recovering || full) &&
          this.active &&
          !this.blocked &&
          !this.busy &&
          !this.cooling &&
          this.db.pending(1).length
        ) {
          clearTimeout(this.wake);
          this.wake = setTimeout(() => this.maintain(ctx), 100);
          this.wake.unref();
        }
      }
    })();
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
  async compact(e: SessionBeforeCompactEvent, ctx: Context, pi: ExtensionAPI) {
    if (this.blocked) return { cancel: true as const };
    if (!this.active) return;
    const start = performance.now();
    this.busy = true;
    const expired = () => performance.now() - start >= this.c.compactionCatchUpTimeoutMs;
    const timeout = AbortSignal.timeout(this.c.compactionCatchUpTimeoutMs),
      signal = AbortSignal.any([timeout, e.signal, this.controller.signal]);
    const cancel = () => this.kernel.abort();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      this.sync(ctx);
      if (this.otherOwner) return this.fallback(ctx, "other compactor detected");
      const leaf = this.leaf;
      const { firstKeptEntryId: kept, tokensBefore } = e.preparation;
      if (e.reason === "overflow") this.disableRecall = true;
      if (!leaf || e.customInstructions || !validBoundary(e.branchEntries, kept))
        return this.fallback(ctx, "unsafe boundary or custom instructions");
      if (this.cooling > Date.now()) return this.fallback(ctx, "worker cooling down");
      for (let i = 0; i < this.c.compactionCatchUpMaxChunks && this.db.pending(1).length; i++) {
        signal.throwIfAborted();
        if (expired()) throw Error("deadline");
        if (!(await this.kernel.run(signal))) break;
      }
      if (this.db.pending(1).length || leaf !== ctx.sessionManager.getLeafId() || this.closed || this.paused)
        return this.fallback(ctx, "incomplete coverage");
      const suffix = e.branchEntries
        .slice(e.branchEntries.findIndex((x) => x.id === kept))
        .filter((x) => x.type === "message" || x.type === "custom_message");
      const unmanaged = size(suffix) + cost(ctx.getSystemPrompt()) + size(pi.getAllTools()) + 1024;
      const budget = headroom(this.c, ctx.model?.contextWindow ?? 0, unmanaged, ctx.model?.maxTokens);
      this.kernel.reset();
      const p = this.kernel.project(budget);
      signal.throwIfAborted();
      if (expired()) throw Error("deadline");
      if (p.blocked) return this.fallback(ctx, "protected overflow; review @anchors");
      const key = owner(leaf, kept, p.summary);
      this.db.saveCheckpoint({ key, leaf, summary: p.summary, kept });
      this.candidate = key;
      return {
        compaction: { summary: p.summary, firstKeptEntryId: kept, tokensBefore, details: { pmk: key } },
      };
    } catch {
      return this.fallback(ctx, "checkpoint unavailable");
    } finally {
      this.busy = false;
      signal.removeEventListener("abort", cancel);
      this.totals.compactionMs += performance.now() - start;
    }
  }
  confirm(ctx: Context, failed = false) {
    this.sync(ctx);
    const key = this.candidate;
    this.candidate = undefined;
    if (!key) return;
    if (failed || this.db.checkpoint()?.key !== key) {
      this.db.cancel(key);
      this.warn(ctx, failed ? "compaction failed" : "other compactor detected; paused");
      if (!failed) {
        this.otherOwner = true;
        this.paused = true;
        this.kernel.abort();
      }
    } else {
      if (this.cooling <= Date.now()) this.cooling = 0;
      this.totals.compactions++;
      this.post = true;
    }
  }
  context(e: ContextWithSystemEvent, ctx: Context) {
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
    const unmanaged = size(messages.filter((m) => m !== owned)) + 1024;
    this.totals.unmanaged = unmanaged;
    this.totals.managed = 0;
    const budget = headroom(this.c, ctx.model?.contextWindow ?? 0, unmanaged, ctx.model?.maxTokens);
    // A fork or a missing sidecar can inherit a PMK checkpoint before its
    // evidence has been reprocessed. Never replace it with an empty frontier.
    if (owned && this.recovering) {
      if (this.db.pending(1).length) {
        if (this.db.epoch || cost(this.owned!) + SUMMARY_WRAP > budget) {
          this.warn(ctx, "checkpoint recovery pending; choose a larger model or allow catch-up");
          ctx.abort();
        } else this.totals.managed = cost(this.owned!) + SUMMARY_WRAP;
        return;
      }
      this.recovering = false;
    }
    const p = this.kernel.project(budget, undefined, !!owned);
    if (p.blocked) {
      this.warn(ctx, "protected overflow; review @anchors or switch to larger model");
      if (owned) ctx.abort();
      return;
    }
    const allowed = !this.disableRecall && !this.cooling;
    const recall = allowed ? p.recall : "";
    const used = (owned ? cost(p.summary) + SUMMARY_WRAP : 0) + (recall ? cost(recall) + RECALL_WRAP : 0);
    if (used > budget) throw Error("aggregate overflow");
    if (owned) this.transient = p.summary;
    this.totals.managed = used;
    if (!owned && !recall && messages.length === e.messages.length) return;
    const updated = messages.map((m) =>
      m === owned && m.role === "compactionSummary" ? { ...m, summary: p.summary } : m,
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
  status(ctx: Context) {
    return {
      authorized: true,
      conflict: this.otherOwner,
      paused: this.paused,
      import: this.progress,
      projectGeneration: this.project?.session,
      model: ctx.model?.id,
      workerModel: this.kernel.worker.name,
      session: hash(this.db.session).slice(0, 12),
      archiveBytes: this.file === ":memory:" ? null : statSync(this.file).size,
      ...this.db.stats(),
      ...this.totals,
      metrics: this.kernel.metrics,
      reason: this.failure,
      optionalRecall: this.active && !this.disableRecall && !this.cooling,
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
      this.kernel.attach(project);
      const p = catalog.progress;
      this.progress =
        p && ["awaiting confirmation", "extracting", "validating"].includes(p.phase)
          ? { ...p, phase: "interrupted" }
          : p;
    } finally {
      catalog.close();
    }
  }
  async importProject(ctx: Context) {
    if (!this.active || !this.access.valid(ctx) || this.blocked || this.busy || !ctx.hasUI || !ctx.isIdle())
      throw Error("import not available");
    const controller = new AbortController();
    this.importing = controller;
    const signal = AbortSignal.any([
      controller.signal,
      this.controller.signal,
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    let unlisten: (() => void) | undefined;
    try {
      await this.kernel.settle();
      if (ctx.mode === "tui")
        unlisten = ctx.ui.onTerminalInput((data) => {
          if (data === "\x1b" || data === "\x03") {
            controller.abort();
            return { consume: true };
          }
        });
      const result = await bootstrap({
        parent: this.access.parent,
        cwd: this.access.root,
        sessionDir: ctx.sessionManager.getSessionDir(),
        audience: this.audience(ctx),
        config: this.c,
        worker: this.kernel.worker,
        price: this.kernel.worker.price,
        signal,
        report: (p) => {
          this.progress = p;
          ctx.ui.setStatus("pmk", `PMK import: ${p.phase} ${p.indexed ?? 0}/${p.total ?? "?"} · Esc cancels`);
        },
        confirm: async (p) => {
          const estimate = p.estimatedUSD === null ? "unknown" : `$${p.estimatedUSD.toFixed(4)}`;
          const ok = await ctx.ui.confirm(
            "Import project memory?",
            [
              `Project: ${JSON.stringify(p.root)}`,
              `${p.sessions} historical sessions, ${p.documents} artifacts; ${p.skipped} skipped. Current session stays separate.`,
              `${p.unique} events, ${p.duplicates} duplicates, ~${p.bytes} bytes.`,
              `Worker ${p.worker}: ~${p.estimatedCalls} calls, estimated USD ${estimate} (not a ceiling; retries and actual billing may vary).`,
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
        return "No eligible historical sessions or knowledge artifacts. Existing memory unchanged.";
      if (this.progress?.phase !== "cancelled") await this.loadProject(ctx);
      return this.progress?.phase === "cancelled"
        ? "Cancelled; previous memory retained."
        : result.changed
          ? "Project memory activated."
          : "Already current.";
    } catch (error) {
      this.progress = { ...this.progress, phase: signal.aborted ? "cancelled" : "failed" };
      if (signal.aborted) return "Cancelled; previous memory retained.";
      throw error;
    } finally {
      controller.abort();
      unlisten?.();
      this.importing = undefined;
      ctx.ui.setStatus("pmk", undefined);
    }
  }
}
