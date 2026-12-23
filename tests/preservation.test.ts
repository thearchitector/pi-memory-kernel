import assert from "node:assert/strict";
import { test } from "node:test";
import { fake } from "../bench/fake.js";
import { prepareLinks } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { Kernel } from "../src/kernel.js";
import { freshText, NestedResults } from "../src/nested.js";
import { clean, hash, toSource } from "../src/source.js";
import { SqliteStore } from "../src/sqlite.js";

const c = config({ exclude: ["omit me"] });
const block = (text: string) => ({ type: "text", text });
const result = (content: unknown, details = {}) =>
  toSource(
    {
      id: "a",
      parentId: null,
      type: "message",
      message: { role: "toolResult", toolName: "wrapper", content, details },
    },
    c,
  );

test("only explicit exclusions suppress visible evidence, not credential-shaped text", async (t) => {
  const db = new SqliteStore(":memory:", "local");
  t.after(() => db.close());
  const planted = "Hush12345678";
  const sensitive = [
    `xsk-${planted}`,
    `界SK-${planted}`,
    `?access_token=${planted}`,
    `?Api_Key=${planted}`,
    `?token=${planted}`,
    `Bearer ${planted}`,
    `token='prefix ${planted}'`,
    `password="x ${planted}"`,
    `secret=“prefix ${planted}”`,
    JSON.stringify(`password="prefix ${planted}"`),
    `ghp_${planted}`,
    `AKIA${planted}`,
  ];
  db.append({ id: "first", parentId: null, text: "ordinary", role: "assistant" });
  for (const description of sensitive) {
    const [link] = prepareLinks(db, c, {
      artifact: "note",
      description,
      relation: "supports",
      evidenceIds: ["first"],
    });
    assert.equal(link.description, description);
    assert.equal(clean(description, c), description);
  }
  assert.equal(result([block("sk-"), block(planted)]).text, `sk-\n${planted}`);
  const body = `result: mercury ${sensitive.join("; ")}`;
  const s = result([block(body)]);
  assert.equal(s.text, body);
  db.append({ ...s, parentId: "first" });
  const prompts: string[] = [];
  const k = new Kernel(db, c, {
    ...fake,
    async complete(...args) {
      prompts.push(args[0]);
      return fake.complete(...args);
    },
  });
  await k.drain();
  assert(prompts.some((p) => p.includes(planted)));
  assert.equal(k.inspect({ query: "@recent" }).items[0].text, body);
  assert(!JSON.stringify(k.metrics).includes(planted));
  assert.equal(result([block("omit me")]).text, "[excluded]");
  assert.equal(result([block("omit "), block("me")]).text, "[excluded]");
  assert.equal(clean("a task-list; dusk-fog; flask-cap", c), "a task-list; dusk-fog; flask-cap");
});

function mixed(fresh: string[], parent: string, memory = "stored answer", isError = false) {
  const n = new NestedResults();
  for (const [i, value] of [memory, ...fresh].entries()) {
    const child: any = {
      toolCallId: `a/${i}`,
      parentToolCallId: "a",
      toolName: i ? "measure" : "pmk_recall",
    };
    n.begin(child);
    n.end({ ...child, result: { content: [block(value)] } }, c);
  }
  const content = [block(parent)];
  const { details } = n.finish({ toolCallId: "a", isError, content } as any)!;
  return result(content, details).text;
}
test("only unique nonoverlapping complete child observations, including intact JSON strings", () => {
  const fresh = 'first line\nreading "4.72"';
  assert.equal(mixed([fresh], JSON.stringify(["stored answer", fresh])), fresh);
  assert.equal(
    mixed(["new measurement", "fresh signal"], "stored answer\nnew measurement\nfresh signal"),
    "new measurement\nfresh signal",
  );
  assert.equal(mixed(["answer"], "stored answer"), "");
  assert.equal(mixed(["sample"], "sample\nsample"), "");
  assert.equal(mixed(["sample", "sample"], "sample"), "");
  assert.equal(mixed(["sample", "sample data"], "sample data"), "");
  assert.equal(mixed(["sample"], "samples"), "");
  assert.equal(mixed(["full sample"], "full sam"), "");
  assert.equal(mixed(["sample"], "sample", "refused", true), "");
  assert.equal(mixed(["sample"], "sample", "sample"), "");
  assert.equal(mixed(["omit me"], "omit me"), "[excluded]");
  assert.equal(mixed(["sk-", "Hush12345678"], "sk-\nHush12345678"), "sk-\nHush12345678");
  assert(!mixed(["omit ", "me"], "omit \nme").includes("omit"));
  assert.equal(mixed(["sample"], "Warning: truncated output\nsample"), "");
  assert.equal(mixed(["sample"], "sample", "x".repeat(65537)), "");
  const span = { block: 0, offset: 0, length: 2, digest: hash("ab") };
  assert.equal(
    result([block("ab")], { truncation: { truncated: true }, pmkNested: { fresh: [span] } }).text,
    "",
  );
  assert.deepEqual(freshText([block("abc")], [span, { ...span, offset: 1, digest: hash("bc") }]), []);
  assert.deepEqual(freshText([block("abc")], [span, span]), []);
  assert.deepEqual(freshText([block("abc")], [{ ...span, digest: hash("ac") }]), []);
});

