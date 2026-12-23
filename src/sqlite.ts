import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { type ArtifactHit, type ArtifactSearch, fingerprint } from "./artifacts.js";
import type { Checkpoint, Job, MemoryStore, Piece, RecordVersion, Search } from "./contract.js";
import { ExtractionQueue } from "./queue.js";
import { cost, hash, type Origin, type Source, split } from "./source.js";
import type { FailureCode } from "./worker.js";

const schema = `
CREATE TABLE state(session TEXT PRIMARY KEY,generation INTEGER NOT NULL);
CREATE TABLE source(id TEXT PRIMARY KEY,parent TEXT REFERENCES source,role TEXT,digest TEXT,target TEXT REFERENCES source,time TEXT,cp TEXT);
CREATE TABLE piece(pid INTEGER PRIMARY KEY,id TEXT REFERENCES source,part INTEGER,body TEXT,digest TEXT,omission TEXT CHECK(omission IN ('excluded','image','truncated')), UNIQUE(id,part));
CREATE VIRTUAL TABLE raw USING fts5(body,content=piece,content_rowid=pid);
CREATE TABLE edits(pos INTEGER PRIMARY KEY,id TEXT UNIQUE REFERENCES source,target TEXT REFERENCES source);
CREATE TABLE path(pos INTEGER PRIMARY KEY,id TEXT UNIQUE REFERENCES source);
CREATE TABLE live(n INTEGER PRIMARY KEY,pid INTEGER UNIQUE REFERENCES piece,id TEXT REFERENCES source,role TEXT);
CREATE INDEX roles ON live(role,n); CREATE INDEX live_id ON live(id);
CREATE TABLE job(k TEXT PRIMARY KEY,prev TEXT,epoch TEXT,start INTEGER,end INTEGER,cutoff TEXT REFERENCES source,model TEXT,attempt INTEGER,status TEXT,created INTEGER,receipt TEXT);
CREATE INDEX chain ON job(prev,status,epoch);
CREATE TABLE applied(n INTEGER PRIMARY KEY,k TEXT UNIQUE REFERENCES job);
CREATE TABLE version(v INTEGER PRIMARY KEY,r TEXT,rev TEXT UNIQUE,k TEXT REFERENCES job,data TEXT,body TEXT,open INTEGER,status TEXT);
CREATE INDEX byJob ON version(k); CREATE INDEX revisions ON version(r,v);
CREATE VIRTUAL TABLE facts USING fts5(body,content=version,content_rowid=v);
CREATE TABLE head(r TEXT PRIMARY KEY,v INTEGER UNIQUE REFERENCES version,open INTEGER);
CREATE INDEX frontier ON head(open,v);
CREATE TABLE edge(v INTEGER REFERENCES version,r TEXT,PRIMARY KEY(v,r));CREATE INDEX reverse ON edge(r,v);
CREATE TABLE topic(v INTEGER REFERENCES version,t TEXT,PRIMARY KEY(v,t));CREATE INDEX labels ON topic(t,v);
CREATE TABLE pin(id TEXT REFERENCES source,r TEXT,enabled INTEGER,PRIMARY KEY(id,r));
CREATE TABLE checkpoint(k TEXT PRIMARY KEY,leaf TEXT REFERENCES source,kept TEXT REFERENCES source,summary TEXT,confirmed TEXT REFERENCES source);
CREATE INDEX confirmed ON checkpoint(confirmed);
CREATE TABLE origins(id TEXT PRIMARY KEY REFERENCES source,session TEXT,entry TEXT,family TEXT,fileHash TEXT,rootEvent TEXT,data TEXT);
CREATE INDEX families ON origins(family);
CREATE TABLE citation(v INTEGER REFERENCES version,pid INTEGER REFERENCES piece,PRIMARY KEY(v,pid));
CREATE INDEX cited ON citation(pid,v);
CREATE TABLE artifact(
  key TEXT PRIMARY KEY,entry TEXT NOT NULL REFERENCES source,pid INTEGER NOT NULL REFERENCES piece,
  name TEXT NOT NULL,fingerprint TEXT NOT NULL,rev TEXT,prior TEXT REFERENCES artifact(key),data TEXT NOT NULL);
CREATE INDEX artifactName ON artifact(name);
CREATE INDEX artifactSource ON artifact(pid);
CREATE INDEX artifactEntry ON artifact(entry);
CREATE INDEX artifactPrevious ON artifact(prior);
CREATE INDEX artifactHash ON artifact(fingerprint);`;

// Create the full schema only in an empty database, inside the caller's transaction.
export function ensureSchema(db: DatabaseSync, ddl?: string) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const app = db.prepare("PRAGMA application_id").get()?.application_id;
  const pmk = 0x504d4b; // ASCII "PMK"
  if (app === pmk && version === 2) return false;
  if (!ddl || app !== 0 || version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())
    throw Error("unsupported database schema");
  db.exec(ddl);
  db.exec(`PRAGMA application_id=${pmk};PRAGMA user_version=2`);
  return true;
}
// Both ends must be visible, including the registration itself. Project
// readers' path and live views already hide the reader's imported family.
const visibleLinks = `artifact b JOIN path x ON x.id=b.entry JOIN live l ON b.pid=l.pid`;
const activeLink = `NOT EXISTS (SELECT 1 FROM edits WHERE target=b.entry)`;
const replaced = `EXISTS(SELECT 1 FROM artifact newer JOIN path z ON z.id=newer.entry
  WHERE newer.prior=b.key AND NOT EXISTS(SELECT 1 FROM edits WHERE target=newer.entry))`;
