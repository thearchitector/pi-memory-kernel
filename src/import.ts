import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Config } from "./config.js";
import { discover, readDocument } from "./discovery.js";
import { type Audience, Generations, type Progress } from "./generations.js";
import { Kernel } from "./kernel.js";
import { clean, cost, hash, type Source, toSource } from "./source.js";
import { analyze, ancestry, entries, requireValid } from "./transcript.js";
import { instruction, limits, type Worker } from "./worker.js";

export interface ImportOptions {
  cwd: string;
  sessionDir: string;
  parent: string;
  audience: Audience;
  config: Config;
  worker: Worker;
  signal: AbortSignal;
  price?: { input: number; output: number };
  confirm: (plan: Plan) => Promise<boolean>;
  report?: (p: Progress) => void;
}
export interface Plan {
  root: string;
  sessions: number;
  documents: number;
  skipped: number;
  unique: number;
  duplicates: number;
  bytes: number;
  estimatedCalls: number;
  estimatedUSD: number | null;
  worker: string;
  resume: boolean;
}
type Scope = Awaited<ReturnType<typeof discover>>;

// Union only overlapping identities, never topic similarity or identical prose alone.
class Families {
  private groups = new Map<string, string>();
  root(id: string) {
    let r = id;
    while (this.groups.has(r)) r = this.groups.get(r)!;
    if (id !== r) this.groups.set(id, r);
    return r;
  }
  link(a: string, b: string) {
    const first = this.root(a),
      next = this.root(b);
    if (first !== next) this.groups.set(next, first);
  }
}
async function* events(file: Scope["sessions"][number], c: Config, signal: AbortSignal) {
  const input = await analyze(file.path, file.id, signal);
  if (!input.last) return;
  const { selected } = ancestry(input);
  const edits = new Map<string, string>();
  for (const id of selected) {
    const target = input.index.get(id)?.target;
    if (target) {
      requireValid(selected.has(target));
      if (!edits.has(target)) edits.set(target, id);
    }
  }
  const occurrences = new Map<string, number>();
  let rootEvent = "",
    count = 0;
  for await (const { e, stamp } of entries(file.path, undefined, file.id, signal)) {
    signal.throwIfAborted();
    if (!selected.has(e.id)) continue;
    requireValid(input.index.get(e.id)?.stamp === stamp);
    count++;
    if (!rootEvent) rootEvent = hash(e.id);
    const s = toSource(e, c);
    if (!s.text || (s.target && edits.get(s.target) !== s.id)) continue;
    const stampId = hash(JSON.stringify([s.time || s.id, s.role, s.text]));
    const repeat = occurrences.get(stampId) ?? 0;
    occurrences.set(stampId, repeat + 1);
    const key = hash(`${stampId}:${repeat}`);
    yield { key, rootEvent, s, hidden: edits.has(s.id) };
  }
  requireValid(count === selected.size);
}
async function inventory(options: ImportOptions, scope: Scope) {
  const { signal, config: c } = options;
  const group = new Families(),
    owners = new Map<string, string>(),
    hidden = new Set<string>();
  const sessions = [];
  for (const file of scope.sessions) {
    if (file.parent) group.link(file.parent, file.id);
    const keys: string[] = [];
    for await (const { key, hidden: removed } of events(file, c, signal)) {
      const prior = owners.get(key);
      if (prior) group.link(prior, file.id);
      else owners.set(key, file.id);
      if (removed) hidden.add(key);
      keys.push(key);
    }
    sessions.push({ ...file, keys });
  }
  const docs = [];
  for (const path of scope.documents) {
    const raw = await readDocument(scope.root, path, signal);
    docs.push({ path, digest: hash(raw) });
  }
  const fingerprint = hash(
    JSON.stringify([
      "import/2",
      scope.identity,
      sessions,
      docs,
      [...hidden],
      c,
      options.worker.name,
      hash(instruction),
    ]),
  );
  return { group, hidden, sessions, docs, fingerprint };
}

