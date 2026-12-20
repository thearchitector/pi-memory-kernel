import { lstatSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { hash, type Source, split, toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { normalization } from "../src/text.js";
import { analyze, ancestry, entries, requireValid } from "../src/transcript.js";
import { instruction, protocol, type Worker } from "../src/worker.js";
import { fake } from "./fake.js";

export { analyze };

function annotate(s: Source) {
  if (s.role !== "toolResult") return;
  const body = split(s.text).next().value;
  if (!body) return;
  const words = Array.from(new Set(body.toLowerCase().match(/[a-z0-9]{7,40}/g)));
  if (words.length < 3) return;
  return { id: s.id, digest: hash(body), query: words.slice(0, 3).join(" ") };
}
type Selection = { leaf?: string; every?: number };
export async function replay(
  path: string,
  input: Awaited<ReturnType<typeof analyze>>,
  selection: Selection = {},
  worker: Worker = fake,
  state?: string,
) {
  const start = performance.now();
  const { selected, leaf } = ancestry(input, selection.leaf);
  const cfg = config();
  const settings = {
    version: "0.1.0",
    normalization,
    worker: worker.name,
    protocol,
    prompt: hash(instruction),
    budget: cfg.managedMaxTokens,
    every: selection.every ?? null,
    leafHash: hash(leaf),
    corpus: input.report.sha256,
  };
  const dir = state ?? mkdtempSync(join(tmpdir(), "pmk-replay-"));
  const scope = hash(JSON.stringify([settings, cfg]));
  const file = join(dir, `${scope}.db`);
  let active: SqliteStore | undefined;
  try {
    const db = new SqliteStore(file, scope);
    active = db;
    const resume = db.leaf;
    let skipping = resume !== null;
    const k = new Kernel(db, cfg, worker);
    let seen = 0,
      checkpoint = 0,
      blocked = 0,
      total = 0,
      violations = 0,
      compactions = 0,
      exact = 0,
      follow = 0;
    let target: ReturnType<typeof annotate>;
    let afterEntryId: string | undefined;
    const annotations: {
      at: number;
      reference: string;
      top5: boolean;
      next5: boolean;
      timeScoped: boolean;
    }[] = [];
    const queue: Source[] = [];
    function flush() {
      db.batch(() => {
        for (const s of queue) db.append(s);
      });
      queue.length = 0;
    }
    for await (const { e, stamp } of entries(path)) {
      if (!selected.has(e.id)) continue;
      requireValid(stamp === input.index.get(e.id)?.stamp);
      const s = toSource(e, cfg);
      seen++;
      if (!skipping) queue.push(s);
      if (s.target === target?.id && s.target) target = undefined;
      target ??= annotate(s);
      const compact = e.type === "compaction";
      if (compact) compactions++;
      // Never project a prefix against a database containing later FTS statistics.
      // Resume at the last append, including its possibly unfinished checkpoint.
      if (skipping) {
        skipping = s.id !== resume;
        // Never project a prefix against a database containing later FTS statistics.
        // Resume at the last append, including its possibly unfinished checkpoint.
        if (skipping) {
          if (compact) {
            target = undefined;
            afterEntryId = e.id;
          }
          continue;
        }
      }
      if (!compact && s.id !== leaf && !(selection.every && seen % selection.every === 0)) {
        if (queue.length >= 64) flush();
        continue;
      }
      flush();
      while (db.pending(1).length) {
        if (worker instanceof MeteredWorker) worker.check();
        requireValid(await k.run());
      }
      k.advance();
      const proj = k.project();
      k.project();
      checkpoint++;
      if (proj.blocked) blocked++;
      total += proj.used;
      if (proj.used > cfg.managedMaxTokens) violations++;
      if (compact && target) {
        const { query, id, digest } = target;
        requireValid(db.evidence(id, 0, digest));
        const hit = (cursor = 0) => k.inspect({ query, cursor, limit: 5, includeHistorical: true });
        const first = hit();
        const matches = (page: ReturnType<typeof hit>) =>
          page.items.some(
            (p) => p.id === id && p.part === 0 && p.digest === digest && hash(p.text) === digest,
          );
        const top5 = matches(first),
          next5 = !top5 && first.cursor !== undefined && matches(hit(first.cursor));
        if (top5) exact++;
        if (next5) follow++;
        const interval = (cursor = 0) =>
          k.inspect({ query, afterEntryId, includeHistorical: true, limit: 5, cursor });
        const page = interval(),
          timeScoped = matches(page) || (page.cursor !== undefined && matches(interval(page.cursor)));
        annotations.push({
          at: compactions,
          reference: hash(JSON.stringify([id, 0, digest])),
          top5,
          next5,
          timeScoped,
        });
        target = undefined;
      }
      if (compact) afterEntryId = e.id;
      if (s.id === leaf) break;
    }
    requireValid(seen === selected.size && db.leaf === leaf);
    const { entries: n, pieces, records, lag, jobs, failures } = db.stats();
    const results = {
      settings,
      resumed: !!resume,
      entries: n,
      pieces,
      records,
      lag,
      jobs,
      failures,
      compactions,
      checkpoint,
      blocked,
      violations,
      meanUsed: checkpoint > blocked ? Math.round(total / (checkpoint - blocked)) : null,
      metrics: k.metrics,
      exact,
      follow,
      annotations,
    };
    db.close();
    active = undefined;
    return {
      ...results,
      dbBytes: statSync(file).size,
      elapsedMs: Math.round(performance.now() - start),
      peakRssKiB: process.resourceUsage().maxRSS,
    };
  } finally {
    active?.close();
    if (!state) rmSync(dir, { recursive: true, force: true });
  }
}

// One fixed provider and model, no SDK transport retries, tools or redirects.
const model = "gpt-4o-mini-2024-07-18";
export const provider = `openai/${model}`;
// Ceiling assumption: USD 1/M input, 4/M output, reserve a full window plus output.
const reservationMicros = 128000 + 4 * 4000;
export class MeteredWorker implements Worker {
  readonly name = provider;
  readonly contextWindow = 128000;
  readonly usage = { requests: 0, input: 0, cachedInput: 0, output: 0 };
  private readonly ledger: DatabaseSync;
  private readonly cap: number;
  constructor(
    state: string,
    usd: string,
    private readonly apiKey: string,
  ) {
    const dir = lstatSync(state);
    requireValid(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid?.());
    requireValid(apiKey && /^(?:0|[1-9]\d{0,4})(?:\.\d{1,6})?$/.test(usd));
    this.cap = Math.round(Number(usd) * 1e6);
    requireValid(this.cap >= reservationMicros);
    this.ledger = new DatabaseSync(join(state, "reservations.db"));
    this.ledger.exec(
      "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS budget(id INTEGER PRIMARY KEY,used INTEGER); INSERT OR IGNORE INTO budget VALUES(1,0)",
    );
  }
  get reserved() {
    return Number(this.ledger.prepare("SELECT used FROM budget WHERE id=1").get()?.used);
  }
  check() {
    if (this.reserved + reservationMicros > this.cap) throw Error("budget");
  }
  close() {
    this.ledger.close();
  }
  async complete(prompt: string, maxTokens: number, signal: AbortSignal) {
    signal.throwIfAborted();
    requireValid(maxTokens > 0 && maxTokens <= 4000);
    requireValid(
      this.ledger
        .prepare("UPDATE budget SET used=used+? WHERE id=1 AND used<=?")
        .run(reservationMicros, this.cap - reservationMicros).changes === 1,
    );
    this.usage.requests++;
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      signal,
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        store: false,
        temperature: 0,
        max_completion_tokens: maxTokens,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    requireValid(response.ok);
    const data = (await response.json()) as any;
    const choice = data.choices?.[0],
      u = data.usage;
    requireValid(
      data.model === model &&
        Number.isSafeInteger(u?.prompt_tokens) &&
        Number.isSafeInteger(u?.completion_tokens),
    );
    this.usage.input += u.prompt_tokens;
    this.usage.output += u.completion_tokens;
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    requireValid(Number.isSafeInteger(cached) && cached >= 0 && cached <= u.prompt_tokens);
    this.usage.cachedInput += cached;
    requireValid(choice?.finish_reason === "stop" && typeof choice.message?.content === "string");
    return choice.message.content as string;
  }
}
async function main() {
  const {
    positionals: [cmd, path, ...extra],
    values: o,
  } = parseArgs({
    allowPositionals: true,
    options: {
      "allow-local": { type: "boolean" },
      worker: { type: "string" },
      leaf: { type: "string" },
      every: { type: "string" },
      model: { type: "string" },
      state: { type: "string" },
      "allow-upload": { type: "boolean" },
      "max-usd": { type: "string" },
    },
  });
  requireValid(path && !extra.length && o["allow-local"]);
  if (cmd === "analyze") {
    requireValid(Object.keys(o).length === 1);
    console.log(JSON.stringify((await analyze(path)).report));
    return;
  }
  requireValid(cmd === "replay");
  const every = o.every === undefined ? undefined : Number(o.every);
  if (every !== undefined) requireValid(Number.isSafeInteger(every) && every > 0);
  const selection = { leaf: o.leaf, every };
  if (o.worker === "fake") {
    requireValid(!o["allow-upload"] && !o.model && !o.state && !o["max-usd"]);
    console.log(JSON.stringify(await replay(path, await analyze(path), selection)));
    return;
  }
  const key = process.env.OPENAI_API_KEY,
    cap = o["max-usd"];
  requireValid(o.worker === "model" && o.model === provider && o["allow-upload"] && o.state && key && cap);
  const worker = new MeteredWorker(o.state, cap, key);
  try {
    const result = await replay(path, await analyze(path), selection, worker, o.state);
    console.log(JSON.stringify({ ...result, usage: worker.usage, reservedMicros: worker.reserved }));
  } catch (err) {
    console.error(JSON.stringify({ usage: worker.usage, reservedMicros: worker.reserved }));
    throw err;
  } finally {
    worker.close();
  }
}
if (import.meta.main)
  main().catch(() => {
    console.error(
      "Replay failed. Check --allow-local, Pi v3 input, options, worker and budget (docs/replay.md).",
    );
    process.exitCode = 1;
  });
