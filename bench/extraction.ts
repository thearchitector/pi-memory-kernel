// Offline, synthetic, no transcript or provider. Run: tsx --test bench/extraction.ts
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { config } from "../src/config.js";
import { Runtime } from "../src/pi.js";
import { cost, split, toSource } from "../src/source.js";
import { instruction } from "../src/worker.js";

type Settings = {
  ms: number;
  input?: number;
  trigger?: number;
  escaped?: boolean;
  scaled?: boolean;
  fault?: "repair" | "outage";
  ignore?: boolean;
};
const target = "Check jade turnstile";
const receipt = "ticket accepted";
const log = (data: object) => console.log(JSON.stringify(data));
const percentile = (xs: number[]) => xs.slice().sort((a, b) => a - b)[Math.ceil(0.95 * xs.length) - 1];

// Pi lifecycle harness modeled on tests/resilience.test.ts. Node's native
// AbortSignal.timeout does not use the JS timer queue: drive it explicitly.
async function run(
  t: TestContext,
  options: Settings,
  body: (h: ReturnType<typeof harness>) => Promise<void>,
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("deadline", "TimeoutError")), ms);
    return c.signal;
  });
  const h = harness(t, options);
  try {
    await body(h);
  } finally {
    await h.r.close();
    timeout.mock.restore();
    t.mock.timers.reset();
  }
}
function harness(t: TestContext, options: Settings) {
  const c = config({
    workerInputMaxTokens: options.input,
    workerBurstMaxBytes: options.input,
    observeAfterTokens: options.trigger,
  });
  const entries: any[] = [];
  const arrivals: number[] = [],
    bytes = [0];
  const placement: number[] = [];
  const meters = {
    calls: 0,
    promptBytes: 0,
    eventBytes: 0,
    offered: 0,
    settlements: 0,
    maxConcurrency: 0,
    warnings: 0,
  };
  let active = 0;
  const ctx: any = {
    sessionManager: {
      getSessionId: () => "synthetic",
      getSessionFile: () => undefined,
      getBranch: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getEntry: (id: string) => entries[Number(id.slice(1))],
    },
    model: { provider: "mock", id: "test", contextWindow: 128000, maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (
        _: unknown,
        context: { messages: { content: string }[] },
        { signal }: { signal: AbortSignal },
      ) => ({
        result: async () => {
          const prompt = context.messages[0].content;
          assert(prompt.includes(instruction));
          const { events, candidates } = JSON.parse(
            prompt.slice(prompt.indexOf(instruction) + instruction.length),
          ) as {
            events: [string, number, string, string][];
            candidates: { id: string; rev: string; statement: string }[];
          };
          const call = ++meters.calls;
          meters.eventBytes += events.reduce((sum, e) => sum + cost(e[3]), 0);
          meters.promptBytes += cost(prompt);
          meters.maxConcurrency = Math.max(meters.maxConcurrency, ++active);
          const delay = options.scaled
            ? Math.ceil((4000 + (6000 * cost(prompt)) / 16000) / 100) * 100
            : options.ms;
          try {
            await new Promise<void>((ok, no) => {
              const timer = setTimeout(ok, delay);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  no(Error("cancelled"));
                },
                { once: true },
              );
            });
            if (options.fault === "outage" && call === 3) throw Error("synthetic outage");
            const ops: unknown[] = [];
            for (const [i, [, , , value]] of events.entries()) {
              if (value.startsWith("task: "))
                ops.push({
                  op: "INSERT",
                  kind: "task",
                  statement: value.slice(6),
                  topics: ["inventory"],
                  cite: [i],
                });
              if (value.includes(receipt)) {
                meters.settlements++;
                placement.push(i);
                const match = candidates.find((r) => r.statement === target);
                if (match) meters.offered++;
                if (match && !options.ignore)
                  ops.push({ op: "RESOLVE", id: match.id, prior: match.rev, cite: [i] });
              }
            }
            if (!ops.length) ops.push({ op: "ARCHIVE_ONLY", cite: [0] });
            const text =
              options.fault === "repair" && call % 7 === 0 ? "invalid" : JSON.stringify({ version: 1, ops });
            return { usage: {}, stopReason: "stop", content: [{ type: "text", text }] };
          } finally {
            active--;
          }
        },
      }),
    },
    getSystemPrompt: () => "",
    ui: {
      notify() {
        meters.warnings++;
      },
      setStatus() {},
    },
    abort() {
      throw Error("unexpected abort");
    },
  };
  const r = new Runtime(ctx, c, { parent: "", root: "", valid: () => true });
  const now = () => Date.now() - 100000;
  const tick = async (ms: number) => {
    assert(ms % 100 === 0);
    // Include the 100ms yield after every four maintenance jobs. Flush the
    // complete microtask chain before advancing past a callback.
    for (let n = 0; n < ms; n += 100) {
      t.mock.timers.tick(100);
      await flush();
    }
  };
  function add(message: object) {
    const entry = {
      id: `e${entries.length}`,
      type: "message",
      parentId: entries.at(-1)?.id ?? null,
      message,
    };
    entries.push(entry);
    for (const p of split(toSource(entry, c).text)) {
      arrivals.push(now());
      bytes.push(bytes.at(-1)! + cost(p));
    }
    return entry.id;
  }
  const user = (content: string) => add({ role: "user", content, timestamp: Date.now() });
  function turn(text: string) {
    const id = `c${entries.length}`;
    add({
      role: "assistant",
      content: [{ type: "toolCall", name: "inspect", id, arguments: {} }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    });
    return add({
      role: "toolResult",
      toolName: "inspect",
      toolCallId: id,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    });
  }
  async function kick() {
    r.sync(ctx);
    r.maintain(ctx);
    await flush();
  }
  function sample() {
    const s = r.status(ctx);
    assert.equal(s.semanticCoverage + s.semanticLag, arrivals.length);
    assert.equal(s.evidenceLag, 0);
    assert.equal(s.queue.pendingBytes, bytes.at(-1)! - bytes[s.semanticCoverage]);
    assert.equal(s.queue.oldestMs, s.semanticLag ? now() - arrivals[s.semanticCoverage] : null);
    assert(meters.maxConcurrency <= 1);
    return {
      n: s.semanticLag,
      age: s.semanticLag ? (now() - arrivals[s.semanticCoverage]) / 1000 : 0,
      bytes: bytes.at(-1)! - bytes[s.semanticCoverage],
      total: bytes.at(-1)!,
      state: s.extractionState,
      health: s.workerHealth.state,
      calls: meters.calls,
    };
  }
  async function checkpoint(pressure = false) {
    const start = now();
    let done = false;
    const pi = {
      getAllTools: () => [],
      getSettings: () => ({ compaction: { keepRecentTokens: 128 } }),
    } as any;
    const promise = (async () => {
      if (pressure) {
        ctx.getContextUsage = () => ({ tokens: 100000, contextWindow: 128000 });
        const draft = await r.pressure(
          {
            entries: [],
            message: entries.at(-2).message,
            context: { contextMessages: entries.map((e) => e.message) },
          } as any,
          ctx,
          pi,
        );
        if (!draft) r.maintain(ctx);
        return !!draft;
      }
      const result = await r.compact(
        {
          branchEntries: entries,
          reason: "threshold",
          signal: new AbortController().signal,
          preparation: { firstKeptEntryId: entries[1].id, tokensBefore: 10000 },
        } as any,
        ctx,
        pi,
      );
      return !!result?.compaction;
    })().finally(() => {
      done = true;
    });
    await flush();
    while (!done && now() - start < 20000) await tick(100);
    assert(done);
    const owned = await promise;
    if (owned) assert.equal(sample().n, 0);
    return { owned, wait: (now() - start) / 1000 };
  }
  return { r, ctx, meters, turn, user, kick, tick, sample, checkpoint, placement };
}

