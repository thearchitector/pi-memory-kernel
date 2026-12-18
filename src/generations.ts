import { existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash } from "./source.js";
import { ensureSchema, SqliteStore } from "./sqlite.js";
import type { FailureCode } from "./worker.js";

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
  processed?: number;
  repairs?: number;
  reductions?: number;
  pieceLimit?: number;
  retry?: { pieces: number; reason: FailureCode };
  lastRejection?: FailureCode;
  batch?: {
    slots: number;
    passages: number;
    pieces: number;
    inputBytes: number;
    outputMaxBytes: number;
    startedAt: number;
    elapsedMs?: number;
    responseBytes?: number;
    failure?: FailureCode;
  };
  total?: number;
  calls?: number;
  reused?: number;
  inputDigest?: string;
  projectionMax?: number;
  workerMax?: number;
  failure?: FailureCode;
};
export type Snapshot = {
  history?: string;
  documents: { path: string; digest: string; policy: string }[];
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

const catalogSchema = `
CREATE TABLE catalog(id INTEGER PRIMARY KEY CHECK(id=1),active TEXT,progress TEXT);
INSERT INTO catalog(id) VALUES(1);
CREATE TABLE managed(k TEXT PRIMARY KEY,state TEXT NOT NULL,snapshot TEXT);
CREATE TABLE extraction(n INTEGER PRIMARY KEY,k TEXT UNIQUE,scope TEXT,answer TEXT,digest TEXT);`;

// Only a durable, validated, closed database can become the active snapshot.
// Readers keep using the old immutable file until they explicitly reopen.
export class Generations {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private writer?: DatabaseSync;
  constructor(
    parent: string,
    private readonly identity: string,
  ) {
    this.dir = join(parent, "projects", hash(identity));
    privateDirectory(this.dir);
    this.db = new DatabaseSync(this.safe("catalog.sqlite"));
    try {
      this.db.exec("PRAGMA busy_timeout=500;PRAGMA synchronous=FULL;");
      this.transaction(() => ensureSchema(this.db, catalogSchema));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private safe(name: string) {
    const file = join(this.dir, name);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error("unsafe storage");
    return file;
  }
  // Separate rollback-journal database: SQLite releases the reservation even
  // on process death. Readers and progress never wait on the import itself.
  lock() {
    if (this.writer) throw Error("concurrent import");
    const writer = new DatabaseSync(this.safe("import.lock"));
    try {
      writer.exec("BEGIN IMMEDIATE");
      this.writer = writer;
    } catch {
      writer.close();
      throw Error("concurrent import");
    }
  }
  private exclusive() {
    if (!this.writer?.isTransaction) throw Error("import lock required");
  }
  private transaction<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  // Retain only the current policy/model namespace. 1024 answers x <=32KB.
  results(scope: string) {
    this.exclusive();
    this.db.prepare("DELETE FROM extraction WHERE scope<>?").run(scope);
    const get = this.db.prepare("SELECT answer,digest FROM extraction WHERE scope=? AND k=?");
    const put = this.db.prepare("INSERT OR REPLACE INTO extraction(k,scope,answer,digest) VALUES(?,?,?,?)");
    const trim = this.db.prepare(
      "DELETE FROM extraction WHERE n <= (SELECT n FROM extraction ORDER BY n DESC LIMIT 1 OFFSET 1024)",
    );
    return {
      get(k: string) {
        const row = get.get(scope, k);
        if (typeof row?.answer === "string" && row.digest === hash(k + row.answer)) return row.answer;
      },
      put: (k: string, answer: string) => {
        if (Buffer.byteLength(answer) > 32000) return;
        this.transaction(() => {
          put.run(k, scope, answer, hash(k + answer));
          trim.run();
        });
      },
    };
  }
  get active() {
    return this.db.prepare("SELECT active FROM catalog").get()?.active as string | null;
  }
  get snapshot(): Snapshot {
    const key = this.active;
    if (!key) return { documents: [] };
    const raw = this.db
      .prepare("SELECT snapshot FROM managed WHERE k=? AND state='active'")
      .get(key)?.snapshot;
    if (typeof raw !== "string") throw Error("missing snapshot manifest");
    const snapshot: Snapshot = JSON.parse(raw);
    if (hash(JSON.stringify([this.identity, snapshot])) !== key) throw Error("invalid snapshot manifest");
    return snapshot;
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
    return this.safe(`${key}.sqlite`);
  }
  stage(key: string) {
    this.exclusive();
    if (this.active === key) throw Error("sealed generation");
    const file = this.file(key);
    // Keep one resumable attempt. A changed, confirmed manifest supersedes
    // unfinished work, not either of the last two successful snapshots.
    const abandoned = this.db
      .prepare("UPDATE managed SET state='abandoned' WHERE state='staging' AND k<>?")
      .run(key);
    if (abandoned.changes) this.collect();
    const state = this.db.prepare("SELECT state FROM managed WHERE k=?").get(key)?.state;
    // A reversion can select a still-open, previously sealed snapshot. Never
    // open it writable, even briefly. It goes through the read probe instead.
    if (state === "previous" || state === "retired") return;
    if (state && state !== "staging") throw Error("unavailable generation");
    if (!state) {
      if (existsSync(file)) throw Error("untracked generation");
      this.db.prepare("INSERT INTO managed(k,state) VALUES(?,'staging')").run(key);
    }
    return new SqliteStore(file, key);
  }
  open(audience: Audience, key?: string) {
    // Serialize selection + taking a shared pin with collection. The pin
    // outlives this catalog and is automatically dropped on crash.
    let pin: DatabaseSync | undefined;
    try {
      const selected = this.transaction(() => {
        const active = this.active;
        const k = key ?? active;
        if (!k) return;
        if (!existsSync(this.file(k))) throw Error("missing generation");
        if (
          k !== active &&
          !this.db.prepare("SELECT 1 FROM managed WHERE k=? AND state IN ('previous','retired')").get(k)
        )
          this.exclusive();
        pin = new DatabaseSync(this.safe(`${k}.pin`));
        pin.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
        return k;
      });
      if (selected) return new SqliteStore(this.file(selected), selected, audience, () => pin!.close());
    } catch (error) {
      pin?.close();
      throw error;
    }
  }
  activate(previous: string | null, key: string, progress: Progress, snapshot: Snapshot) {
    this.exclusive();
    this.transaction(() => {
      const result = this.db
        .prepare("UPDATE catalog SET active=?,progress=? WHERE active IS ?")
        .run(key, JSON.stringify(progress), previous);
      if (result.changes !== 1) throw Error("concurrent import");
      this.db.exec("UPDATE managed SET state='retired' WHERE state='previous'");
      this.db.prepare("UPDATE managed SET state='previous' WHERE k=?").run(previous);
      const sealed = this.db
        .prepare("UPDATE managed SET state='active',snapshot=? WHERE k=?")
        .run(JSON.stringify(snapshot), key);
      if (!sealed.changes) throw Error("untracked generation");
    });
  }
  collect() {
    this.exclusive();
    // Only collect tracked generations. Never infer ownership from filenames or mtimes.
    const rows = this.db
      .prepare(
        "SELECT k FROM managed WHERE state IN ('retired','abandoned') AND k IS NOT (SELECT active FROM catalog)",
      )
      .all();
    for (const row of rows) {
      const key = String(row.k);
      try {
        this.transaction(() => {
          const file = this.file(key);
          const path = this.safe(`${key}.pin`);
          const pin = new DatabaseSync(path);
          try {
            pin.exec("BEGIN EXCLUSIVE");
          } finally {
            pin.close();
          }
          // No new readers can pin until the catalog transaction ends.
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            const sidecar = this.safe(`${key}.sqlite${suffix}`);
            if (existsSync(sidecar)) unlinkSync(sidecar);
          }
          if (existsSync(file)) unlinkSync(file);
          unlinkSync(path);
          this.db.prepare("DELETE FROM managed WHERE k=?").run(key);
        });
      } catch {
        /* Busy or unsafe: leave registered for a later sweep. */
      }
    }
  }
  close() {
    try {
      this.writer?.close();
    } finally {
      this.db.close();
    }
  }
}