// The same normalized stream is used for estimation and staging. The worker
// never sees an event until its content matches the confirmed manifest.
async function* stream(scope: Scope, manifest: Awaited<ReturnType<typeof inventory>>, o: ImportOptions) {
  const seen = new Set<string>();
  let parentId: string | null = null;
  for (const file of manifest.sessions) {
    const fileHash = hash(file.path),
      family = manifest.group.root(file.id);
    const { keys } = file;
    let i = 0;
    for await (const { key, rootEvent, s } of events(file, o.config, o.signal)) {
      requireValid(keys[i++] === key);
      if (manifest.hidden.has(key)) continue;
      if (seen.has(key)) {
        yield null;
        continue;
      }
      seen.add(key);
      const id = `p${key}`;
      const source: Source = {
        id,
        parentId,
        text: s.text,
        role: `past:${s.role}`,
        time: s.time,
        origin: { entry: s.id, session: file.id, fileHash, family, rootEvent },
      };
      yield source;
      parentId = id;
    }
    requireValid(i === keys.length);
  }
  for (const { path, digest } of manifest.docs) {
    const raw = await readDocument(scope.root, path, o.signal);
    requireValid(hash(raw) === digest);
    const text = clean(raw, o.config);
    if (!text) continue;
    const id = `d${hash(JSON.stringify([path, digest]))}`;
    const source: Source = {
      id,
      parentId,
      text: `${path}\n${text}`,
      role: /^(?:.*\/)?(?:AGENTS|CLAUDE|INSTRUCTIONS)\.md$/i.test(path)
        ? "project:instructions"
        : "project:artifact",
      origin: {
        session: "@artifacts",
        entry: digest,
        path,
        family: "@artifacts",
      },
    };
    yield source;
    parentId = id;
  }
}
export async function bootstrap(o: ImportOptions) {
  const { signal, config: c, worker } = o;
  const { input, output } = limits(worker, c);
  o.report?.({ phase: "discovering" });
  const scope = await discover(o.cwd, o.sessionDir, o.audience.session, signal);
  const manifest = await inventory(o, scope),
    key = manifest.fingerprint;
  const catalog = new Generations(o.parent, scope.identity),
    previous = catalog.active,
    prior = catalog.progress;
  let progress: Progress = { phase: "discovering", generation: key };
  const update = (p: Partial<Progress>) => {
    progress = { ...progress, ...p };
    catalog.report(progress);
    o.report?.(progress);
  };
  try {
    if (previous === key) {
      update({ ...prior, phase: "active", generation: key });
      return { key, changed: false };
    }
    let unique = 0,
      duplicates = 0,
      bytes = 0;
    for await (const source of stream(scope, manifest, o)) {
      if (!source) {
        duplicates++;
        continue;
      }
      unique++;
      bytes += cost(source.text) + 80;
    }
    signal.throwIfAborted();
    if (!unique) {
      update({ phase: "empty", total: 0 });
      return { key: previous, changed: false };
    }
    const estimatedCalls = Math.max(
      Math.ceil(bytes / (input * 0.55)),
      scope.sessions.length + 1,
      Math.ceil(unique / 128),
    );
    const estimatedUSD = o.price
      ? (estimatedCalls * (o.price.input * input + o.price.output * output)) / 1000000
      : null;
    const plan = {
      root: scope.root,
      sessions: scope.sessions.length,
      documents: scope.documents.length,
      skipped: scope.skipped,
      unique,
      duplicates,
      bytes,
      estimatedCalls,
      estimatedUSD,
      worker: worker.name,
      resume: prior?.generation === key,
    };
    update({ phase: "awaiting confirmation", total: unique });
    if (!(await o.confirm(plan))) {
      update({ phase: "cancelled" });
      return { key: previous, changed: false };
    }
    signal.throwIfAborted();
    // No session or document additions after consent. Revalidate at promotion too.
    const unchanged = async () => {
      const now = await discover(o.cwd, o.sessionDir, o.audience.session, signal);
      requireValid((await inventory(o, now)).fingerprint === key);
    };
    await unchanged();
    const store = catalog.stage(key);
    try {
      const kernel = new Kernel(store, c, worker, true);
      let indexed = 0,
        lane: string | undefined,
        buffer: Source[] = [];
      const flush = () => {
        store.batch(() => {
          for (const s of buffer) store.append(s);
        });
        buffer = [];
      };
      const drain = async () => {
        flush();
        let batches = 0;
        while (store.pending(1).length) {
          signal.throwIfAborted();
          requireValid(await kernel.run(signal));
          batches++;
          if (batches % 8 === 0) {
            kernel.advance();
            const p = kernel.project();
            requireValid(!p.blocked && p.used <= c.managedMaxTokens);
            update({
              indexed,
              calls: kernel.metrics.calls,
              projectionMax: kernel.metrics.maxManaged,
              workerMax: kernel.metrics.inputMax,
            });
            await yieldLoop();
          }
        }
      };
      update({ phase: "extracting", indexed: 0 });
      for await (const s of stream(scope, manifest, o)) {
        signal.throwIfAborted();
        if (!s) continue;
        const next = s.origin!.session;
        if (lane && lane !== next) await drain();
        lane = next;
        buffer.push(s);
        indexed++;
        if (buffer.length === 64) {
          flush();
          update({ indexed });
          await yieldLoop();
        }
      }
      await drain();
      signal.throwIfAborted();
      kernel.advance();
      const p = kernel.project();
      requireValid(indexed === unique && !p.blocked && p.used <= c.managedMaxTokens);
      update({
        phase: "validating",
        indexed,
        calls: kernel.metrics.calls,
        projectionMax: kernel.metrics.maxManaged,
        workerMax: kernel.metrics.inputMax,
      });
      store.validateImport(unique);
      await unchanged();
      signal.throwIfAborted();
    } finally {
      store.close();
    }
    const probe = catalog.open(o.audience, key)!;
    try {
      probe.records({ limit: 1 });
      probe.search({ query: "project", limit: 1 });
    } finally {
      probe.close();
    }
    signal.throwIfAborted();
    progress = { ...progress, phase: "active" };
    catalog.activate(previous, key, progress);
    // A notification cannot roll back (or misreport) a successful promotion.
    try {
      o.report?.(progress);
    } catch {}
    return { key, changed: true };
  } catch (error) {
    update({ phase: signal.aborted ? "cancelled" : "failed" });
    throw error;
  } finally {
    catalog.close();
  }
}
