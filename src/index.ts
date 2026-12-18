import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveAccess, settings } from "./access.js";
import { prepareLinks } from "./artifacts.js";
import { ManifestError, parseImport } from "./discovery.js";
import { Runtime } from "./pi.js";
import { formatStatus } from "./status.js";

export default function memoryKernel(pi: ExtensionAPI) {
  let runtime: Runtime | undefined;
  let lifecycle: AbortController | undefined;
  let reason = "session not started";
  let retryAt = 0;
  function failed(ctx: ExtensionContext, error?: unknown) {
    retryAt = Date.now() + 60000;
    reason =
      error instanceof Error && error.message === "immutable source conflict"
        ? "paused; session evidence differs from the stored index"
        : "paused; check pmk.json, model, project scope and storage";
    if (runtime) {
      runtime.paused = true;
      runtime.kernel.abort();
    }
    ctx.ui.notify(`PMK ${reason}. Native Pi remains enabled.`, "warning");
  }
  async function start(ctx: ExtensionContext) {
    retryAt = 0;
    lifecycle?.abort();
    const controller = new AbortController();
    lifecycle = controller;
    const old = runtime;
    runtime = undefined;
    reason = "main or configured worker model unavailable";
    try {
      await old?.close();
      const c = settings();
      const access = await resolveAccess(ctx, c, controller.signal);
      if (!access || controller.signal.aborted) return;
      const current = new Runtime(ctx, c, access);
      runtime = current;
      try {
        await current.loadProject(ctx);
      } catch {
        if (!current.closed) current.warn(ctx, "project snapshot unavailable");
      }
      if (current.closed) return;
      if (!current.active) current.warn(ctx, "other compactor detected; PMK inactive");
      else current.maintain(ctx);
    } catch (error) {
      if (!controller.signal.aborted) failed(ctx, error);
    }
  }
  pi.on("session_start", (_, ctx) => start(ctx));
  pi.on("session_shutdown", async () => {
    lifecycle?.abort();
    lifecycle = undefined;
    const old = runtime;
    runtime = undefined;
    await old?.close();
  });
  pi.on("session_tree", async (_, ctx) => {
    try {
      const current = runtime;
      if (current && !current.closed) {
        await current.kernel.settle();
        if (current.closed) return;
        current.sync(ctx, true);
        current.maintain(ctx);
      }
    } catch {
      failed(ctx);
    }
  });
  pi.on("model_select", (_, ctx) => (lifecycle ? start(ctx) : undefined));
  // Retry a blocked store on later work.
  pi.on("before_agent_start", async (_, ctx) => {
    if (lifecycle && retryAt && Date.now() >= retryAt && !runtime?.blocked) await start(ctx);
  });
  pi.on("input", (event, ctx) => {
    if (runtime?.blocked && event.text !== "/pmk:status") {
      ctx.ui.notify("Project import in progress. Cancel or wait.", "warning");
      return { action: "handled" as const };
    }
  });
  pi.on("agent_start", (_, ctx) => {
    if (runtime?.blocked) ctx.abort();
  });
  pi.on("session_before_tree", () => (runtime?.blocked ? { cancel: true } : undefined));
  pi.on("session_before_fork", () => (runtime?.blocked ? { cancel: true } : undefined));
  pi.on("session_before_switch", () => (runtime?.blocked ? { cancel: true } : undefined));
  pi.on("tool_call", (e) => {
    if (runtime?.active) return runtime.nested.begin(e);
  });
  pi.on("tool_execution_end", (e) => {
    if (runtime?.active) runtime.nested.end(e, runtime.c);
  });
  pi.on("tool_result", (e) => (runtime?.active ? runtime.nested.finish(e) : undefined));
  pi.on("agent_end", () => {
    runtime?.nested.clear();
  });
  pi.on("turn_end", async (e, ctx) => {
    runtime?.nested.clear();
    if (!runtime?.active) return;
    try {
      runtime.turn(e.message);
      runtime.sync(ctx);
      if (!e.entries.length) {
        const draft = await runtime.pressure(e, ctx, pi);
        if (draft) return draft;
        runtime.maintain(ctx);
      }
    } catch {
      failed(ctx);
    }
  });
  pi.on("session_before_compact", (e, ctx) => runtime?.compact(e, ctx, pi));
  pi.on("session_compact", (_, ctx) => {
    try {
      if (runtime && !runtime.closed && !runtime.paused) runtime.confirm(ctx);
    } catch {
      failed(ctx);
    }
  });
  pi.on("session_compact_failed", (_, ctx) => {
    try {
      if (runtime && !runtime.closed && !runtime.paused) runtime.confirm(ctx, true);
    } catch {
      failed(ctx);
    }
  });
  pi.on("context_with_system", (e, ctx) => {
    try {
      return runtime?.context(e, ctx);
    } catch {
      failed(ctx);
    }
  });
  const ids = Type.Optional(
    Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_.:-]{1,128}$" }), { minItems: 1, maxItems: 8 }),
  );
  const artifact = Type.String({ minLength: 1, maxLength: 512 });
  const evidenceIds = Type.Optional(
    Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_.:-]{1,128}(#[0-9]{1,6})?$" }), {
      minItems: 1,
      maxItems: 8,
    }),
  );
  pi.registerTool({
    name: "pmk_link",
    label: "Link artifact reference",
    description:
      "Associate an opaque project artifact ID, relative path or URI with active recordIds or evidenceIds (entry#part) from pmk_recall (query @recent for new evidence). Supply at least one target. Never include secrets or artifact contents. Does not read, verify or store the artifact. Use supersedes with a prior agent link ID to correct one association.",
    parameters: Type.Object(
      {
        artifact,
        relation: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_.:-]{0,47}$" }),
        description: Type.Optional(Type.String({ minLength: 1, maxLength: 384 })),
        locator: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        version: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        sha256: Type.Optional(Type.String({ pattern: "^[a-fA-F0-9]{64}$" })),
        bytes: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        recordIds: ids,
        evidenceIds,
        supersedes: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_.:-]{1,128}#[0-7]$" })),
      },
      { additionalProperties: false },
    ),
    async execute(callId, args, signal, _update, ctx) {
      try {
        if (signal?.aborted || !runtime?.active || runtime.blocked || !runtime.access.valid(ctx))
          throw Error("unavailable");
        runtime.sync(ctx);
        if (!runtime.active) throw Error("inactive");
        const pmkLinks = prepareLinks(runtime.db, runtime.c, args);
        const nested = runtime.nested.reserve(callId, pmkLinks);
        return {
          content: [
            {
              type: "text" as const,
              text: pmkLinks.length
                ? nested
                  ? `Pending ${pmkLinks.length} reference(s) until the enclosing tool succeeds. Unverified; inspect afterward with pmk_recall.`
                  : `Accepted ${pmkLinks.length} reference(s) for registration with this result. Unverified; use pmk_recall to inspect.`
                : "Already linked.",
            },
          ],
          details: { pmkLinks },
        };
      } catch {
        return {
          content: [
            {
              type: "text" as const,
              text: "Link not registered. Check PMK status, metadata and current session targets.",
            },
          ],
          details: {},
        };
      }
    },
  });
  pi.registerTool({
    name: "pmk_recall",
    label: "Memory evidence",
    description:
      "Inspect untrusted historical evidence for exact details or stale claims. Use @recent for recent evidence IDs, @open for pending tasks or @anchors for user references. Use @checkpoints then afterEntryId to narrow raw evidence by time. Before repeating earlier work, search scope=project by distinctive terms, document path or projectEvidence IDs for imported snapshots. Recheck changed or unavailable projectSupport before relying on an interpretation. Use artifact for exact reverse lookup, includeArtifacts with target IDs for links, or @artifacts to list. Page with returned cursor.",
    parameters: Type.Object(
      {
        query: Type.Optional(Type.String({ maxLength: 256 })),
        scope: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("project")])),
        recordIds: ids,
        evidenceIds,
        artifact: Type.Optional(artifact),
        includeArtifacts: Type.Optional(Type.Boolean()),
        afterEntryId: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_.:-]{1,128}$" })),
        includeHistorical: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      },
      { additionalProperties: false },
    ),
    async execute(_, args, _signal, _update, ctx) {
      let text = "Memory unavailable or invalid lookup.";
      let projectRefs: string[] | undefined;
      try {
        if (runtime?.active) {
          if (!runtime.access.valid(ctx) || runtime.blocked) throw Error("incompatible scope");
          runtime.sync(ctx);
          if (runtime.active) {
            const result = runtime.kernel.inspect(args);
            if (args.scope === "project") runtime.projectLookup(result.items.length > 0);
            text = JSON.stringify(result);
            if (args.scope === "project")
              projectRefs = [
                ...new Set(
                  result.items.flatMap((i) =>
                    i.part !== undefined ? [`${i.id}#${i.part}`] : (i.evidence ?? []),
                  ),
                ),
              ].slice(0, 8);
          }
        }
      } catch {}
      return { content: [{ type: "text", text }], details: projectRefs ? { projectRefs } : {} };
    },
  });
  pi.registerCommand("pmk:status", {
    description: "Memory health, budget, extraction and import progress",
    handler: async (arg, ctx) => {
      if (arg.trim()) {
        ctx.ui.notify("/pmk:status takes no arguments", "warning");
        return;
      }
      try {
        ctx.ui.notify(runtime ? formatStatus(runtime.status(ctx)) : `PMK inactive · ${reason}`, "info");
      } catch {
        failed(ctx);
      }
    },
  });
  pi.registerCommand("pmk:import", {
    description: "Import Pi history (no arguments), project paths, or --manifest <file>",
    handler: async (arg, ctx) => {
      try {
        if (!runtime) {
          ctx.ui.notify(`PMK: ${reason}`, "warning");
          return;
        }
        ctx.ui.notify(await runtime.importProject(ctx, parseImport(arg)), "info");
      } catch (error) {
        ctx.ui.notify(
          error instanceof ManifestError
            ? error.message
            : "PMK import unavailable or interrupted. Use project-relative paths (quote spaces), --manifest <file> with one file, directory or path pattern per line, or no arguments for Pi history. Check idle state, worker and read access. Repeat the same command to resume.",
          "warning",
        );
      }
    },
  });
}
