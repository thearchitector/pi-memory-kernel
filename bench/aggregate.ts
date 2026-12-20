import { fake } from "./fake.js";
import { analyze, replay } from "./replay.js";

// Local only: omit per-case references from console reports.
const [flag, ...files] = process.argv.slice(2);
if (flag !== "--allow-local" || !files.length) throw Error("Requires --allow-local and explicit input files");
const intervals = new Map<string, boolean>();
const ids = new Map<string, number>();
for (const file of files) {
  try {
    let inputBytes = 0,
      outputBytes = 0;
    const {
      annotations,
      settings: _,
      ...stats
    } = await replay(
      file,
      await analyze(file),
      {},
      {
        ...fake,
        async complete(...args) {
          inputBytes += Buffer.byteLength(args[0]);
          const result = await fake.complete(...args);
          outputBytes += Buffer.byteLength(result);
          return result;
        },
      },
    );
    for (const a of annotations) if (!intervals.has(a.reference)) intervals.set(a.reference, a.timeScoped);
    for (const a of annotations)
      if (!ids.has(a.reference)) ids.set(a.reference, a.top5 ? 1 : a.next5 ? 2 : 0);
    console.log(JSON.stringify({ ...stats, inputBytes, outputBytes }));
  } catch {
    console.error("Local replay failed");
    process.exitCode = 1;
    break;
  }
}
const results = Array.from(ids.values());
console.log(
  JSON.stringify({
    unique: ids.size,
    timeScoped: [...intervals.values()].filter(Boolean).length,
    top5: results.filter((x) => x === 1).length,
    follow: results.filter((x) => x === 2).length,
  }),
);