const cols = "l.n pos,p.id,p.part,p.body text,p.digest,l.role,p.omission";
const valid = "v.status NOT IN ('superseded','contradicted','stale','resolved')";
const read = (r: Record<string, unknown>): RecordVersion => JSON.parse(String(r.data));
const data = "v.data";
const checked = (piece: Piece) => {
  if (hash(piece.text) !== piece.digest) throw Error("corrupt evidence");
  return piece;
};
const bound = (n: number) => Math.min(256, Math.max(1, Math.floor(n)));
function match(q: string, phrase = false) {
  const tokens = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (phrase) return tokens.length ? `"${tokens.slice(0, 32).join(" ")}"` : "";
  return [...new Set(tokens)]
    .slice(0, 12)
    .map((t) => `"${t.slice(0, 96)}"`)
    .join(" OR ");
}

// A live lineage has one exclusive writer. Sealed project generations have only readers.
type Reader = { session: string; parentFileHash?: string; rootEvent?: string };
export class SqliteStore implements MemoryStore {
  private db: DatabaseSync;
  private sql = new Map<string, StatementSync>();
  private nested = false;
  private queue?: ExtractionQueue;
  private delta?: { pieces: number; admitted: number; covered: number; committed: number; reset: boolean };
  // Track only the active runtime. Navigation, edits and reactivated jobs
  // can move both ends of the queue; reconcile once per outer transaction.
  trackQueue() {
    this.queue ??= new ExtractionQueue();
    this.resetQueue();
    return this.queue;
  }
  private resetQueue() {
    const n = this.cursor.n;
    const { lag, bytes } = this.one(
      "SELECT count(*) lag, coalesce(sum(octet_length(body)),0) bytes FROM live JOIN piece USING(pid) WHERE n>?",
      n,
    );
    this.queue!.reset(lag, bytes, this.one("SELECT count(*) covered FROM live WHERE n<=?", n).covered);
  }
  policy = 0;
  // Runtime only. Generation fences edits/navigation; reactivation of an
  // already stored descendant may also restore previously committed jobs.
  frontierRevision = 0;
  generation = 0;
  constructor(
    file: string,
    readonly session: string,
    reader?: Reader,
    private readonly onClose?: () => void,
  ) {
    this.db = new DatabaseSync(file, { allowExtension: false, readOnly: !!reader });
    try {
      this.db.exec("PRAGMA temp_store=MEMORY");
      if (reader) {
        ensureSchema(this.db);
        if (this.one("SELECT session FROM state")?.session !== session)
          throw Error("wrong project generation");
        this.db.exec(`CREATE TEMP TABLE hidden(family TEXT PRIMARY KEY);`);
        this.run(
          `INSERT OR IGNORE INTO hidden SELECT family FROM origins WHERE session=? OR fileHash=? OR rootEvent=?`,
          reader.session,
          reader.parentFileHash ?? null,
          reader.rootEvent ?? null,
        );
        // Shadow only the materialized visibility indexes. Project evidence and
        // revisions stay immutable and use exactly the live store's query paths.
        this.db.exec(`CREATE TEMP VIEW visible AS SELECT id FROM main.origins WHERE family NOT IN (SELECT family FROM hidden);
          CREATE TEMP VIEW live AS SELECT l.* FROM main.live l JOIN visible USING(id);
          CREATE TEMP VIEW path AS SELECT a.* FROM main.path a JOIN visible USING(id);
          CREATE TEMP VIEW applied AS SELECT a.* FROM main.applied a JOIN main.job j USING(k) JOIN visible ON visible.id=j.cutoff;
          CREATE TEMP VIEW head AS SELECT h.* FROM main.head h JOIN main.version v USING(v) JOIN applied a USING(k);
          PRAGMA query_only=ON;`);
        return;
      }
      this.db.exec(
        "PRAGMA foreign_keys=ON;PRAGMA busy_timeout=500;PRAGMA locking_mode=EXCLUSIVE;PRAGMA synchronous=FULL;PRAGMA cache_size=-8192;",
      );
      this.db.exec("BEGIN IMMEDIATE");
      if (ensureSchema(this.db, schema)) this.run("INSERT INTO state VALUES(?,0)", session);
      if (this.one("SELECT session FROM state")?.session !== session) throw Error("wrong scope");
      this.bump();
      this.db.exec(
        "UPDATE job SET status='retry' WHERE status='running'; UPDATE job SET attempt=0 WHERE status IN ('failed','retry') AND attempt>=3;COMMIT;PRAGMA journal_mode=WAL;",
      );
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private stmt(q: string) {
    let s = this.sql.get(q);
    if (!s) {
      s = this.db.prepare(q);
      if (this.sql.size >= 128) this.sql.delete(this.sql.keys().next().value!);
      this.sql.set(q, s);
    }
    return s;
  }
  private one(q: string, ...args: SQLInputValue[]): any {
    return this.stmt(q).get(...args);
  }
  private all(q: string, ...args: SQLInputValue[]): any[] {
    return this.stmt(q).all(...args);
  }
  private run(q: string, ...args: SQLInputValue[]) {
    return this.stmt(q).run(...args);
  }
  private bump() {
    this.generation = this.one("UPDATE state SET generation=generation+1 RETURNING generation").generation;
  }
  batch<T>(fn: () => T): T {
    if (this.nested) return fn();
    const g = this.generation;
    this.db.exec("BEGIN IMMEDIATE");
    this.nested = true;
    this.delta = this.queue ? { pieces: 0, admitted: 0, covered: 0, committed: 0, reset: false } : undefined;
    let result: T;
    try {
      if (this.one("SELECT generation FROM state").generation !== g) throw Error("writer fenced");
      result = fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.delta = undefined;
      this.db.exec("ROLLBACK");
      this.generation = g;
      throw e;
    } finally {
      this.nested = false;
    }
    const delta = this.delta;
    this.delta = undefined;
    if (delta) {
      if (delta.reset || this.generation !== g) this.resetQueue();
      else this.queue!.update(delta.pieces, delta.admitted, delta.covered, delta.committed);
    }
    return result;
  }
  origin(id: string): Origin | undefined {
    const row = this.one("SELECT data FROM origins JOIN path USING(id) WHERE id=?", id);
    return row ? JSON.parse(row.data) : undefined;
  }
  hasSource(id: string) {
    return !!this.one("SELECT 1 FROM source WHERE id=?", id);
  }
  // Copy only whole, independent import lanes. Preserve record and revision IDs;
  // rebind each job to this generation's positions using the ordinary commit checks.
  *retain(previous: SqliteStore, keep: (origin: Origin) => boolean) {
    let parentId: string | null = null,
      count = 0,
      scanned = 0;
    for (const row of previous
      .stmt(`SELECT s.id,s.time,s.role,o.data FROM path x
      JOIN source s ON s.id=x.id JOIN origins o ON s.id=o.id ORDER BY x.pos`)
      .iterate()) {
      if (++scanned % 64 === 0) yield;
      const origin: Origin = JSON.parse(String(row.data));
      if (!keep(origin)) continue;
      const id = String(row.id);
      const parts = previous.all("SELECT body,digest,omission FROM piece WHERE id=? ORDER BY part", id);
      if (parts.some((p) => hash(p.body) !== p.digest)) throw Error("invalid retained evidence");
      const links: Source["links"] = [];
      for (const r of previous.all("SELECT key,data,fingerprint FROM artifact WHERE entry=?", id)) {
        const link = JSON.parse(r.data);
        if (fingerprint(link) !== r.fingerprint) throw Error("invalid retained link");
        links[Number(r.key.split("#")[1])] = link;
      }
      this.append({
        id,
        parentId,
        origin,
        role: String(row.role),
        time: row.time == null ? undefined : String(row.time),
        text: parts.map((p) => p.body).join(""),
        omission: parts[0]?.omission ?? undefined,
        links,
      });
      parentId = id;
      count++;
    }
    let committed = Number(this.one("SELECT count(*) n FROM applied").n);
    let processed = 0;
    for (const row of previous
      .stmt(`SELECT j.k,j.model,j.receipt,o.data FROM applied a
      JOIN job j USING(k) JOIN origins o ON o.id=j.cutoff ORDER BY a.n`)
      .iterate()) {
      if (++processed % 8 === 0) yield;
      if (!keep(JSON.parse(String(row.data)))) continue;
      if (committed-- > 0) continue;
      const receipt = JSON.parse(String(row.receipt));
      const parts = this.pending(receipt.length);
      if (JSON.stringify(parts.map((p) => [p.id, p.part, p.digest])) !== row.receipt)
        throw Error("invalid retained job");
      const job = this.begin(parts, String(row.model));
      const changes = previous
        .all("SELECT data FROM version WHERE k=? ORDER BY v", row.k)
        .map((r) => ({ ...read(r), job: job.key }));
      this.apply(job, parts, changes);
    }
    return { count, parentId };
  }
  validateImport(expected: number) {
    const n = this.one("SELECT count(*) n FROM origins").n;
    if (
      n !== expected ||
      this.pending(1).length ||
      this.one("PRAGMA quick_check").quick_check !== "ok" ||
      this.one("PRAGMA foreign_key_check")
    )
      throw Error("invalid import");
    this.db.exec(
      "INSERT INTO raw(raw,rank) VALUES('integrity-check',1); INSERT INTO facts(facts,rank) VALUES('integrity-check',1)",
    );
    for (const row of this.stmt(
      "SELECT b.*,p.id,p.part,p.digest FROM artifact b JOIN piece p USING(pid)",
    ).iterate()) {
      const link = JSON.parse(String(row.data));
      if (
        fingerprint(link) !== row.fingerprint ||
        row.name !== link.artifact ||
        row.id !== link.evidence.id ||
        row.part !== link.evidence.part ||
        row.digest !== link.evidence.digest ||
        this.origin(String(row.entry))?.family !== this.origin(String(row.id))?.family
      )
        throw Error("invalid artifact receipt");
    }
    for (const row of this.stmt("SELECT digest,body FROM piece").iterate())
      if (hash(String(row.body)) !== row.digest) throw Error("digest mismatch");
    for (const row of this.stmt(
      "SELECT v.data,j.cutoff,j.end FROM version v JOIN job j USING(k)",
    ).iterate()) {
      const r = read(row),
        lane = this.origin(String(row.cutoff))?.session;
      if (
        !lane ||
        r.project ||
        !r.evidence.length ||
        r.evidence.some((ref) => {
          const p = this.evidence(ref.id, ref.part, ref.digest);
          return !p || p.pos > Number(row.end) || this.origin(ref.id)?.session !== lane;
        })
      )
        throw Error("invalid imported provenance");
    }
  }
  rebuild() {
    this.batch(() => {
      const id = this.leaf;
      this.select(null);
      this.select(id);
      this.db.exec(
        "INSERT INTO raw(raw) VALUES('rebuild'); INSERT INTO facts(facts) VALUES('rebuild');UPDATE job SET attempt=0,status='retry' WHERE status!='done'",
      );
    });
  }
  close() {
    this.sql.clear();
    this.db.close();
    this.onClose?.();
  }
  get leaf(): string | null {
    return this.one("SELECT id FROM path ORDER BY pos DESC LIMIT 1")?.id ?? null;
  }
  get epoch(): string {
    return this.one("SELECT id FROM edits ORDER BY pos DESC LIMIT 1")?.id ?? "";
  }
  private get cursor() {
    return this.one("SELECT n,k FROM applied ORDER BY n DESC LIMIT 1") ?? { n: 0, k: "" };
  }
  private activate(id: string, role: string, target?: string) {
    const pos = Number(this.run("INSERT INTO path(id) VALUES(?)", id).lastInsertRowid);
    if (target) {
      const original = this.one("SELECT s.role FROM path a JOIN source s ON s.id=a.id WHERE s.id=?", target);
      if (!original) throw Error("foreign edit");
      this.run("DELETE FROM live WHERE id=? OR id IN (SELECT id FROM edits WHERE target=?)", target, target);
      this.run("INSERT INTO edits VALUES(?,?,?)", pos, id, target);
      role = original.role;
    }
    this.run("INSERT INTO live SELECT ?+part,pid,id,? FROM piece WHERE id=?", pos * 1000000, role, id);
  }
  append(s: Source) {
    this.batch(() => {
      const digest = hash(
        JSON.stringify([
          s.parentId,
          s.role,
          s.text,
          s.omission,
          s.target,
          s.checkpoint,
          s.origin,
          ...(s.links?.length ? [s.links] : []),
        ]),
      );
      const existing = this.one("SELECT digest FROM source WHERE id=?", s.id);
      if (existing && existing.digest !== digest) throw Error("immutable source conflict");
      if (existing && this.one("SELECT 1 FROM path WHERE id=?", s.id)) return;
      if (s.parentId !== this.leaf) throw Error("missing or inactive parent");
      if (!existing) {
        this.run(
          "INSERT INTO source VALUES(?,?,?,?,?,?,?)",
          s.id,
          s.parentId,
          s.role,
          digest,
          s.target ?? null,
          s.time ?? null,
          JSON.stringify(s.checkpoint ?? null),
        );
        const o = s.origin;
        if (o)
          this.run(
            "INSERT INTO origins VALUES(?,?,?,?,?,?,?)",
            s.id,
            o.session,
            o.entry,
            o.family,
            o.fileHash ?? null,
            o.rootEvent ?? null,
            JSON.stringify(o),
          );
        let i = 0;
        for (const body of split(s.text)) {
          if (i >= 1000000) throw Error("source too large");
          const pid = this.run(
            "INSERT INTO piece(id,part,body,digest,omission) VALUES(?,?,?,?,?)",
            s.id,
            i++,
            body,
            hash(body),
            s.omission ?? null,
          ).lastInsertRowid;
          this.run("INSERT INTO raw(rowid,body) VALUES(?,?)", pid, body);
        }
        if (this.delta) {
          this.delta.pieces += i;
          this.delta.admitted += cost(s.text);
        }
      } else if (this.delta) this.delta.reset = true;
      this.activate(s.id, s.role, s.target);
      if (s.role === "user" || s.target || s.links?.length) this.policy++;
      if (!existing && s.links?.length) this.storeLinks(s);
      if (s.target) {
        this.bump();
        // Fence every lease, but an edit cannot affect a job that ended
        // before its target. Keep that entire prefix, including original
        // record/revision IDs. Roll back the *whole* crossing transaction.
        this.db.exec("UPDATE job SET status='retry' WHERE status='running'");
        const cut = this.one("SELECT pos*1000000 n FROM path WHERE id=?", s.target).n;
        if (this.cursor.n >= cut) {
          this.run("DELETE FROM applied WHERE n>=?", cut);
          this.db.exec(`DELETE FROM head;
            INSERT INTO head SELECT r,max(v),open FROM version JOIN applied USING(k) GROUP BY r`);
        }
      }
      if (existing) {
        this.restore();
        this.frontierRevision++;
        this.policy++;
      }
      if (s.checkpoint) {
        const cp = this.one("SELECT * FROM checkpoint WHERE k=?", s.checkpoint.key);
        if (
          cp &&
          cp.leaf === s.parentId &&
          cp.kept === s.checkpoint.kept &&
          hash(cp.summary) === s.checkpoint.digest
        )
          this.run("UPDATE checkpoint SET confirmed=? WHERE k=?", s.id, cp.k);
      }
    });
  }
  private storeLinks(s: Source) {
    for (const [slot, link] of (s.links ?? []).entries()) {
      if (!link) continue;
      const ref = link.evidence;
      const p = this.one(
        "SELECT p.pid,p.body text,p.omission FROM piece p JOIN live l USING(pid) WHERE p.id=? AND p.part=? AND p.digest=?",
        ref.id,
        ref.part,
        ref.digest,
      );
      if (!p || hash(p.text) !== ref.digest || p.omission || (link.via === "tool") !== (s.id === ref.id))
        continue;
      if (s.origin && this.origin(ref.id)?.family !== s.origin.family) continue;
      const key = fingerprint(link);
      if (this.artifacts({ fingerprint: key, limit: 1 }).length) continue;
      if (link.supersedes) {
        const old = this.artifacts({ id: link.supersedes, limit: 1 })[0]?.link;
        if (
          !old ||
          old.via !== "agent" ||
          old.target?.id !== link.target?.id ||
          old.target?.rev !== link.target?.rev ||
          old.evidence.id !== ref.id ||
          old.evidence.part !== ref.part
        )
          continue;
      }
      // Original revision identifiers are provenance, not regenerated IDs.
      // Imported copies resolve via the remapped source instead.
      this.run(
        "INSERT INTO artifact VALUES(?,?,?,?,?,?,?,?)",
        `${s.id}#${slot}`,
        s.id,
        p.pid,
        link.artifact,
        key,
        s.origin ? null : (link.target?.rev ?? null),
        link.supersedes ?? null,
        JSON.stringify(link),
      );
    }
  }
  artifactKeys(cues: string[]) {
    if (!cues.length || !this.one("SELECT 1 FROM artifact LIMIT 1")) return [];
    const hits = this.all(
      `SELECT DISTINCT b.name FROM ${visibleLinks} WHERE b.name IN (SELECT value FROM json_each(?))
      AND ${activeLink} AND NOT ${replaced} ORDER BY b.name LIMIT 8`,
      JSON.stringify(cues.slice(0, 50)),
    );
    return hits.map((r) => String(r.name)).sort();
  }
  artifacts(o: ArtifactSearch): ArtifactHit[] {
    const args: SQLInputValue[] = [];
    const filters = [activeLink];
    if (o.artifacts) {
      filters.push("b.name IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(o.artifacts));
    }
    if (o.id) {
      filters.push("b.key=?");
      args.push(o.id);
    }
    if (o.fingerprint) {
      filters.push("b.fingerprint=?");
      args.push(o.fingerprint);
    }
    if (o.recordIds) {
      filters.push("v.r IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(o.recordIds));
    }
    if (o.evidenceIds) {
      filters.push("EXISTS(SELECT 1 FROM json_each(?) WHERE value=p.id OR value=p.id||'#'||p.part)");
      args.push(JSON.stringify(o.evidenceIds));
    }
    if (!o.historical) {
      filters.push(`NOT ${replaced}`);
      // A retired record-specific association is not evidence for its successor.
      // In a fork with regenerated IDs only the original source pointer survives.
      filters.push(
        "b.rev IS NULL OR v.v IS NOT NULL OR NOT EXISTS(SELECT 1 FROM version old JOIN applied USING(k) WHERE old.rev=b.rev)",
      );
    }
    const rows = this.all(
      `SELECT b.entry,b.key,b.data metadata,v.data,v.v<>h.v retired,${replaced} replaced
      FROM ${visibleLinks} JOIN piece p ON p.pid=b.pid
      LEFT JOIN citation c ON c.pid=b.pid AND EXISTS(
        SELECT 1 FROM version v JOIN ${o.historical ? "applied USING(k)" : "head USING(v)"} WHERE v.v=c.v AND (b.rev IS NULL OR (v.rev=b.rev AND v.r=json_extract(b.data,'$.target.id'))) ${o.historical ? "" : `AND ${valid}`})
      LEFT JOIN version v ON v.v=c.v LEFT JOIN head h ON h.r=v.r
      WHERE ${filters.map((f) => `(${f})`).join(" AND ")} ORDER BY x.pos DESC,b.key,c.v DESC LIMIT ? OFFSET ?`,
      ...args,
      bound(o.limit),
      o.offset ?? 0,
    );
    return rows.map((row) => ({
      id: row.key,
      entry: row.entry,
      link: JSON.parse(row.metadata),
      superseded: !!row.replaced,
      record: row.data
        ? row.retired
          ? { ...read(row), status: "superseded" as const }
          : read(row)
        : undefined,
    }));
  }
  select(id: string | null) {
    this.batch(() => {
      if (id === this.leaf) return;
      if (id && !this.one("SELECT 1 FROM source WHERE id=?", id)) throw Error("unknown leaf");
      this.bump();
      this.db.exec("UPDATE job SET status='retry' WHERE status='running'");
      this.db.exec(
        "DELETE FROM path;DELETE FROM live;DELETE FROM edits;DELETE FROM applied;DELETE FROM head",
      );
      // Rare branch reset: stream the ancestor chain in root-first order from disk.
      for (const s of this.stmt(
        `WITH RECURSIVE a(id,parent,role,target,n) AS (SELECT id,parent,role,target,0 FROM source WHERE id=? UNION ALL SELECT s.id,s.parent,s.role,s.target,n+1 FROM source s JOIN a ON s.id=a.parent) SELECT * FROM a ORDER BY n DESC`,
      ).iterate(id))
        this.activate(String(s.id), String(s.role), s.target ? String(s.target) : undefined);
      this.restore();
    });
  }
  private restore() {
    const epoch = this.epoch;
    let cur = this.cursor;
    for (;;) {
      const j = this.one(
        `SELECT j.end n,j.k FROM job j JOIN live l ON l.n=j.end AND l.id=j.cutoff
         LEFT JOIN edits own ON own.id=j.epoch
         WHERE j.prev=? AND j.status='done' AND (j.epoch=? OR (
           (j.epoch='' OR own.id IS NOT NULL) AND NOT EXISTS (
             SELECT 1 FROM edits x JOIN path t ON t.id=x.target
             WHERE x.pos>coalesce(own.pos,0) AND t.pos*1000000<=j.end)))
         ORDER BY coalesce(own.pos,0) DESC,j.end DESC,j.k LIMIT 1`,
        cur.k,
        epoch,
      );
      if (!j) break;
      this.install(j.n, j.k);
      cur = j;
    }
  }
  private install(end: number, key: string) {
    this.run("INSERT INTO applied VALUES(?,?)", end, key);
    this.run("INSERT OR REPLACE INTO head(r,v,open) SELECT r,v,open FROM version WHERE k=?", key);
  }
  pending(limit: number): Piece[] {
    return this.all(
      `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.n>? ORDER BY l.n LIMIT ?`,
      this.cursor.n,
      bound(limit),
    ).map(checked);
  }
  // Narrow lookup hints to the immediate visible ancestry of the worker
  // cutoff. Never follow a pointer through a context edit or into the future.
  preceding(id: string) {
    return this.all(
      `SELECT id FROM path WHERE pos < (SELECT pos FROM path WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM edits WHERE target=path.id) ORDER BY pos DESC LIMIT 8`,
      id,
    ).map((r) => String(r.id));
  }
  recent(limit: number, offset: number, omitId?: string) {
    return this.all(
      `SELECT ${cols} FROM live l JOIN piece p USING(pid) ${omitId ? "WHERE p.id<>?" : ""} ORDER BY l.n DESC LIMIT ? OFFSET ?`,
      ...(omitId ? [omitId] : []),
      bound(limit),
      offset,
    ).map(checked);
  }
  // Fence a projection lease when a later observation changes, even if
  // the final piece is the same routine acknowledgment on every turn.
  // Only read metadata for the bounded window used by qualification.
  observationKey() {
    if (!this.one("SELECT 1 FROM head WHERE open=1 LIMIT 1")) return "";
    const seen = new Set<string>();
    for (const row of this.all(
      `SELECT l.role,p.digest,l.n>(SELECT coalesce(max(n),0) FROM applied) pending
       FROM (SELECT * FROM live ORDER BY n DESC LIMIT 16) l JOIN piece p USING(pid)
       WHERE l.role IN ('toolResult','bashExecution') AND p.omission IS NULL ORDER BY l.n DESC`,
    ))
      seen.add(`${row.role}:${row.digest}:${row.pending}`);
    return hash([...seen].join(";"));
  }
  focus(): Piece[] {
    // Keep an assistant cue even when a single long result occupies all
    // five recent pieces. The most recent user still terminates the list.
    const recent = this.recent(5, 0);
    if (!recent.some((p) => p.role === "assistant"))
      recent.push(
        ...this.all(
          `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.role='assistant' ORDER BY n DESC LIMIT 1`,
        ).map(checked),
      );
    return recent.concat(
      this.all(
        `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.role='user' ORDER BY n DESC LIMIT 1`,
      ).map(checked),
    );
  }
  anchors(limit: number, offset = 0): Piece[] {
    return this.all(
      `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.role='user' AND p.part=0 ORDER BY n DESC LIMIT ? OFFSET ?`,
      bound(limit),
      offset,
    ).map(checked);
  }
  anchorRuns(limit: number) {
    // Identical incomplete text need not mean identical requirements. Never fold it.
    return this.all(
      `WITH users AS (
      SELECT ${cols},CASE WHEN p.omission IS NULL AND NOT EXISTS(SELECT 1 FROM piece more WHERE more.id=p.id AND more.part=1) THEN p.digest END whole
      FROM live l JOIN piece p USING(pid) WHERE l.role='user' AND p.part=0
    ), boundaries AS (
      SELECT *,CASE WHEN whole=lag(whole) OVER(ORDER BY pos) THEN 0 ELSE 1 END boundary FROM users
    ), grouped AS (
      SELECT *,sum(boundary) OVER(ORDER BY pos) run FROM boundaries
    ) SELECT max(pos) pos,id,part,text,digest,role,omission,count(*) repeats FROM grouped GROUP BY run ORDER BY pos DESC LIMIT ?`,
      bound(limit),
    ).map((row) => ({ ...checked(row), repeats: Number(row.repeats) }));
  }
  evidence(id: string, part = 0, digest?: string): Piece | undefined {
    const p = this.one(
      `SELECT ${cols} FROM piece p JOIN live l USING(pid) WHERE p.id=? AND part=?`,
      id,
      part,
    );
    if (p && (hash(p.text) !== p.digest || (digest && p.digest !== digest)))
      throw Error("evidence digest mismatch");
    return p;
  }
  boundaries(limit: number, offset: number) {
    return this.all(
      "SELECT id FROM source JOIN path USING(id) WHERE role='compaction' ORDER BY pos DESC LIMIT ? OFFSET ?",
      bound(limit),
      offset,
    ).map((r) => String(r.id));
  }
  // A disposition belongs to an interpretation, never to the raw event itself.
  // Look through applied predecessors (the last revision may have dropped a
  // citation), then follow only a fresh source from the current change.
  disposition(piece: Piece) {
    const row = this.one(
      `SELECT v.data,j.start,j.end FROM piece p JOIN live l USING(pid)
       JOIN citation c USING(pid) JOIN version old ON old.v=c.v
       JOIN applied a ON a.k=old.k JOIN head h ON h.r=old.r
       JOIN version v ON v.v=h.v JOIN job j ON j.k=v.k
       WHERE p.id=? AND p.part=? AND p.digest=? AND old.v<>h.v
       AND (v.status IN ('contradicted','superseded','resolved','stale')
         OR (json_extract(v.data,'$.operation') IN ('UPDATE','MERGE','FRONTIER_UPDATE')
             AND json_extract(v.data,'$.statement','$.conditions','$.implication','$.reopenWhen')
               <>json_extract(old.data,'$.statement','$.conditions','$.implication','$.reopenWhen')))
       ORDER BY j.end DESC,h.r LIMIT 1`,
      piece.id,
      piece.part,
      piece.digest,
    );
    if (!row) return;
    const version = read(row);
    for (const x of version.evidence) {
      const update = this.evidence(x.id, x.part, x.digest);
      if (update && update.pos >= row.start && update.pos <= row.end)
        return {
          record: version.id,
          revision: version.rev,
          status: version.status === "proposed" ? "revised" : version.status,
          update,
        };
    }
  }
  search(o: Search) {
    const q = match(o.query ?? "", o.phrase);
    if (!q && !o.ids?.length) return [];
    // Prefer complete identifier matches, then break ties by local proximity and BM25.
    const words = Array.from(new Set((o.query ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu))).slice(0, 6);
    const positions = words.map(() => "NULLIF(instr(lower(p.body),?),0)").join(",");
    // Phrase probes discard saturated cues. Read in FTS index order and
    // stop at the small limit instead of scoring every common occurrence.
    const proximity = !o.phrase && words.length > 1 ? `coalesce(max(${positions}),2147483647),` : "";
    // Repeated measurements can crowd out the start and outcome of an
    // investigation. Keep the best lexical hit, then both ends of the most
    // recent matching episode. Order before LIMIT so pages never duplicate.
    const bookends: number[] = [];
    if (
      o.historical &&
      proximity &&
      !o.ids &&
      !o.afterEntryId &&
      !this.one("SELECT 1 FROM origins LIMIT 1")
    ) {
      const both = this.one(
        `WITH hits AS MATERIALIZED (
        SELECT n FROM raw JOIN live ON live.pid=raw.rowid WHERE raw MATCH ? ${o.omitId ? "AND live.id<>?" : ""}
      ), boundary AS (
        SELECT coalesce(max(pos),0)*1000000 n FROM path JOIN source USING(id)
        WHERE role='compaction' AND pos*1000000<(SELECT max(n) FROM hits)
      ) SELECT min(n) first,max(n) last FROM hits WHERE n>(SELECT n FROM boundary)`,
        q.replaceAll(" OR ", " AND "),
        ...(o.omitId ? [o.omitId] : []),
      );
      if (both.last != null) {
        const best = this.search({ query: o.query, limit: 1, omitId: o.omitId })[0];
        if (best) bookends.push(best.pos, both.last, both.first);
      }
    }
    const priority = bookends.length ? "CASE l.n WHEN ? THEN 0 WHEN ? THEN 1 WHEN ? THEN 2 ELSE 3 END," : "";
    const order = !q ? "p.id,p.part" : o.phrase ? "raw.rowid" : `${priority}${proximity}raw.rank,l.n DESC`;
    const rows = this.all(
      `SELECT ${cols}${q && !o.phrase ? ",raw.rank rank" : ""} FROM ${q ? "raw JOIN piece p ON p.pid=raw.rowid" : "piece p"} JOIN live l ON p.pid=l.pid WHERE ${q ? "raw MATCH ?" : "1"} ${o.ids ? "AND p.id IN (SELECT value FROM json_each(?))" : ""} ${o.omitId ? "AND p.id<>?" : ""} ${o.omitFirst ? "AND NOT (p.id=? AND p.part=0)" : ""} ${o.afterEntryId ? "AND l.n>=(SELECT (pos+1)*1000000 FROM path WHERE id=?)" : ""} ORDER BY ${order} LIMIT ? OFFSET ?`,
      ...(q ? [q] : []),
      ...(o.ids ? [JSON.stringify(o.ids)] : []),
      ...(o.omitId ? [o.omitId] : []),
      ...(o.omitFirst ? [o.omitFirst] : []),
      ...(o.afterEntryId ? [o.afterEntryId] : []),
      ...bookends,
      ...(proximity ? words : []),
      bound(o.limit),
      o.offset ?? 0,
    );
    return rows.map((p) => {
      if (hash(p.text) !== p.digest) throw Error("evidence corrupt");
      return p;
    });
  }
  records(o: Search) {
    const q = match(o.query ?? "");
    const filters = [o.historical ? "1" : valid];
    const args: SQLInputValue[] = [];
    if (q) {
      filters.push("facts MATCH ?");
      args.push(q);
    }
    if (o.ids) {
      filters.push("h.r IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(o.ids));
    }
    if (o.topic) {
      filters.push("v.v IN (SELECT v FROM topic WHERE t=?)");
      args.push(o.topic);
    }
    if (o.frontier) filters.push("h.open=1");
    if (o.pins)
      filters.push("h.r IN (SELECT r FROM pin JOIN path USING(id) GROUP BY r HAVING enabled=1 AND max(pos))");
    if (q && o.historical && !o.ids && !o.frontier && !o.topic && !o.pins) {
      return this.all(
        `SELECT ${data},h.v<>v.v retired FROM facts JOIN version v ON facts.rowid=v.v JOIN applied a USING(k) JOIN head h ON h.r=v.r WHERE facts MATCH ? ORDER BY facts.rank,a.n DESC,v.v DESC LIMIT ? OFFSET ?`,
        q,
        bound(o.limit),
        o.offset ?? 0,
      ).map((x) => (x.retired ? { ...read(x), status: "superseded" as const } : read(x)));
    }
    return this.all(
      `SELECT ${data} FROM ${q ? "facts JOIN version v ON facts.rowid=v.v JOIN head h ON h.v=v.v" : "head h JOIN version v USING(v)"} WHERE ${filters.join(" AND ")} ORDER BY ${q ? "facts.rank," : ""}h.v DESC LIMIT ? OFFSET ?`,
      ...args,
      bound(o.limit),
      o.offset ?? 0,
    ).map(read);
  }
  history(id: string, offset = 0) {
    return this.all(
      `SELECT ${data} FROM version v JOIN applied a USING(k) WHERE r=? ORDER BY a.n DESC LIMIT 32 OFFSET ?`,
      id,
      offset,
    ).map(read);
  }
  dependencies(id: string, limit: number) {
    return this.all(
      `SELECT ${data} FROM head h JOIN version v USING(v) WHERE ${valid} AND h.r IN (SELECT e.r FROM edge e JOIN head x ON x.v=e.v WHERE x.r=? UNION SELECT x.r FROM edge e JOIN head x ON x.v=e.v WHERE e.r=? LIMIT ?) ORDER BY h.r`,
      id,
      id,
      bound(limit),
    ).map(read);
  }
  topics(limit: number, offset = 0) {
    return this.all(
      "SELECT DISTINCT t FROM topic JOIN head USING(v) ORDER BY t LIMIT ? OFFSET ?",
      bound(limit),
      offset,
    ).map((x) => String(x.t));
  }
  pinned(id: string) {
    return !!this.one("SELECT enabled FROM pin JOIN path USING(id) WHERE r=? ORDER BY pos DESC LIMIT 1", id)
      ?.enabled;
  }
  pin(id: string, on: boolean) {
    this.policy++;
    this.batch(() => {
      if (!this.one("SELECT 1 FROM head WHERE r=?", id)) throw Error("not a semantic record");
      this.run("INSERT OR REPLACE INTO pin VALUES(?,?,?)", this.leaf, id, +on);
    });
  }
  begin(parts: Piece[], model: string): Job {
    return this.batch(() => {
      const prev = this.cursor.k,
        epoch = this.epoch,
        start = parts[0].pos,
        end = parts.at(-1)!.pos,
        cutoff = parts.at(-1)!.id,
        key = hash(JSON.stringify([this.session, epoch, prev, start, end, cutoff, model]));
      const j = this.one(
        `INSERT INTO job VALUES(?,?,?,?,?,?,?,1,'running',?,NULL) ON CONFLICT(k) DO UPDATE SET attempt=CASE WHEN attempt>=3 THEN 1 ELSE attempt+1 END,created=excluded.created,status='running' WHERE status IN ('failed','retry') AND (attempt<3 OR excluded.created-created>=900000) RETURNING attempt`,
        key,
        prev,
        epoch,
        start,
        end,
        cutoff,
        model,
        Date.now(),
      );
      if (!j) throw Error("job unavailable or retry limit");
      return { key, generation: this.generation, prev, start, end, cutoff, epoch, attempt: j.attempt, model };
    });
  }
  fail(job: Job, code: FailureCode) {
    this.batch(() => {
      // Failed jobs have no coverage receipt. Keep only a diagnostic code;
      // a later successful apply replaces it with the verified piece list.
      if (job.generation === this.generation)
        this.run(
          "UPDATE job SET status='failed',receipt=? WHERE k=? AND attempt=? AND status='running'",
          JSON.stringify({ failure: code }),
          job.key,
          job.attempt,
        );
    });
  }
  apply(j: Job, parts: Piece[], changes: RecordVersion[]) {
    this.batch(() => {
      const active = this.one(
        `SELECT 1 FROM job WHERE k=? AND status='running' AND start=? AND end=? AND prev=? AND cutoff=? AND epoch=? AND attempt=?`,
        j.key,
        j.start,
        j.end,
        j.prev,
        j.cutoff,
        j.epoch,
        j.attempt,
      );
      if (!active || this.generation !== j.generation || this.epoch !== j.epoch || this.cursor.k !== j.prev)
        throw Error("stale job");
      const expected = this.pending(parts.length);
      if (
        !parts.length ||
        expected.length !== parts.length ||
        expected[0].pos !== j.start ||
        expected.at(-1)!.pos !== j.end ||
        expected.at(-1)!.id !== j.cutoff ||
        expected.some(
          (p, i) =>
            p.id !== parts[i].id ||
            p.pos !== parts[i].pos ||
            p.part !== parts[i].part ||
            p.digest !== parts[i].digest ||
            p.digest !== hash(parts[i].text),
        )
      )
        throw Error("noncontiguous coverage");
      const seen = new Set<string>();
      for (const r of changes) {
        if (
          seen.has(r.id) ||
          r.job !== j.key ||
          r.authority !== "inferred" ||
          !["proposed", "supported", "contradicted", "superseded", "resolved", "stale"].includes(r.status) ||
          !["task", "hypothesis", "obligation", "belief", "decision", "result", "lesson", "entity"].includes(
            r.kind,
          ) ||
          !r.evidence.length ||
          this.pinned(r.id) ||
          this.history(r.id)[0]?.rev !== r.prior
        )
          throw Error("revision conflict");
        seen.add(r.id);
        for (const ref of r.evidence) {
          const p = this.evidence(ref.id, ref.part, ref.digest);
          if (!p || p.pos > j.end) throw Error("unavailable evidence");
        }
        if (!r.evidence.some((ref) => parts.some((p) => p.id === ref.id && p.part === ref.part)))
          throw Error("no fresh receipt");
        const body = [r.statement, r.implication, r.conditions, r.reopenWhen, ...r.topics].join(" ");
        const v = this.run(
          "INSERT INTO version(r,rev,k,data,body,open,status) VALUES(?,?,?,?,?,?,?)",
          r.id,
          r.rev,
          j.key,
          JSON.stringify(r),
          body,
          +["task", "hypothesis", "obligation"].includes(r.kind),
          r.status,
        ).lastInsertRowid;
        this.run("INSERT INTO facts(rowid,body) VALUES(?,?)", v, body);
        for (const ref of r.evidence)
          this.run(
            "INSERT OR IGNORE INTO citation SELECT ?,pid FROM piece WHERE id=? AND part=?",
            v,
            ref.id,
            ref.part,
          );
        for (const t of r.topics) this.run("INSERT INTO topic VALUES(?,?)", v, t);
        for (const dep of r.deps) {
          if (!this.one("SELECT 1 FROM head WHERE r=?", dep)) throw Error("unknown dependency");
          this.run("INSERT INTO edge VALUES(?,?)", v, dep);
        }
      }
      this.run(
        "UPDATE job SET status='done',receipt=? WHERE k=?",
        JSON.stringify(parts.map((p) => [p.id, p.part, p.digest])),
        j.key,
      );
      this.install(j.end, j.key);
      if (this.delta) {
        this.delta.covered += parts.length;
        for (const p of parts) this.delta.committed += cost(p.text);
      }
      if (changes.length) this.policy++;
      if (changes.some((r) => ["task", "obligation", "hypothesis"].includes(r.kind))) this.frontierRevision++;
    });
  }
  saveCheckpoint(c: Checkpoint) {
    this.batch(() => {
      if (
        this.pending(1).length ||
        this.leaf !== c.leaf ||
        !this.one("SELECT 1 FROM path WHERE id=?", c.kept)
      )
        throw Error("coverage incomplete");
      this.run("INSERT OR IGNORE INTO checkpoint VALUES(?,?,?,?,NULL)", c.key, c.leaf, c.kept, c.summary);
    });
  }
  checkpoint(): Checkpoint | undefined {
    return this.one(
      "SELECT k key,leaf,kept,summary,confirmed FROM checkpoint JOIN path ON id=confirmed ORDER BY pos DESC LIMIT 1",
    );
  }
  cancel(key: string) {
    this.batch(() => this.run("DELETE FROM checkpoint WHERE k=? AND confirmed IS NULL", key));
  }
  stats() {
    const { n, k } = this.cursor;
    return {
      ...this.one(
        `SELECT (SELECT count(*) FROM path) entries,(SELECT count(*) FROM piece) pieces,
          (SELECT count(*) FROM head) records,coalesce(?,(SELECT count(*) FROM live WHERE n>?)) lag,
          coalesce(?,(SELECT count(*) FROM live WHERE n<=?)) coverage,(SELECT count(*) FROM applied) jobs,
          (SELECT count(*) FROM job j JOIN live l ON l.n=j.end AND l.id=j.cutoff
            WHERE status='failed' AND j.prev=? AND j.epoch=?) failures`,
        this.queue?.lag ?? null,
        n,
        this.queue?.coverage ?? null,
        n,
        k,
        this.epoch,
      ),
      leaf: this.leaf,
      generation: this.generation,
      cutoff: this.one("SELECT cutoff FROM job WHERE k=?", k)?.cutoff ?? null,
      topics: this.one("SELECT count(DISTINCT t) n FROM topic JOIN head USING(v)").n,
    };
  }
}
