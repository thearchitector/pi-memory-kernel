// Cost and consistency of an explicit census, not a recommended polling loop.
import assert from "node:assert/strict";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { cost } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";
import { fake } from "./fake.js";

const db = new SqliteStore(":memory:", "inventory");
const k = new Kernel(db, config(), fake);
const request = { query: "@open", limit: 20 };
let n = 0;
for (const size of [0, 20, 463, 10000]) {
  while (n < size) {
    for (let i = 0; i < 16 && n < size; i++, n++)
      db.append({
        id: `i${n}`,
        parentId: db.leaf,
        text: `task: compare observation ${n}`,
        role: "assistant",
      });
    await k.drain();
  }
  let pages = 0,
    bytes = 0;
  const start = performance.now();
  const first = k.inspect(request);
  let page = first;
  const truth = db.records.bind(db);
  const ids: string[] = [];
  for (;;) {
    pages++;
    bytes += cost(JSON.stringify(page));
    ids.push(...page.items.map((i) => i.id));
    if (!page.cursor) break;
    page = k.inspect({ ...request, ...(first.view ? { view: first.view } : {}), cursor: page.cursor });
  }
  const ms = performance.now() - start;
  assert.equal(new Set(ids).size, size);
  const expected = [];
  for (let offset = 0; offset < size; offset += 200)
    expected.push(...truth({ limit: 200, offset, frontier: true }).map((r) => r.id));
  assert.deepEqual(ids, expected);
  let reads = 0;
  db.records = (o) => {
    reads++;
    return truth(o);
  };
  const t = performance.now();
  const check = k.inspect(first.view ? { ...request, view: first.view } : request);
  const checkMs = performance.now() - t;
  db.records = truth;
  console.log({
    size,
    pages,
    bytes,
    ms,
    firstBytes: cost(JSON.stringify(first)),
    checkBytes: cost(JSON.stringify(check)),
    reads,
    checkMs,
  });
  if (first.view) {
    assert.equal(check.state, "unchanged");
    assert.equal(reads, 0);
  }
}
db.close();
