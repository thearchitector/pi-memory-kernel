import { parseArgs } from "node:util";
import { hash } from "../src/source.js";
import { requireValid } from "../src/transcript.js";
import { instruction } from "../src/worker.js";
import { corpus, run } from "./evaluate.js";
import { MeteredWorker, provider } from "./replay.js";

// Deliberately no file or session argument. Only the fixed synthetic stream
// passes through the same extraction/validation path as the offline rubric.
export async function live(args: string[]) {
  const { values: o } = parseArgs({
    args,
    options: {
      domain: { type: "string" },
      variant: { type: "string" },
      model: { type: "string" },
      state: { type: "string" },
      "max-usd": { type: "string" },
      "allow-upload": { type: "boolean" },
    },
  });
  const key = process.env.OPENAI_API_KEY;
  requireValid(
    (o.domain === "research" || o.domain === "coding") && (o.variant === "D" || o.variant === "E"),
  );
  requireValid(o.model === provider && o["allow-upload"] && o.state && o["max-usd"] && key);
  const worker = new MeteredWorker(o.state, o["max-usd"], key);
  const start = performance.now();
  try {
    const result = await run(o.domain, o.variant, worker);
    const { domain, variant, points, total, exact, recovered, anchors, invalidated, max, rows } = result;
    return {
      domain,
      variant,
      model: provider,
      corpusHash: hash(JSON.stringify(corpus)),
      promptHash: hash(instruction),
      points,
      total,
      exact,
      recovered,
      anchors,
      invalidated,
      max,
      checks: rows.map((r) => r.checks),
      elapsedMs: performance.now() - start,
      usage: worker.usage,
      reservedMicros: worker.reserved,
    };
  } catch (error) {
    console.error(JSON.stringify({ usage: worker.usage, reservedMicros: worker.reserved }));
    throw error;
  } finally {
    worker.close();
  }
}
if (import.meta.main)
  live(process.argv.slice(2))
    .then((report) => console.log(JSON.stringify(report)))
    .catch(() => {
      console.error(
        "Live synthetic evaluation not completed. Check consent, model, credentials and spend cap (docs/development.md).",
      );
      process.exitCode = 1;
    });
