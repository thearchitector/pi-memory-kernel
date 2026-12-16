import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fixture, readBatch } from "./pi-helpers.js";

test("clean offline production tarball installs without host dependencies and loads via Pi package discovery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pmk-installed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tgz = join(dir, "pmk.tgz");
  execFileSync("pnpm", ["pack", "--out", tgz]);
  const contents = execFileSync("tar", ["tzf", tgz], { encoding: "utf8" });
  assert.doesNotMatch(
    contents,
    /coding\.js|jsonl|fixtures|node_modules|tests|implementation-plan|\.sqlite|\.db/,
  );
  assert.match(contents, /package\/dist\/index.js/);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ private: true, dependencies: { "pi-memory-kernel": "file:pmk.tgz" } }),
  );
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "autoInstallPeers: false\n");
  const store = existsSync("node_modules/.pnpm-store")
    ? ["--store-dir", resolve("node_modules/.pnpm-store")]
    : [];
  execFileSync("pnpm", ["--dir", dir, ...store, "install", "--prod", "--offline", "--ignore-scripts"]);
  const extensionPath = join(dir, "node_modules", "pi-memory-kernel");
  assert.ok(existsSync(join(extensionPath, "dist", "index.js")));
  assert.ok(!existsSync(join(dir, "node_modules/@earendil-works/pi-coding-agent")));
  const fx = await fixture(t, [], { extensionPath, authorize: true });
  await fx.prompt("keep seed 179", readBatch("alpha", "beta"), "done");
  await fx.runtime.session.compact();
  const cp = fx.runtime.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!;
  assert.ok(cp?.fromHook);
  assert.match(cp.summary, /seed 179/);
  const entry = fx.runtime.session.sessionManager
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "user")!;
  const link = {
    artifact: "urn:trial:179",
    relation: "motivates",
    evidenceIds: [entry.id],
    locator: "packed-receipt",
  };
  await fx.prompt(
    "attach receipt",
    fauxAssistantMessage([fauxToolCall("pmk_link", link)], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("pmk_recall", { artifact: link.artifact })], {
      stopReason: "toolUse",
    }),
    "ok",
  );
  assert.match(
    JSON.stringify(fx.requests.at(-1)?.messages.findLast((m) => m.role === "toolResult")),
    /packed-receipt/,
  );
});
