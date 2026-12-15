import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Checkpoint, Job, MemoryStore, Piece, RecordVersion, Search } from "./contract.js";
import { hash, type Source, split } from "./source.js";

const schema = `
CREATE TABLE state(session TEXT PRIMARY KEY,generation INTEGER NOT NULL);
CREATE TABLE source(id TEXT PRIMARY KEY,parent TEXT REFERENCES source,role TEXT,digest TEXT,target TEXT REFERENCES source,time TEXT,cp TEXT);
CREATE TABLE piece(pid INTEGER PRIMARY KEY,id TEXT REFERENCES source,part INTEGER,body TEXT,digest TEXT, UNIQUE(id,part));
CREATE VIRTUAL TABLE raw USING fts5(body,content=piece,content_rowid=pid);
CREATE TABLE edits(pos INTEGER PRIMARY KEY,id TEXT UNIQUE REFERENCES source,target TEXT REFERENCES source);
CREATE TABLE path(pos INTEGER PRIMARY KEY,id TEXT UNIQUE REFERENCES source);
CREATE TABLE live(n INTEGER PRIMARY KEY,pid INTEGER UNIQUE REFERENCES piece,id TEXT REFERENCES source,role TEXT);
CREATE INDEX roles ON live(role,n); CREATE INDEX live_id ON live(id);
CREATE TABLE job(k TEXT PRIMARY KEY,prev TEXT,epoch TEXT,start INTEGER,end INTEGER,cutoff TEXT REFERENCES source,model TEXT,attempt INTEGER,status TEXT,created INTEGER,receipt TEXT);
CREATE INDEX chain ON job(epoch,prev,status);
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
PRAGMA user_version=1;`;
const cols = "l.n pos,p.id,p.part,p.body text,p.digest,l.role";
const valid = "v.status NOT IN ('superseded','contradicted','stale','resolved')";
const read = (r: Record<string, unknown>): RecordVersion => JSON.parse(String(r.data));
const data = "v.data";
const checked = (piece: Piece) => {
  if (hash(piece.text) !== piece.digest) throw Error("corrupt evidence");
  return piece;
};
const bound = (n: number) => Math.min(256, Math.max(1, Math.floor(n)));
function match(q: string) {
  return [...new Set(q.match(/[\p{L}\p{N}]+/gu))]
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
  policy = 0;
  generation = 0;
  constructor(
    file: string,
    readonly session: string,
    reader?: Reader,
  ) {
    this.db = new DatabaseSync(file, { allowExtension: false, readOnly: !!reader });
    try {
      this.db.exec("PRAGMA temp_store=MEMORY");
      if (reader) {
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
        "PRAGMA foreign_keys=ON;PRAGMA busy_timeout=500;PRAGMA locking_mode=EXCLUSIVE;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA cache_size=-8192;",
      );
      this.db.exec("BEGIN IMMEDIATE");
      const version = this.one("PRAGMA user_version").user_version;
      if (!version) {
        this.db.exec(schema);
        this.run("INSERT INTO state VALUES(?,0)", session);
      }
      if (version > 4) throw Error("unsupported database version");
      if (version < 2)
        this.db.exec("CREATE INDEX IF NOT EXISTS confirmed ON checkpoint(confirmed);PRAGMA user_version=2;");
      if (version < 3)
        this.db.exec(`CREATE TABLE IF NOT EXISTS origins(id TEXT PRIMARY KEY REFERENCES source,session TEXT,entry TEXT,family TEXT,fileHash TEXT,rootEvent TEXT,data TEXT);
      CREATE INDEX IF NOT EXISTS families ON origins(family);PRAGMA user_version=3;`);
      if (version < 4) this.db.exec("PRAGMA user_version=4;");
      if (this.one("SELECT session FROM state")?.session !== session) throw Error("wrong scope");
      this.bump();
      this.db.exec(
        "UPDATE job SET status='retry' WHERE status='running'; UPDATE job SET attempt=0 WHERE status IN ('failed','retry') AND attempt>=3;COMMIT",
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
    try {
      if (this.one("SELECT generation FROM state").generation !== g) throw Error("writer fenced");
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      this.generation = g;
      throw e;
    } finally {
      this.nested = false;
    }
  }
  origin(id: string): import("./source.js").Origin | undefined {
    const row = this.one("SELECT data FROM origins JOIN path USING(id) WHERE id=?", id);
    return row ? JSON.parse(row.data) : undefined;
  }
  hasSource(id: string) {
    return !!this.one("SELECT 1 FROM source WHERE id=?", id);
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
    for (const row of this.stmt("SELECT digest,body FROM piece").iterate())
      if (hash(String(row.body)) !== row.digest) throw Error("digest mismatch");
    for (const row of this.stmt(
      "SELECT v.data,j.cutoff,j.end FROM version v JOIN job j USING(k)",
    ).iterate()) {
      const r = read(row),
        lane = this.origin(String(row.cutoff))?.session;
      if (
        !lane ||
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
      const digest = hash(JSON.stringify([s.parentId, s.role, s.text, s.target, s.checkpoint, s.origin]));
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
            "INSERT INTO piece(id,part,body,digest) VALUES(?,?,?,?)",
            s.id,
            i++,
            body,
            hash(body),
          ).lastInsertRowid;
          this.run("INSERT INTO raw(rowid,body) VALUES(?,?)", pid, body);
        }
      }
      this.activate(s.id, s.role, s.target);
      if (s.role === "user" || s.target) this.policy++;
      if (s.target) {
        this.bump();
        this.db.exec(
          "UPDATE job SET status='retry' WHERE status='running';DELETE FROM applied;DELETE FROM head",
        );
      }
      if (existing) {
        this.restore();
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
        `SELECT j.end n,j.k FROM job j JOIN live l ON l.n=j.end AND l.id=j.cutoff WHERE epoch=? AND prev=? AND status='done' ORDER BY j.end DESC,j.k LIMIT 1`,
        epoch,
        cur.k,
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
  focus(): Piece[] {
    return this.all(`SELECT ${cols} FROM live l JOIN piece p USING(pid) ORDER BY n DESC LIMIT 5`)
      .concat(
        this.all(
          `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.role='user' ORDER BY n DESC LIMIT 1`,
        ),
      )
      .map(checked);
  }
  anchors(limit: number, offset = 0): Piece[] {
    return this.all(
      `SELECT ${cols} FROM live l JOIN piece p USING(pid) WHERE l.role='user' AND p.part=0 ORDER BY n DESC LIMIT ? OFFSET ?`,
      bound(limit),
      offset,
    ).map(checked);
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
  search(o: Search) {
    const q = match(o.query ?? "");
    if (!q && !o.ids?.length) return [];
    // Prefer complete identifier matches, then break ties by local proximity and BM25.
    const words = Array.from(new Set((o.query ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu))).slice(0, 6);
    const positions = words.map(() => "NULLIF(instr(lower(p.body),?),0)").join(",");
    const proximity = words.length > 1 ? `coalesce(max(${positions}),2147483647),` : "";
    const rows = this.all(
      `SELECT ${cols}${q ? ",raw.rank rank" : ""} FROM ${q ? "raw JOIN piece p ON p.pid=raw.rowid" : "piece p"} JOIN live l ON p.pid=l.pid WHERE ${q ? "raw MATCH ?" : "1"} ${o.ids ? "AND p.id IN (SELECT value FROM json_each(?))" : ""} ${o.afterEntryId ? "AND l.n>=(SELECT (pos+1)*1000000 FROM path WHERE id=?)" : ""} ORDER BY ${proximity}${q ? "raw.rank,l.n DESC" : "p.id,p.part"} LIMIT ? OFFSET ?`,
      ...(q ? [q] : []),
      ...(o.ids ? [JSON.stringify(o.ids)] : []),
      ...(o.afterEntryId ? [o.afterEntryId] : []),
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
  fail(job: Job) {
    this.batch(() => {
      if (job.generation === this.generation)
        this.run("UPDATE job SET status='failed' WHERE k=? AND status='running'", job.key);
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
      if (changes.length) this.policy++;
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
    return {
      ...this.one(
        `SELECT (SELECT count(*) FROM path) entries,(SELECT count(*) FROM piece) pieces,(SELECT count(*) FROM head) records,(SELECT count(*) FROM live WHERE n>?) lag,(SELECT count(*) FROM applied) jobs,(SELECT count(*) FROM job WHERE status='failed') failures`,
        this.cursor.n,
      ),
      leaf: this.leaf,
      generation: this.generation,
      coverage: this.cursor.n,
      cutoff: this.one("SELECT cutoff FROM job WHERE k=?", this.cursor.k)?.cutoff ?? null,
      topics: this.one("SELECT count(DISTINCT t) n FROM topic JOIN head USING(v)").n,
    };
  }
}
