// Run unchanged in both builds with the repository's real Pi SDK, fake
// provider and disposable homes. Supply a native checkpoint (not a PMK
// one), then reopen so all arms see the same history and retained suffix.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import pmk from "../src/index.js";
import { fixture, readBatch } from "../tests/pi-helpers.js";

for (const arm of ["native", "extension"]) {
  for (const family of ["read", "split", "continuation"]) {
    for (const retain of [false, true]) {
      test(`${arm} ${family} summary=${retain}`, async (t) => {
        let jobs = 0;
        const { runtime, prompt, cwd, requests, bind } = await fixture(t, arm === "native" ? [] : [pmk], {
          beforeExtraction: async () => {
            jobs++;
          },
        });
        const reason = "latch slipped";
        const condition = "dry hinges";
        const topic = "Saffron cabinet";
        const path = "inventory.md";
        const body =
          family === "read"
            ? reason
            : family === "split"
              ? `${topic} ${reason}.`.padEnd(1536)
              : `${topic} ${reason}.`;
        const source = `${body} Retry only with ${condition}.`;
        writeFileSync(join(cwd, path), source);
        await prompt("Catalog prior observations", readBatch(path), "Archived");
        await prompt("Start another batch", "Prepared");
        const sm = runtime.session.sessionManager;
        const kept = sm.getBranch().findLast((e) => e.type === "message" && e.message.role === "user")!;
        sm.appendCompaction(retain ? source : "Earlier catalog complete.", kept.id, 2048);
        const file = runtime.session.sessionFile!;
        await runtime.newSession();
        await bind();
        await runtime.switchSession(file);
        await bind();
        if (family === "continuation") {
          await prompt(topic, "Prepared");
          for (let i = 0; i < 5; i++) await prompt("c", "Proceeding");
        }
        const before = requests.length;
        await prompt(family === "continuation" ? "c" : family === "read" ? path : topic, "Done");
        assert.equal(requests.length, before + 1);
        const messages = requests.at(-1)!.messages;
        const text = JSON.stringify(messages);
        assert(text.includes("Start another batch"));
        assert(text.includes(retain ? reason : "Earlier catalog complete."));
        const complete = text.includes(reason) && text.includes(condition);
        const copies = text.split(reason).length - 1;
        if (arm === "native") assert.equal(complete, retain);
        console.log(
          JSON.stringify({
            arm,
            family,
            retain,
            complete,
            copies,
            jobs,
            requests: requests.length,
            bytes: Buffer.byteLength(text),
          }),
        );
      });
    }
  }
}