async function stream(t: TestContext, options: Settings, size: number, burst = false) {
  await run(t, options, async ({ user, turn, kick, tick, sample, r, meters }) => {
    user("Review inventory");
    const samples = [];
    for (let i = 0; i < 60; i++) {
      const count = burst ? (i % 10 === 0 ? 10 : 0) : 1;
      for (let j = 0; j < count; j++) turn(`frame ${i + j} `.padEnd(size, options.escaped ? 'a"b\n' : "x"));
      if (count) await kick();
      for (let s = 0; s < 5; s++) {
        await tick(1000);
        samples.push(sample());
      }
    }
    const end = sample();
    let idle = 0;
    const busy = () => sample().n > 0;
    while (idle < 600 && busy()) {
      await tick(1000);
      idle++;
    }
    const rest = sample();
    await tick((600 - idle) * 1000);
    const final = sample();
    assert.equal(final.n, 0);
    assert.deepEqual(final, rest);
    if (!options.input && size === 8192 && options.ms === 10000) {
      assert(percentile(samples.map((s) => s.age)) <= 30);
      assert(idle <= 60);
      assert(end.bytes <= samples[149].bytes);
      assert(meters.calls <= (options.escaped ? 60 : 41));
      assert(meters.promptBytes <= (options.escaped ? 888752 : 598993));
    }
    assert.equal(meters.calls, r.kernel.metrics.calls);
    assert.equal(r.kernel.metrics.failed, options.fault === "outage" ? 1 : 0);
    const mid = samples[149];
    const arrivalBps = Math.round((end.total - mid.total) / 150);
    const committedBps = Math.round((end.total - mid.total - end.bytes + mid.bytes) / 150);
    log({
      kind: "stream",
      size,
      burst,
      ...options,
      arrivalBps,
      committedBps,
      p95age: percentile(samples.map((s) => s.age)),
      peak: Math.max(...samples.map((s) => s.n)),
      growthBps: Math.round((end.bytes - samples[149].bytes) / 150),
      end,
      idle,
      rest: rest.n,
      finalAge: final.age,
      tail: rest.state,
      repairs: r.kernel.metrics.retries,
      ...meters,
    });
  });
}

