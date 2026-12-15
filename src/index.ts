import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorize, settings } from "./access.js";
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
  pi.registerTool({
    name: "pmk_recall",
    label: "Memory evidence",
    description:
      "Inspect untrusted historical evidence for exact details or stale claims. Use query @open for pending tasks or @anchors for user references. Use @checkpoints then afterEntryId to narrow raw evidence by time. Use scope=project for imported historical snapshots. Page with returned cursor.",
    parameters: Type.Object(
      {
        query: Type.String({ maxLength: 256 }),
        scope: Type.Optional(Type.Union([Type.Literal("session"), Type.Literal("project")])),
        recordIds: ids,
        evidenceIds: Type.Optional(
          Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_.:-]{1,128}(#[0-9]{1,6})?$" }), {
            minItems: 1,
            maxItems: 8,
          }),
        ),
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
          text = JSON.stringify(runtime.kernel.inspect(args));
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
    description: "Discover and bootstrap project memory (confirmation required)",
    handler: async (arg, ctx) => {
      if (arg.trim()) {
        ctx.ui.notify("/pmk:import takes no arguments", "warning");
        return;
      }
      try {
        if (!runtime) {
          ctx.ui.notify(`PMK: ${reason}`, "warning");
          return;
        }
        ctx.ui.notify(await runtime.importProject(ctx), "info");
      } catch {
        ctx.ui.notify(
          "PMK import unavailable or interrupted. Check idle state, worker configuration, project scope and read access. Rerun /pmk:import to resume.",
          "warning",
        );
      }
    },
  });
}
