import type { Runtime } from "./pi.js";

type Status = ReturnType<Runtime["status"]>;
const number = (n: number) => n.toLocaleString("en-US");
const count = (n: number, unit: string, plural = `${unit}s`) => `${number(n)} ${n === 1 ? unit : plural}`;
const duration = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};
function usage(name: string, u: Status["main"]) {
  const input = u.input + u.cacheRead + u.cacheWrite;
  const cache = input && name === "Main" ? ` · ${((100 * u.cacheRead) / input).toFixed(1)}% cached` : "";
  const cost = u.cost === null ? "" : ` · $${u.cost.toFixed(2)}`;
  return `${name}: ${number(input)} in / ${number(u.output)} out${cache}${cost}`;
}

// Both the regular command and the import-time terminal handler use this
// allowlist. Never dump the catalog, batch receipts, raw errors or prompts.
export function formatStatus(s: Status) {
  if (!s.active)
    return `PMK inactive · ${s.conflict ? "another compactor detected" : s.reason || "session or model changed"}`;
  const { workerHealth: health, metrics: m, import: p } = s;
  const ready =
    !s.importing &&
    !s.recovering &&
    health.state === "closed" &&
    !s.reason &&
    s.evidenceLag === 0 &&
    !s.semanticLag;
  const lines = [`PMK active${ready ? " · caught up" : ""} · ${s.model} · session ${s.session}`];
  if (s.importing) lines.push("Import in progress — wait or cancel before continuing.");
  else if (s.recovering) lines.push("Restoring checkpoint — incomplete inherited coverage.");
  if (health.state !== "closed") {
    const delay = (health.retryAt ?? 0) - Date.now();
    const next =
      health.state === "half-open"
        ? "probing now"
        : health.state === "backoff"
          ? `retry eligible in ${duration(delay)}`
          : delay > 0
            ? `probe on activity after ${duration(delay)}`
            : "probe on next activity";
    lines.push(`Worker ${health.state}: ${health.lastFailure} · ${next}`);
  } else if (s.reason && s.reason !== s.contextIssue) lines.push(`Notice: ${s.reason}`);
  if (s.contextIssue && !s.recovering) lines.push(`Last request: ${s.contextIssue}`);
  if (!s.optionalRecall && !s.recovering && !s.importing && !s.contextIssue && health.state === "closed")
    lines.push("Automatic recall paused after context overflow.");
  const lag =
    s.evidenceLag === null
      ? " · sync unknown"
      : s.evidenceLag
        ? ` · ${number(s.evidenceLag)} not indexed`
        : "";
  lines.push(
    `Memory: ${count(s.evidenceCoverage, "entry", "entries")}${lag} · ${count(s.records, "record")}`,
  );
  lines.push(
    `Extraction: ${number(s.semanticCoverage)}/${count(s.semanticCoverage + s.semanticLag, "piece")} · ${number(s.semanticLag)} pending${s.failures ? ` · ${count(s.failures, "failed job")}` : ""}`,
  );
  if (s.semanticLag) {
    const q = s.queue;
    lines.push(`  Indexed · ${s.extractionState} · searchable via pmk_recall`);
    const age = q.oldestMs === null ? "unknown" : duration(q.oldestMs);
    const timing = [
      `oldest ${age}`,
      q.attemptMs !== null && `attempt ${duration(q.attemptMs)}`,
      q.lastProgressMs !== null && `last progress ${duration(q.lastProgressMs)} ago`,
      q.wakeAt !== null && `wake in ${duration(q.wakeAt - Date.now())}`,
    ];
    lines.push(`  ${number(q.pendingBytes)} bytes · ${timing.filter(Boolean).join(" · ")}`);
    const rate = `  Recent: ${number(q.admittedBps)} in / ${number(q.committedBps)} committed B/s`;
    const trend = q.growing
      ? " · growing"
      : q.catchUpSeconds !== null
        ? ` · catch-up ~${duration(1000 * q.catchUpSeconds)}`
        : "";
    lines.push(
      rate + trend + (q.drainSeconds !== null ? ` · if idle ~${duration(1000 * q.drainSeconds)}` : ""),
    );
  }
  if (s.projectGeneration)
    lines.push(
      `Project: active${p?.phase === "active" && p.processed !== undefined ? ` · ${number(p.processed)} processed on last import` : ""}`,
    );
  if (p && p.phase !== "active" && p.phase !== "empty") {
    lines.push(
      `Import: ${p.phase}${p.failure ? ` (${p.failure})` : ""}${p.total !== undefined ? ` · ${number(p.processed ?? 0)}/${number(p.total)} processed` : ""}`,
    );
    if (p.calls)
      lines.push(
        `  ${count(p.calls, "call")} · ${count(p.repairs ?? 0, "repair")} · ${count(p.reductions ?? 0, "reduction")} · ${p.reused ?? 0} reused`,
      );
    if (p.batch && p.inFlightMs !== undefined)
      lines.push(
        `  In flight: ${count(p.batch.slots, "slot")} · ${count(p.batch.pieces, "piece")} · ${number(p.batch.inputBytes)} bytes · ${duration(p.inFlightMs)}`,
      );
    if (p.lastRejection && p.failure !== p.lastRejection) lines.push(`  Last rejection: ${p.lastRejection}`);
  }
  lines.push(`Worker: ${s.workerModel} (reasoning: ${s.workerReasoning})`);
  if (m.calls)
    lines.push(
      `  ${count(m.calls, "call")} · ${count(m.retries, "repair")} · ${count(m.reductions, "reduction")} · ${duration(m.workerMs)} worker time`,
    );
  if (m.expanded)
    lines.push(
      `  ${count(m.expanded, "expanded batch", "expanded batches")} · peak prompt ${number(m.inputMax)} bytes`,
    );
  if (s.lastCheckpoint) lines.push(`Last checkpoint: ${s.lastCheckpoint}`);
  if (s.contextWindow)
    lines.push(
      `Last context: ${s.piTokens === null ? "unknown" : number(s.piTokens)}/${number(s.contextWindow)} tokens · PMK ${number(s.managed)}/${number(s.managedBudget)} units`,
    );
  if (s.compactions || s.fallbacks || s.deferred || s.pressureRequests)
    lines.push(
      `Checkpoints: ${s.compactions} (${s.proactive} early) · ${s.deferred} deferred · ${count(s.fallbacks, "native fallback")}${s.pressureRequests ? ` · ${count(s.pressureRequests, "pressure request")}` : ""}`,
    );
  if (s.recallRequests || s.projectLookups)
    lines.push(
      `Recall: ${s.recallRequests} automatic (${s.projectRequests} with project)${s.projectLookups ? ` · ${s.projectLookupHits}/${s.projectLookups} project lookups hit` : ""}`,
    );
  if (s.readRoutes || s.updates || s.continuations || s.suppressed)
    lines.push(
      `Request selections: ${s.readRoutes} read hits · ${s.updates} updates · ${s.continuations} continuations · ${s.suppressed} visible quotes skipped`,
    );
  const totals = [
    ["Main", s.main],
    ["Worker", s.worker],
  ] as const;
  const used = totals.filter(([, u]) => u.input || u.output || u.cacheRead || u.cacheWrite);
  if (used.length)
    lines.push(
      "Usage since startup (tokens, reported cost)",
      ...used.map(([name, u]) => `  ${usage(name, u)}`),
    );
  return lines.join("\n");
}
