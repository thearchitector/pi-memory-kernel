import { documentInstruction } from "../src/documents.js";
import { cost, short } from "../src/source.js";
import { instruction, type Worker } from "../src/worker.js";

// Offline surrogate: extract marked visible conclusions, never synthesize proof.
export const fake: Worker = {
  name: "offline/fake-v1",
  price: { input: 0, output: 0 },
  contextWindow: 64000,
  async complete(prompt, max) {
    if (prompt.includes(documentInstruction)) {
      const { documents } = JSON.parse(
        prompt.slice(prompt.indexOf(documentInstruction) + documentInstruction.length),
      ) as { documents: [number, [number, string][]][] };
      return JSON.stringify({
        results: documents.map(([slot, spans]) => [
          slot,
          spans
            .flatMap(([number, text]) => {
              const m =
                /^(task|hypothesis|decision|lesson|result|obligation|belief|entity)\s*(?:\[([\w.-]{1,48})\])?\s*:/im.exec(
                  text,
                );
              return m ? [[number, m[1].toLowerCase()]] : [];
            })
            .slice(0, 32),
        ]),
      });
    }
    const { events } = JSON.parse(prompt.slice(prompt.indexOf(instruction) + instruction.length)) as {
      events: [string, number, string, string][];
    };
    const ops: unknown[] = [];
    for (const [i, [, , role, text]] of events.entries()) {
      if (role === "user" || ops.length >= 16) continue;
      const m =
        /^(task|hypothesis|decision|lesson|result|obligation|belief|entity)\s*(?:\[([\w.-]{1,48})\])?\s*:\s*(.+)/im.exec(
          text,
        );
      if (!m && !/\b(failed|passed|pending|reject(?:ed)?|next step|conclusion)\b/i.test(text)) continue;
      const kind = m?.[1].toLowerCase() ?? (/pending|next step/i.test(text) ? "task" : "result");
      const op = {
        op: ["task", "hypothesis", "obligation"].includes(kind) ? "FRONTIER_UPDATE" : "INSERT",
        kind,
        statement: short(m?.[3] ?? text.trim(), 140),
        cite: [i],
        topics: [m?.[2] ?? text.match(/[\w.-]{4,32}/)?.[0] ?? "general"],
      };
      if (cost(JSON.stringify({ version: 1, ops: [...ops, op] })) > max) break;
      ops.push(op);
    }
    return JSON.stringify({ version: 1, ops: ops.length ? ops : [{ op: "ARCHIVE_ONLY", cite: [0] }] });
  },
};
