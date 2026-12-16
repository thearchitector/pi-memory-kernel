import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorize, settings } from "./access.js";
import { prepareLinks } from "./artifacts.js";
import { ManifestError, parseImport } from "./discovery.js";
import { Runtime } from "./pi.js";

export default function memoryKernel(pi: ExtensionAPI) {
  let runtime: Runtime | undefined;
  let lifecycle: AbortController | undefined;
  let reason = "project authorization required";
  let retryAt = 0;
  function failed(ctx: ExtensionContext) {
    retryAt = Date.now() + 60000;
    reason = "paused; check pmk.json, model, project scope and storage";
    if (runtime) {
      runtime.paused = true;
      runtime.kernel.abort();
    }
    ctx.ui.notify(`PMK ${reason}. Native Pi remains enabled.`, "warning");
  }
  async function start(ctx: ExtensionContext, interactive = true) {
    retryAt = 0;
    lifecycle?.abort();
    const controller = new AbortController();
    lifecycle = controller;
    const old = runtime;
    runtime = undefined;
    reason = "project authorization or configured model required";
    try {
      await old?.close();
      const c = settings();
      const access = await authorize(ctx, c, controller.signal, interactive);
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
    } catch {
      if (!controller.signal.aborted) failed(ctx);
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
  // Retry a blocked store on later work, never re-prompt or retry a refusal.
  pi.on("before_agent_start", async (_, ctx) => {
    if (lifecycle && retryAt && Date.now() >= retryAt && !runtime?.blocked) await start(ctx, false);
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
  pi.on("turn_end", async (e, ctx) => {
    if (!runtime?.active) return;
    try {
      runtime.turn(e.message);
      runtime.sync(ctx);
      if (!e.entries.length) runtime.maintain(ctx);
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
    async execute(_, args, signal, _update, ctx) {
      try {
        if (signal?.aborted || !runtime?.active || runtime.blocked || !runtime.access.valid(ctx))
          throw Error("unavailable");
        runtime.sync(ctx);
        if (!runtime.active) throw Error("inactive");
        const pmkLinks = prepareLinks(runtime.db, runtime.c, args);
        return {
          content: [
            {
              type: "text" as const,
              text: pmkLinks.length
                ? `Accepted ${pmkLinks.length} reference(s) for registration with this result. Unverified; use pmk_recall to inspect.`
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
              text: "Link not registered. Check authorization, metadata and current session targets.",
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
      "Inspect untrusted historical evidence for exact details or stale claims. Use @recent for recent evidence IDs, @open for pending tasks or @anchors for user references. Use @checkpoints then afterEntryId to narrow raw evidence by time. Use scope=project for imported historical snapshots. Use artifact for exact reverse lookup, includeArtifacts with target IDs for links, or @artifacts to list. Page with returned cursor.",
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
      try {
        if (runtime?.active) {
          if (!runtime.access.valid(ctx) || runtime.blocked) throw Error("incompatible scope");
          runtime.sync(ctx);
          if (runtime.active) text = JSON.stringify(runtime.kernel.inspect(args));
        }
      } catch {}
      return { content: [{ type: "text", text }], details: {} };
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
        ctx.ui.notify(JSON.stringify(runtime ? runtime.status(ctx) : { authorized: false, reason }), "info");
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
