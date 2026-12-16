import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type ExtensionContext as Context, getAgentDir } from "@earendil-works/pi-coding-agent";
import { type Config, config, preferences } from "./config.js";
import { identify } from "./discovery.js";
import { privateDirectory } from "./generations.js";
import { hash } from "./source.js";

export function settings() {
  const file = join(getAgentDir(), "pmk.json");
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return config(preferences.parse(raw));
}

export function workerModel(ctx: Context, c: Config): Context["model"] {
  const m = c.workerModel;
  return m ? ctx.modelRegistry.find(m.slice(0, m.indexOf("/")), m.slice(m.indexOf("/") + 1)) : ctx.model;
}

function destination(model: Context["model"]) {
  if (!model) throw Error("model unavailable");
  return [model.provider, model.id, model.api, model.baseUrl];
}

// Consent is local to Pi, never read from the project or a transcript. One
// replaceable receipt per canonical directory. Never persist addresses or keys.
function receipt(file: string, approval?: string) {
  if (existsSync(file) && !lstatSync(file).isFile()) throw Error("unsafe permission store");
  if (!approval && !existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: !approval });
  try {
    if (approval) {
      db.exec("CREATE TABLE IF NOT EXISTS grant_scope(id INTEGER PRIMARY KEY CHECK(id=1),digest TEXT)");
      db.prepare("INSERT OR REPLACE INTO grant_scope VALUES(1,?)").run(approval);
    }
    return db.prepare("SELECT digest FROM grant_scope WHERE id=1").get()?.digest;
  } finally {
    db.close();
  }
}

export interface Access {
  parent: string;
  root: string;
  valid: (ctx: Context) => boolean;
}
export async function authorize(ctx: Context, c: Config, signal: AbortSignal, interactive = true) {
  const { root, identity } = await identify(ctx.cwd);
  const header = ctx.sessionManager.getHeader();
  if (
    header &&
    ((header.id && header.id !== ctx.sessionManager.getSessionId()) ||
      (await identify(header.cwd)).identity !== identity)
  )
    throw Error("ambiguous session scope");
  const cwd = ctx.cwd,
    session = ctx.sessionManager.getSessionId();
  const worker = workerModel(ctx, c),
    main = ctx.model;
  if (!worker || !main) return;
  const scope = (current: Context) =>
    hash(
      JSON.stringify([
        "pmk-project-consent/1",
        identity,
        c.exclude,
        destination(current.model),
        destination(workerModel(current, c)),
      ]),
    );
  const digest = scope(ctx);
  const valid = (current: Context) =>
    !signal.aborted &&
    current.cwd === cwd &&
    current.sessionManager.getSessionId() === session &&
    !!current.model &&
    !!workerModel(current, c) &&
    digest === scope(current);
  const base = join(getAgentDir(), "pmk");
  const grants = join(base, "permissions");
  const file = join(grants, `${identity}.sqlite`);
  if (existsSync(base)) privateDirectory(base);
  if (existsSync(grants)) privateDirectory(grants);
  signal.throwIfAborted();
  if (receipt(file) !== digest) {
    if (!interactive || !ctx.hasUI || (ctx.mode !== "tui" && ctx.mode !== "rpc")) return;
    const ok = await ctx.ui.confirm(
      "Authorize Pi Memory Kernel for this project?",
      [
        `Directory: ${JSON.stringify(root)}`,
        `Store searchable copies of visible session history and tool data in local, unencrypted SQLite under ${JSON.stringify(base)}. These may contain secrets. Artifact references and their metadata may be stored and recalled, not followed.`,
        `Additional inference: ${JSON.stringify(`${worker.provider}/${worker.id}`)} receives excerpts and inferred records. Calls may incur charges or use subscription quota. Redaction is incomplete.`,
        `Recalled content goes to ${JSON.stringify(`${main.provider}/${main.id}`)}. PMK provides automatic recall and compaction. Approve only if no other extension owns compaction.`,
        "PMK indexes this session’s visible history. Approval also applies to future sessions here. Other sessions and documents require separate import confirmation. Decline to keep native Pi.",
      ].join("\n"),
      { signal },
    );
    if (!ok || !valid(ctx)) return;
    privateDirectory(base);
    privateDirectory(grants);
    if (receipt(file, digest) !== digest) throw Error("unable to save permission");
  }
  if (!valid(ctx)) return;
  // Never mix different normalization or exclusion policies in one immutable index.
  const parent = join(base, "memory", hash(JSON.stringify(["pmk-index/1", identity, c.exclude])));
  return { parent, root, valid };
}
