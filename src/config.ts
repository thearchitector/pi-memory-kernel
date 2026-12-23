import { z } from "zod";

const int = (d: number, max = 1000000, min = 1) => z.int().min(min).max(max).default(d);
// Only this schema is read from pmk.json. Engineering controls stay internal.
export const preferences = z.strictObject({
  worker: z
    .strictObject({
      model: z
        .string()
        .max(256)
        .regex(/^[\w.-]+\/[^\s/][^\s]*$/)
        .optional(),
      reasoning: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).default("off"),
    })
    .prefault({}),
  exclude: z.array(z.string().min(1).max(128)).max(64).default([]),
});
const settings = z
  .strictObject({
    ...preferences.shape,
    managedMaxTokens: int(20000, 128000),
    anchorsMaxTokens: int(2000),
    residentMaxTokens: int(6000),
    frontierMaxTokens: int(4000),
    recallMaxTokens: int(8000, 128000, 0),
    observeAfterTokens: int(8000),
    workerInputMaxTokens: int(16000, 128000, 4096),
    // Live sessions only. Imports and standalone extraction use the base budget.
    workerBurstMaxBytes: int(32000, 32000, 4096),
    workerOutputMaxTokens: int(4000, 32000, 256),
    workerConcurrency: z.literal(1).default(1),
    workerTimeoutMs: int(60000, 180000),
    compactionCatchUpMaxChunks: int(2, 8, 0),
    compactionCatchUpTimeoutMs: int(15000, 30000),
    recallLeaseTurns: int(5, 50),
    candidateLimit: int(50, 100),
    outputReserveTokens: int(16000),
    tokenSafetyMarginRatio: z.number().min(0.05).max(0.5).default(0.1),
    cacheMaxBytes: int(131072, 1048576, 1024),
  })
  .superRefine((c, ctx) => {
    if (
      c.anchorsMaxTokens + c.residentMaxTokens + c.frontierMaxTokens + c.recallMaxTokens >
      c.managedMaxTokens
    )
      ctx.addIssue({ code: "custom", message: "Layer caps exceed managedMaxTokens" });
    if (c.compactionCatchUpTimeoutMs > c.workerTimeoutMs)
      ctx.addIssue({ code: "custom", message: "Catch-up timeout exceeds worker timeout" });
  });
export type Config = z.infer<typeof settings>;
export const config = (value: unknown = {}) => settings.parse(value);
