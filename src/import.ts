import { setImmediate as yieldLoop } from "node:timers/promises";
import { remapLinks } from "./artifacts.js";
import type { Config } from "./config.js";
import { discover, type ImportSelection, ManifestError, readDocument, selected } from "./discovery.js";
import {
  DocumentEstimate,
  DocumentExtraction,
  documentInstruction,
  documentLimits,
  documentRetry,
} from "./documents.js";
import { type Audience, Generations, type Progress, type Snapshot } from "./generations.js";
import { Kernel } from "./kernel.js";
import { clean, cost, hash, type Source, toSource } from "./source.js";
import { excluded, normalization, normalize } from "./text.js";
import { analyze, ancestry, entries, requireValid, sessionDigest } from "./transcript.js";
import { instruction, limits, protocol, type Worker, WorkerFailure } from "./worker.js";

export interface ImportOptions extends ImportSelection {
  cwd: string;
  sessionDir: string;
  agentDir?: string;
  parent: string;
  audience: Audience;
  config: Config;
  worker: Worker;
  signal: AbortSignal;
  price?: { input: number; output: number };
  confirm: (plan: Plan) => Promise<boolean>;
  report?: (p: Progress) => void;
  runBatch?: (kernel: Kernel, dispatched: () => number) => Promise<boolean>;
}
export interface Plan {
  root: string;
  sessions: number;
  paths: string[];
  manifest?: { path: string; digest: string };
  documents: number;
  added: number;
  modified: number;
  removed: number;
  unchanged: number;
  skipped: number;
  unique: number;
  duplicates: number;
  bytes: number;
  estimatedCalls: number;
  estimatedUSD: number | null;
  estimatedInput: number;
  estimatedOutput: number;
  denseOutput?: number;
  denseUSD?: number | null;
  worker: string;
  resume: boolean;
}
type Scope = Awaited<ReturnType<typeof discover>>;
const allowed = (s: string, c: Config) => !excluded(s, c) && normalize(s) === s;
async function selection(o: ImportOptions, expectedDigest?: string) {
  const paths = o.paths ?? [];
  if (o.manifest !== undefined) requireValid(allowed(o.manifest, o.config));
  for (const path of paths) requireValid(allowed(path, o.config));
  const scope = await discover(o.cwd, o.sessionDir, o.audience.session, o.signal, paths, {
    protectedDirs: [o.parent, ...(o.agentDir ? [o.agentDir] : [])],
    manifest: o.manifest,
    expectedDigest,
  });
  if (scope.entries)
    for (const [path, entry] of scope.entries)
      if (entry.explicit && !allowed(path, o.config)) throw new ManifestError(entry.line);
  return scope;
}
async function readSelected(scope: Scope, path: string, signal: AbortSignal) {
  if (!scope.entries) return readDocument(scope.root, path, signal, scope.roots);
  const entry = scope.entries.get(path);
  requireValid(entry !== undefined);
  try {
    return await readDocument(scope.root, path, signal, [path], entry.explicit);
  } catch {
    signal.throwIfAborted();
    throw new ManifestError(entry.line);
  }
}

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
async function* events(file: Scope["sessions"][number], c: Config, signal: AbortSignal, digests?: string[]) {
  const input = await analyze(file.path, file.id, signal);
  digests?.push(input.report.sha256);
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
    if ((!s.text && !s.links?.length) || (s.target && edits.get(s.target) !== s.id)) continue;
    const stampId = hash(
      JSON.stringify([s.time || s.id, s.role, s.text, s.omission, ...(s.links?.length ? [s.links] : [])]),
    );
    const repeat = occurrences.get(stampId) ?? 0;
    occurrences.set(stampId, repeat + 1);
    const key = hash(`${stampId}:${repeat}`);
    const hidden = edits.has(s.id);
    const stampKey = hash(JSON.stringify([key, s.id, rootEvent, hidden]));
    yield { key, rootEvent, s, hidden, stampKey };
  }
  requireValid(count === selected.size);
}
function policyKey({ worker, config: c }: ImportOptions) {
  return hash(
    JSON.stringify([
      "pmk-import/1",
      normalization,
      protocol,
      hash(instruction),
      hash(documentInstruction),
      documentLimits(worker),
      c,
      worker.name,
      worker.contextWindow,
      worker.maxOutput,
      limits(worker, c),
    ]),
  );
}
function inputKey(scope: Scope, policy: string, digests: string[], docs: { path: string; digest: string }[]) {
  return hash(
    JSON.stringify([policy, scope.identity, scope.manifest, scope.roots, scope.sessions, digests, docs]),
  );
}
async function fastCheck(scope: Scope, o: ImportOptions) {
  const digests: string[] = [],
    docs = [];
  for (const file of scope.sessions) digests.push(await sessionDigest(file.path, o.signal));
  for (const path of scope.documents) {
    if (!allowed(path, o.config)) continue;
    const raw = await readSelected(scope, path, o.signal);
    if (raw !== undefined) docs.push({ path, digest: hash(raw) });
  }
  o.signal.throwIfAborted();
  return inputKey(scope, policyKey(o), digests, docs);
}
async function inventory(options: ImportOptions, scope: Scope, prior: Snapshot, resume?: Progress) {
  const { signal, config: c } = options;
  const group = new Families(),
    owners = new Map<string, { id: string; copies: number; size: number }>(),
    hidden = new Set<string>();
  const sessions = [],
    digests: string[] = [];
  for (const file of scope.sessions) {
    if (file.parent) group.link(file.parent, file.id);
    const keys: string[] = [];
    for await (const { key, stampKey, hidden: removed, s } of events(file, c, signal, digests)) {
      const prior = owners.get(key);
      if (prior) {
        group.link(prior.id, file.id);
        prior.copies++;
      } else
        owners.set(key, {
          id: file.id,
          copies: 1,
          size: cost(s.text) + (s.links ? cost(JSON.stringify(s.links)) : 0) + 80,
        });
      if (removed) hidden.add(key);
      keys.push(stampKey);
    }
    sessions.push({ ...file, keys });
  }
  let unique = 0,
    duplicates = scope.manifest?.duplicates ?? 0,
    bytes = 0;
  for (const [key, owner] of owners) {
    if (hidden.has(key)) continue;
    unique++;
    duplicates += owner.copies - 1;
    bytes += owner.size;
  }
  const policy = policyKey(options);
  const old = new Map(prior.documents.map((d) => [d.path, d]));
  const retained = new Map(old);
  if (scope.manifest) {
    for (const path of scope.documents) retained.delete(path);
  } else {
    for (const path of old.keys()) if (selected(path, scope.roots)) retained.delete(path);
  }
  const files = [],
    docs: Snapshot["documents"] = [];
  const estimate = new DocumentEstimate(options.worker);
  // The generation key is only known after inventory. Price a previously
  // reduced limit too, without reading the selected files a second time.
  const reduced = resume?.pieceLimit ? new DocumentEstimate(options.worker, resume.pieceLimit) : undefined;
  let added = 0,
    modified = 0,
    unchanged = 0;
  for (const path of scope.documents) {
    if (!allowed(path, c)) continue;
    const raw = await readSelected(scope, path, signal);
    if (raw === undefined) continue;
    const digest = hash(raw);
    files.push({ path, digest });
    const text = clean(raw, c);
    if (!text) continue;
    const before = old.get(path);
    if (before?.digest === digest && before.policy === policy) {
      retained.set(path, before);
      unchanged++;
      continue;
    }
    if (before) modified++;
    else added++;
    docs.push({ path, digest, policy });
    estimate.add(path, `${path}\n${text}`);
    reduced?.add(path, `${path}\n${text}`);
    unique++;
    bytes += cost(path) + 1 + cost(text) + 80;
  }
  const removed = old.size - retained.size - modified;
  const inputDigest = inputKey(scope, policy, digests, files);
  const history = scope.roots.length ? prior.history : hash(JSON.stringify([policy, sessions, [...hidden]]));
  const snapshot: Snapshot = {
    history,
    documents: [...retained.values(), ...docs].sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  const fingerprint = hash(JSON.stringify([scope.identity, snapshot]));
  return {
    group,
    hidden,
    sessions,
    docs,
    fingerprint,
    policy,
    inputDigest,
    unique,
    duplicates,
    bytes,
    snapshot,
    retained,
    added,
    modified,
    removed,
    unchanged,
    files: added + modified + unchanged,
    estimate: (reduced && resume?.generation === fingerprint ? reduced : estimate).finish(),
  };
}

// The worker never sees an event until its content matches the confirmed manifest.
async function* stream(
  scope: Scope,
  manifest: Awaited<ReturnType<typeof inventory>>,
  o: ImportOptions,
  parentId: string | null,
) {
  const seen = new Set<string>();
  for (const file of manifest.sessions) {
    const fileHash = hash(file.path),
      family = manifest.group.root(file.id);
    const { keys } = file;
    const remap = new Map<string, string>();
    let i = 0;
    for await (const { key, rootEvent, stampKey, s } of events(file, o.config, o.signal)) {
      requireValid(keys[i++] === stampKey);
      if (manifest.hidden.has(key)) continue;
      const id = `p${key}`;
      remap.set(s.id, id);
      if (seen.has(key)) {
        yield null;
        continue;
      }
      seen.add(key);
      const source: Source = {
        id,
        parentId,
        text: s.text,
        omission: s.omission,
        links: remapLinks(s.links, remap),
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
    const raw = await readSelected(scope, path, o.signal);
    requireValid(raw !== undefined && hash(raw) === digest);
    const omit = excluded(raw, o.config);
    const text = omit ? "[excluded]" : normalize(raw);
    if (!text) continue;
    const id = `d${hash(JSON.stringify([path, digest]))}`;
    const source: Source = {
      id,
      parentId,
      text: `${path}\n${text}`,
      omission: omit ? "excluded" : undefined,
      role: /^(?:.*\/)?(?:AGENTS|CLAUDE|INSTRUCTIONS)\.md$/i.test(path)
        ? "project:instructions"
        : "project:artifact",
      origin: {
        session: `@doc:${hash(path)}`,
        entry: digest,
        bytes: cost(raw),
        path,
        family: "@artifacts",
      },
    };
    yield source;
    parentId = id;
  }
}
// Only the last attempt in one Kernel.run can be accepted. Validation, job
// identity, retries and commit still belong to the normal extraction path.
function extractionCache(
  worker: Worker,
  c: Config,
  results: ReturnType<Generations["results"]>,
  policy: string,
  lane: () => string | undefined,
) {
  const counts = { calls: 0, reused: 0 };
  let pending: { digest: string; raw: string; hit: boolean } | undefined;
  const cached: Worker = {
    name: worker.name,
    contextWindow: worker.contextWindow,
    maxOutput: worker.maxOutput,
    async complete(prompt, max, signal) {
      signal.throwIfAborted();
      const digest = hash(JSON.stringify([policy, lane(), max, prompt]));
      const hit = results.get(digest);
      if (hit === undefined) counts.calls++;
      const raw = hit ?? (await worker.complete(prompt, max, signal));
      signal.throwIfAborted();
      pending = { digest, raw, hit: hit !== undefined };
      return raw;
    },
  };
  return {
    worker: cached,
    counts,
    accepted() {
      if (!pending) return; // Mechanical archive, no worker.
      const { hit, raw, digest } = pending;
      pending = undefined;
      if (hit) {
        counts.reused++;
        return;
      }
      // Check decoded values as well as wire JSON (including escaped text).
      let safe = allowed(raw, c);
      const data = JSON.parse(raw, (_k, value) => {
        if (typeof value === "string" && !allowed(value, c)) safe = false;
        return value;
      });
      if (safe) {
        const canonical = JSON.stringify(data);
        if (cost(canonical) <= cost(raw)) results.put(digest, canonical);
      }
    },
  };
}

export async function bootstrap(o: ImportOptions) {
  const { config: c, worker } = o;
  const { input, output } = limits(worker, c);
  o.report?.({ phase: "discovering" });
  const scope = await selection(o);
  const catalog = new Generations(o.parent, scope.identity);
  try {
    catalog.lock();
    const current = catalog.progress;
    if (
      current?.phase === "active" &&
      current.generation &&
      current.generation === catalog.active &&
      current.inputDigest &&
      current.inputDigest === (await fastCheck(scope, o))
    ) {
      catalog.collect();
      const unchanged = { ...current, calls: 0, reused: 0, repairs: 0, reductions: 0 };
      catalog.report(unchanged);
      o.report?.(unchanged);
      return { key: current.generation, changed: false };
    }
    const manifest = await inventory(o, scope, catalog.snapshot, current);
    return await runImport(o, scope, manifest, catalog, input, output);
  } finally {
    catalog.close();
  }
}
async function runImport(
  o: ImportOptions,
  scope: Scope,
  manifest: Awaited<ReturnType<typeof inventory>>,
  catalog: Generations,
  input: number,
  output: number,
) {
  const { signal, config: c, worker } = o;
  const key = manifest.fingerprint,
    previous = catalog.active,
    prior = catalog.progress;
  let progress: Progress = {
    phase: "discovering",
    generation: key,
    pieceLimit: prior?.generation === key ? prior.pieceLimit : undefined,
    retry: prior?.generation === key ? (documentRetry(prior.batch) ?? prior.retry) : undefined,
  };
  let counts = { calls: 0, reused: 0 };
  const update = (p: Partial<Progress>) => {
    progress = { ...progress, ...p, ...counts };
    catalog.report(progress);
    o.report?.(progress);
  };
  try {
    signal.throwIfAborted();
    catalog.collect();
    if (previous === key) {
      update({
        ...(prior?.generation === key ? prior : {}),
        repairs: 0,
        reductions: 0,
        phase: "active",
        generation: key,
        inputDigest: manifest.inputDigest,
      });
      return { key, changed: false };
    }
    const { unique, duplicates, bytes } = manifest;
    signal.throwIfAborted();
    if (!unique && !manifest.removed) {
      update({ phase: "empty", total: 0 });
      return { key: previous, changed: false };
    }
    const docs = scope.roots.length > 0;
    const estimatedCalls = docs
      ? manifest.estimate.calls
      : unique
        ? Math.max(Math.ceil(bytes / (input * 0.55)), scope.sessions.length, Math.ceil(unique / 128))
        : 0;
    // Cold, no-retry planning assumptions, not model limits or a billing cap.
    const estimatedInput = Math.ceil(
      (docs ? manifest.estimate.input : bytes + estimatedCalls * cost(instruction)) / 3,
    );
    const estimatedOutput = Math.ceil((docs ? manifest.estimate.output : (estimatedCalls * output) / 2) / 3);
    const price = (tokens: number) =>
      o.price ? (o.price.input * estimatedInput + o.price.output * tokens) / 1000000 : null;
    const estimatedUSD = price(estimatedOutput);
    const denseOutput = Math.ceil(manifest.estimate.denseOutput / 3);
    const plan = {
      root: scope.root,
      sessions: scope.sessions.length,
      paths: scope.manifest ? scope.documents : scope.roots,
      manifest: scope.manifest,
      documents: manifest.files,
      added: manifest.added,
      modified: manifest.modified,
      removed: manifest.removed,
      unchanged: manifest.unchanged,
      skipped: scope.skipped + scope.documents.length - manifest.files,
      unique,
      duplicates,
      bytes,
      estimatedCalls,
      estimatedUSD,
      estimatedInput,
      estimatedOutput,
      ...(docs ? { denseOutput, denseUSD: price(denseOutput) } : {}),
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
      const now = await selection(o, scope.manifest?.digest);
      requireValid((await fastCheck(now, o)) === manifest.inputDigest);
    };
    await unchanged();
    signal.throwIfAborted();
    const results = catalog.results(manifest.policy);
    const store = catalog.stage(key);
    if (!store) {
      update({ phase: "validating", indexed: unique, processed: unique });
      await unchanged();
    } else {
      try {
        // The first pending job on resume can be ahead of the stream cursor.
        const cache = extractionCache(
          worker,
          c,
          results,
          manifest.policy,
          () => store.origin(store.pending(1)[0].id)?.session,
        );
        counts = cache.counts;
        const documents = docs
          ? new DocumentExtraction(
              worker,
              c,
              manifest.policy,
              results,
              counts,
              update,
              progress.pieceLimit,
              progress.retry,
            )
          : undefined;
        const kernel = new Kernel(store, c, cache.worker, true, documents);
        let batches = 0,
          indexed = 0,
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
          const completed = () => {
            const next = store.pending(1)[0];
            return next ? Math.max(0, Math.floor(next.pos / 1000000) - retained - 1) : indexed;
          };
          if (docs) update({ indexed, processed: completed() });
          while (store.pending(1).length) {
            signal.throwIfAborted();
            try {
              requireValid(await (o.runBatch ? o.runBatch(kernel, () => counts.calls) : kernel.run(signal)));
            } finally {
              // Include repairs and paid attempts even on rejection or cancellation.
              progress = {
                ...progress,
                repairs: kernel.metrics.retries,
                reductions: kernel.metrics.reductions,
                workerMax: kernel.metrics.inputMax,
                processed: completed(),
              };
            }
            signal.throwIfAborted();
            cache.accepted();
            batches++;
            if (batches % 8 === 0) {
              kernel.advance();
              const p = kernel.project();
              requireValid(!p.blocked && p.used <= c.managedMaxTokens);
              await yieldLoop();
            }
            update({ indexed, projectionMax: kernel.metrics.maxManaged });
          }
        };
        update({ phase: "extracting", indexed: 0, processed: 0 });
        // Keep unselected snapshots local: never open the original files or send
        // them back to a worker. Documents share transport, not receipts.
        let retained = 0,
          parentId: string | null = null;
        if (previous && (manifest.retained.size || (scope.roots.length && manifest.snapshot.history))) {
          // No imported Pi session can begin with "@". Preserve even the
          // reader's own family here; normal readers filter it at lookup.
          const prior = catalog.open({ session: "@carry" })!;
          try {
            const copy = store.retain(prior, (origin) =>
              origin.path !== undefined ? manifest.retained.has(origin.path) : !!scope.roots.length,
            );
            let step = store.batch(() => copy.next());
            while (!step.done) {
              await yieldLoop();
              signal.throwIfAborted();
              step = store.batch(() => copy.next());
            }
            retained = step.value.count;
            parentId = step.value.parentId;
          } finally {
            prior.close();
          }
        }
        for await (const s of stream(scope, manifest, o, parentId)) {
          signal.throwIfAborted();
          if (!s) continue;
          const next = s.origin!.session;
          if (!docs && lane && lane !== next) await drain();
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
          processed: indexed,
          projectionMax: kernel.metrics.maxManaged,
          workerMax: kernel.metrics.inputMax,
        });
        store.validateImport(retained + unique);
        await unchanged();
        signal.throwIfAborted();
      } finally {
        store.close();
      }
    }
    const probe = catalog.open(o.audience, key)!;
    try {
      probe.records({ limit: 1 });
      probe.artifacts({ limit: 1 });
      probe.search({ query: "project", limit: 1 });
    } finally {
      probe.close();
    }
    signal.throwIfAborted();
    progress = { ...progress, phase: "active", inputDigest: manifest.inputDigest };
    catalog.activate(previous, key, progress, manifest.snapshot);
    try {
      catalog.collect();
    } catch {}
    // A notification cannot roll back (or misreport) a successful promotion.
    try {
      o.report?.(progress);
    } catch {}
    return { key, changed: true };
  } catch (error) {
    update({
      phase: signal.aborted ? "cancelled" : "failed",
      failure: !signal.aborted && error instanceof WorkerFailure ? error.code : undefined,
    });
    throw error;
  }
}
