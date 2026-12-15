import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash } from "./source.js";
import { SqliteStore } from "./sqlite.js";

export type Progress = {
  phase:
    | "empty"
    | "discovering"
    | "awaiting confirmation"
    | "extracting"
    | "validating"
    | "active"
    | "cancelled"
    | "interrupted"
    | "failed";
  generation?: string;
  indexed?: number;
  total?: number;
  calls?: number;
  projectionMax?: number;
  workerMax?: number;
};
export type Audience = { session: string; parentFileHash?: string; rootEvent?: string };
export function privateDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" && (info.mode & 0o077 || info.uid !== process.getuid?.()))
  )
    throw Error("unsafe storage");
}

// Only a durable, validated, closed database can become the active snapshot.
// Readers keep using the old immutable file until they explicitly reopen.
export class Generations {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  constructor(parent: string, identity: string) {
    this.dir = join(parent, "projects", hash(identity));
    privateDirectory(this.dir);
    const file = join(this.dir, "catalog.sqlite");
    if (existsSync(file) && !lstatSync(file).isFile()) throw Error("unsafe catalog");
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=500;PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS catalog(id INTEGER PRIMARY KEY CHECK(id=1),active TEXT,progress TEXT);
 INSERT OR IGNORE INTO catalog(id) VALUES(1);`);
  }
  get active() {
    return this.db.prepare("SELECT active FROM catalog").get()?.active as string | null;
  }
  get progress(): Progress | undefined {
    const s = this.db.prepare("SELECT progress FROM catalog").get()?.progress;
    return s ? JSON.parse(String(s)) : undefined;
  }
  report(p: Progress) {
    this.db.prepare("UPDATE catalog SET progress=?").run(JSON.stringify(p));
  }
  private file(key: string) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw Error("invalid generation");
    const file = join(this.dir, `${key}.sqlite`);
    if (existsSync(file) && !lstatSync(file).isFile()) throw Error("unsafe generation");
    return file;
  }
  stage(key: string) {
    if (this.active === key) throw Error("sealed generation");
    return new SqliteStore(this.file(key), key);
  }
  open(audience: Audience, key = this.active) {
    return key ? new SqliteStore(this.file(key), key, audience) : undefined;
  }
  activate(previous: string | null, key: string, progress: Progress) {
    const result = this.db
      .prepare("UPDATE catalog SET active=?,progress=? WHERE active IS ?")
      .run(key, JSON.stringify(progress), previous);
    if (result.changes !== 1) throw Error("concurrent import");
  }
  close() {
    this.db.close();
  }
}
