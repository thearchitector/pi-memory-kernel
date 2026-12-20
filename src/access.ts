import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionContext as Context, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Config, config, preferences } from "./config.js";
import { identify } from "./discovery.js";
import { privateDirectory } from "./generations.js";
import { hash, normalization } from "./text.js";

export function settings() {
  const file = join(getAgentDir(), "pmk.json");
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return config(preferences.parse(raw));
}

export function workerModel(ctx: Context, c: Config): Context["model"] {
  const m = c.worker.model;
  return m ? ctx.modelRegistry.find(m.slice(0, m.indexOf("/")), m.slice(m.indexOf("/") + 1)) : ctx.model;
}

function destination(model: Context["model"]) {
  return model && JSON.stringify([model.provider, model.id, model.api, model.baseUrl]);
}

export interface Access {
  parent: string;
  root: string;
  valid: (ctx: Context) => boolean;
}

// Bind this runtime to its session and resolved models. Model selection starts a new runtime.
export async function resolveAccess(
  ctx: Context,
  c: Config,
  signal: AbortSignal,
): Promise<Access | undefined> {
  const cwd = ctx.cwd,
    session = ctx.sessionManager.getSessionId();
  const { root, identity } = await identify(cwd);
  const header = ctx.sessionManager.getHeader();
  if (header && ((header.id && header.id !== session) || (await identify(header.cwd)).identity !== identity))
    throw Error("ambiguous session scope");
  const main = destination(ctx.model),
    worker = destination(workerModel(ctx, c));
  if (!main || !worker) return;
  const valid = (current: Context) =>
    !signal.aborted &&
    current.cwd === cwd &&
    current.sessionManager.getSessionId() === session &&
    destination(current.model) === main &&
    destination(workerModel(current, c)) === worker;
  if (!valid(ctx)) return;
  const base = join(getAgentDir(), "pmk");
  if (ctx.sessionManager.getSessionFile() || existsSync(base)) privateDirectory(base);
  // Never mix different normalization or exclusion policies in one immutable index.
  const parent = join(base, "memory", hash(JSON.stringify([normalization, identity, c.exclude])));
  return { parent, root, valid };
}