test("mixed child order and quota respect explicit exclusions", () => {
  // Concurrent children can complete in the opposite order to the final display.
  assert.equal(mixed(["Hush12345678", "sk-"], "sk-\nHush12345678"), "sk-\nHush12345678");
  assert(!mixed(["me", "omit "], "omit \nme").includes("omit"));
  assert.equal(
    mixed(["second observed", "first observed"], "first observed\nsecond observed"),
    "first observed\nsecond observed",
  );
  // No prefix, suffix or arbitrary subset when the span budget runs out.
  const head = `sk-${"x".repeat(16384)}`;
  assert.equal(mixed([head, "Hush12345678"], `${head}\nHush12345678`), "");
  const exact = "é".repeat(8192);
  assert.equal(mixed([exact], exact), exact);
  assert.equal(mixed([`${exact}x`], `${exact}x`), "");
  assert.equal(mixed(["new fact"], "new fact", "x".repeat(65536)), "new fact");
  assert.equal(mixed(["new fact"], "new fact", "x".repeat(65537)), "");
  const many = Array.from({ length: 17 }, (_, i) => `reading ${String(i).padStart(2, "0")}`);
  assert.equal(mixed(many.slice(0, 16), many.slice(0, 16).join("\n")), many.slice(0, 16).join("\n"));
  // A skipped seventeenth child could have emitted the same value.
  assert.equal(mixed([...many.slice(0, 16), many[0]], many[0]), "");
  assert.equal(mixed(many, many.join("\n")), "");
  assert.equal(mixed(["Hush12345678"], "sk-\nHush12345678"), "Hush12345678");
  assert.equal(mixed(["me"], "omit \nme"), "[excluded]");
  assert.equal(mixed(["same"], "same\nsame"), "");
});

test("protected omission provenance survives splitting, tight budgets, edits and literal collisions", async (t) => {
  const db = new SqliteStore(":memory:", "protected");
  t.after(() => db.close());
  const prompts: string[] = [];
  const k = new Kernel(db, c, {
    ...fake,
    async complete(...args) {
      prompts.push(args[0]);
      return fake.complete(...args);
    },
  });
  const add = (id: string, content: unknown) => {
    const source = toSource(
      { id, parentId: db.leaf, type: "message", message: { role: "user", content } },
      c,
    );
    db.append(source);
    return source;
  };
  const literal = add("literal", "[excluded]");
  const masked = add("masked", "omit me: Hush12345678");
  assert.equal(literal.text, masked.text);
  assert(!literal.omission);
  assert.equal(masked.omission, "excluded");
  assert.throws(() => db.append({ ...masked, omission: undefined }), /immutable source conflict/);
  add("again", "omit me: AnotherValue");
  assert.equal(db.anchorRuns(10).length, 3);
  add("split", [block("sk-"), block("SyntheticValue")]);
  add("excluded", [block("omit "), block("me")]);
  add("attachment", [block("review the diagram"), { type: "image", data: "private pixels" }]);
  add("long", [block(`${"a".repeat(1550)} token=SyntheticValue keep the cap`), { type: "image" }]);
  const inspect = () => k.inspect({ query: "@anchors", limit: 20 }).items;
  assert.deepEqual(
    inspect().map((i) => i.omission),
    ["image", "image", "excluded", undefined, "excluded", "excluded", undefined],
  );
  const tail = k.inspect({ evidenceIds: ["long#1"] }).items[0];
  assert.equal(tail.omission, "image");
  assert.match(tail.text, /keep the cap/);
  const link = (id: string) =>
    prepareLinks(db, c, { artifact: "note", relation: "describes", evidenceIds: [id] });
  assert.throws(() => link("long#0"), /unavailable/);
  assert.throws(() => link("masked#0"), /unavailable/);
  db.append({ id: "link", parentId: db.leaf, role: "meta", text: "", links: link("literal#0") });
  assert.equal(k.inspect({ artifact: "note" }).items[0].id, "literal");
  await k.drain();
  assert(prompts.some((p) => p.includes('"omission":"excluded"')));
  const p = k.project(650, undefined, true, true);
  assert(!p.blocked && p.used <= 650);
  assert.match(p.header, /user long#0 !image \+parts/);
  assert.match(p.header, /user excluded#0 !excluded/);
  assert.match(p.header, /user attachment#0 !image/);
  assert.match(p.header, /unavailable in PMK/);
  assert.doesNotMatch(p.header, /user literal#0 !/);
  assert(k.project(280, undefined, true, true).blocked);
  assert.doesNotMatch(
    JSON.stringify([p, prompts, inspect(), tail]),
    /Hush12345678|AnotherValue|private pixels|omit me/,
  );
  db.select("literal");
  assert.doesNotMatch(k.project().header, /unavailable in PMK/);
  const edit = (id: string, content: string) =>
    db.append(
      toSource(
        { type: "context_edit", id, parentId: db.leaf, targetId: "literal", replacement: { content } },
        c,
      ),
    );
  edit("changed", "omit me: Hush12345678");
  assert.match(k.project().header, /user changed#0 !excluded/);
  assert.equal(inspect()[0].omission, "excluded");
  edit("clarified", "preserve the scheduling cap");
  assert.match(k.project().header, /user clarified#0 "preserve the scheduling cap"/);
  assert.doesNotMatch(k.project().header, /!excluded|unavailable in PMK/);
});

test("a different normalization cannot rewrite an existing immutable source", (t) => {
  const db = new SqliteStore(":memory:", "session");
  t.after(() => db.close());
  const s = result([block('password="prefix Hush12345678"')]);
  db.append({ ...s, text: '[redacted] Hush12345678"' });
  assert.throws(() => db.append(s), /immutable source conflict/);
  assert.equal(db.evidence("a")?.text, '[redacted] Hush12345678"');
});