test("continuous input, service and packing sensitivities", async (t) => {
  for (const size of [1024, 4096, 8192]) for (const ms of [6000, 10000, 15000]) await stream(t, { ms }, size);
  for (const fault of ["repair", "outage"] as const) await stream(t, { ms: 10000, fault }, 4096);
  for (const scaled of [false, true])
    for (const input of [16000, 24000, 32000]) {
      if (!scaled && input === 16000) continue;
      await stream(t, { ms: 10000, input, scaled }, 4096);
    }
  await stream(t, { ms: 10000 }, 4096, true);
});

test("follow-up: test cap under overload, JSON expansion, and earlier triggers", async (t) => {
  for (const scaled of [false, true])
    for (const input of [16000, 24000, 32000]) {
      if (scaled || input !== 16000) await stream(t, { ms: 10000, input, scaled }, 8192);
    }
  for (const input of [undefined, 16000, 24000, 32000])
    await stream(t, { ms: 10000, input, escaped: true }, 8192);
  await stream(t, { ms: 10000, scaled: true }, 8192);
  for (const trigger of [4000, 6000]) await stream(t, { ms: 10000, trigger }, 1024);
});

test("same piece count, different tails", async (t) => {
  for (const size of [60, 1536])
    await run(t, { ms: 10000 }, async ({ turn, kick, tick, sample }) => {
      for (let i = 0; i < 70; i++) turn(`frame ${i} `.padEnd(size, "x"));
      await kick();
      const start = sample();
      assert.equal(start.n, 140);
      await tick(60000);
      const minute = sample();
      await tick(540000);
      assert.equal(sample().n, 0);
      log({ kind: "tail", size, start, minute, final: sample() });
    });
});

test("checkpoint joins a background job without a new turn", async (t) => {
  for (const pressure of [false, true])
    for (const ms of [6000, 10000, 18000])
      for (const size of [1, 8, 40])
        await run(t, { ms }, async ({ r, ctx, user, turn, kick, tick, checkpoint, sample, meters }) => {
          user("Review inventory");
          turn("initial scan".padEnd(1024, "x"));
          await kick();
          await tick(2000);
          if (size > 1) turn("x".repeat(size * 1024));
          r.sync(ctx);
          const before = sample();
          const result = await checkpoint(pressure);
          const after = sample();
          if (pressure)
            assert.equal(r.status(ctx).deferred + Number(result.owned), 1, `pressure ${ms}/${size}`);
          const failure = r.status(ctx).workerHealth.lastFailure;
          assert.equal(failure, null);
          assert(result.wait <= 15);
          await tick(120000);
          assert.equal(sample().n, 0);
          assert.equal(r.status(ctx).workerHealth.state, "closed");
          log({
            kind: "checkpoint",
            pressure,
            ms,
            size,
            before,
            ...result,
            after,
            failure,
            late: sample(),
            warnings: meters.warnings,
          });
        });
});

test("settlement delivery before and after processing", async (t) => {
  for (const variant of [
    "quiet",
    "queued",
    "renamed",
    "crowded",
    "crowdedExact",
    "crowdedHead",
    "crowdedShort",
    "ignored",
  ])
    await run(
      t,
      { ms: 10000, ignore: variant === "ignored" },
      async ({ user, turn, kick, tick, r, ctx, sample, meters, placement }) => {
        user("Review inventory");
        turn(`task: ${target}`);
        await kick();
        await tick(10000);
        assert.equal(r.kernel.inspect({ query: "@open" }).items[0].text, `task • ${target}`);
        if (variant.startsWith("crowded")) {
          for (let i = 0; i < 10; i++) turn(`task: review shipment ${i}`);
          user("More work");
          await kick();
          await tick(10000);
        }
        if (variant !== "quiet" && variant !== "crowdedHead") {
          turn("z".repeat(variant === "crowdedShort" ? 24576 : 32768));
          await kick();
        }
        const id = turn(
          `${["renamed", "crowded"].includes(variant) ? "Inspection complete" : "Jade turnstile"}: ${receipt}`,
        );
        turn("routine scan");
        if (variant === "crowdedHead") user("More work");
        await kick();
        function probe() {
          assert(r.kernel.inspect({ evidenceIds: [id] }).items[0]?.text.includes(receipt));
          const open = r.kernel
            .inspect({ query: "@open", limit: 20 })
            .items.some((i) => i.text.includes(target));
          const messages = r.context({ messages: [] } as any, ctx)?.messages ?? [];
          const lines = messages.flatMap((m) => (m.role === "custom" ? String(m.content).split("\n") : []));
          const text = lines.join("\n");
          assert(r.status(ctx).managed <= r.status(ctx).managedBudget);
          return {
            ...sample(),
            open,
            quoted: text.includes(receipt),
            old: text.includes(target),
            proposed: lines.some((line) => line.includes("task/proposed") && line.includes(target)),
            recheck: lines.some(
              (line) => line.includes("RECHECK") && line.includes(target) && line.includes(`${id}#0`),
            ),
            managed: r.status(ctx).managed,
          };
        }
        const before = probe();
        if (variant === "quiet") {
          await tick(30000);
          assert.equal(probe().open, false);
          assert.equal(meters.calls, 2);
          await tick(90000);
        } else await tick(120000);
        const later = probe();
        user("Check jade turnstile");
        r.sync(ctx);
        const refocus = probe();
        await kick();
        await tick(120000);
        const final = probe();
        assert.equal(meters.settlements, 1);
        assert.equal(final.n, 0);
        assert.equal(final.open, variant === "ignored" || variant === "crowded");
        if (final.open) assert(final.recheck);
        log({
          kind: "settlement",
          variant,
          before,
          later,
          refocus,
          final,
          placement,
          offered: meters.offered,
          settlements: meters.settlements,
        });
      },
    );
});

// Keep the same total events and prompt cap; change only where the
// settlement appears among the other finalized observations in one job.
test("candidate availability by event position", async (t) => {
  for (const input of [16000, 24000, 32000])
    for (const ahead of [0, 1, 2, 3, 4])
      await run(t, { ms: 10000, input }, async ({ user, turn, kick, tick, sample, meters, placement, r }) => {
        user("Review inventory");
        turn(`task: ${target}`);
        await kick();
        await tick(10000);
        for (let i = 0; i < 10; i++) turn(`task: review shipment ${i}`);
        user("More work");
        await kick();
        await tick(10000);
        for (let i = 0; i < 5; i++) turn(i === ahead ? `Jade turnstile: ${receipt}` : "routine scan");
        user("More work");
        await kick();
        await tick(10000);
        assert.equal(sample().n, 0);
        assert.deepEqual(placement, [2 * ahead + 1]);
        const open = r.kernel
          .inspect({ query: "@open", limit: 20 })
          .items.some((i) => i.text.includes(target));
        assert.equal(meters.offered, 1);
        assert.equal(open, false);
        assert.equal(meters.calls, 3);
        log({
          kind: "position",
          input,
          index: placement[0],
          offered: meters.offered,
          open,
          calls: meters.calls,
        });
      });
});

test("an injected backlog drains while arrivals continue", async (t) => {
  await run(t, { ms: 10000 }, async ({ turn, user, kick, tick, sample }) => {
    user("Review inventory");
    for (let i = 0; i < 10; i++) turn(`initial ${i}`.padEnd(8192, "x"));
    await kick();
    const initial = sample();
    for (let i = 0; i < 40; i++) {
      await tick(5000);
      turn(`ongoing ${i}`.padEnd(8192, "x"));
      await kick();
    }
    const end = sample();
    assert(end.age <= 20 && end.bytes < initial.bytes / 2);
    await tick(60000);
    assert.equal(sample().n, 0);
    log({ kind: "surplus", initial, end, final: sample() });
  });
});

test("foreground request cost during overload", async (t) => {
  for (const input of [16000, 24000, 32000, undefined])
    await run(t, { ms: 10000, input }, async ({ r, ctx, user, turn, kick, tick, sample, meters }) => {
      const elapsed: number[] = [];
      let maxManaged = 0;
      user("Review inventory");
      turn(`task: ${target}`);
      await kick();
      await tick(10000);
      for (let i = 0; i < 60; i++) {
        turn(`jade turnstile frame ${i} `.padEnd(8192, "x"));
        const calls = meters.calls;
        const start = performance.now();
        const answer = r.request(
          {
            messages: ctx.sessionManager
              .getBranch()
              .slice(-4)
              .map((e: any) => e.message),
          } as any,
          ctx,
        );
        elapsed.push(performance.now() - start);
        assert(!(answer instanceof Promise));
        assert.equal(meters.calls, calls);
        const s = r.status(ctx);
        assert(s.managed <= s.managedBudget);
        maxManaged = Math.max(maxManaged, s.managed);
        await kick();
        await tick(5000);
      }
      assert(maxManaged > 0);
      log({ kind: "foreground", input, p95ms: +percentile(elapsed).toFixed(2), maxManaged, end: sample() });
    });
});
