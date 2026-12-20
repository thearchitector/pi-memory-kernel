import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { fake } from "../bench/fake.js";
import { instruction } from "../src/worker.js";

export function readBatch(...paths: string[]) {
  return fauxAssistantMessage(
    paths.map((path) => fauxToolCall("read", { path })),
    { stopReason: "toolUse" },
  );
}

export async function fixture(
  t: TestContext,
  extensionFactories: ExtensionFactory[],
  options: {
    extensionPath?: string;
    keep?: number;
    exclude?: string[];
    auto?: boolean;
    registryWorker?: boolean;
    beforeExtraction?: (prompt: string) => Promise<void>;
    codemode?: boolean;
    window?: number;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pmk-pi-"));
  const agentDir = join(dir, "agent");
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  const env = {
    PI_CODING_AGENT_DIR: agentDir,
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  writeFileSync(join(cwd, "alpha"), `alpha sample ${"x".repeat(1024)}`);
  writeFileSync(join(cwd, "beta"), `beta sample ${"y".repeat(1024)}`);
  const faux = fauxProvider({
    models: [
      { id: "large", contextWindow: options.window ?? 128000, maxTokens: 4096 },
      { id: "small", contextWindow: 4096, maxTokens: 512 },
    ],
  });
  const worker = fauxProvider({
    provider: "probe",
    api: "probe-api",
    models: [{ id: "extract", reasoning: true, contextWindow: 64000, maxTokens: 4096 }],
  });
  if (options.registryWorker || options.exclude)
    writeFileSync(
      join(agentDir, "pmk.json"),
      JSON.stringify({
        worker: options.registryWorker ? { model: "probe/extract", reasoning: "medium" } : undefined,
        exclude: options.exclude,
      }),
    );
  const errors: string[] = [];
  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager, sessionStartEvent }) => {
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(agentDir, "models-store"),
        refreshOnCreate: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);
      // Main-agent streaming uses the queued faux responses. Only worker
      // completions use this deterministic, tool-free test double.
      if (options.registryWorker) modelRuntime.registerNativeProvider(worker.provider);
      else {
        const optionsForWorker = options.beforeExtraction;
        const stream = modelRuntime.streamSimple.bind(modelRuntime);
        modelRuntime.streamSimple = (model, context, options) => {
          const prompt = context.messages[0]?.content;
          if (context.tools || typeof prompt !== "string" || !prompt.includes(instruction))
            return stream(model, context, options);
          const response = createAssistantMessageEventStream();
          void Promise.resolve(optionsForWorker?.(prompt))
            .then(() =>
              fake.complete(
                prompt,
                options?.maxTokens ?? 4000,
                options?.signal ?? new AbortController().signal,
              ),
            )
            .then((text) => response.end(fauxAssistantMessage(text)));
          return response;
        };
      }
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({
          compaction: {
            enabled: options.auto ?? false,
            keepRecentTokens: options.keep ?? 525,
            reserveTokens: 1024,
          },
          retry: { enabled: false },
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          additionalExtensionPaths: options.extensionPath ? [options.extensionPath] : [],
          noPromptTemplates: true,
          noSkills: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: options.codemode
            ? [createCodemodeExtension(), ...extensionFactories]
            : extensionFactories,
          systemPrompt: "Offline test system",
        },
      });
      const result = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: faux.getModel(),
        tools: ["read", "pmk_recall", "pmk_link", ...(options.codemode ? ["codemode"] : [])],
      });
      assert.deepEqual(result.extensionsResult.errors, []);
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { agentDir, cwd, sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")) },
  );
  t.after(async () => {
    try {
      await runtime.dispose();
      assert.deepEqual(errors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const bind = () =>
    runtime.session.bindExtensions({
      onError: (e) => errors.push(e.error),
    });
  await bind();
  const requests: TranscriptContext[] = [];
  function queue(...steps: (AssistantMessage | string)[]) {
    faux.appendResponses(
      steps.map((step) => (ctx) => {
        requests.push(structuredClone(ctx));
        return typeof step === "string" ? fauxAssistantMessage(step) : step;
      }),
    );
  }
  async function prompt(text: string, ...steps: (AssistantMessage | string)[]) {
    queue(...steps);
    await runtime.session.prompt(text);
    assert.deepEqual(errors, []);
    assert.equal(faux.getPendingResponseCount(), 0);
    const last = runtime.session.sessionManager.getBranch().findLast((e) => e.type === "message")?.message;
    assert.ok(last?.role === "assistant");
    assert.equal(last.stopReason, "stop", last.errorMessage);
  }
  return { runtime, cwd, agentDir, faux, worker, requests, prompt, queue, bind };
}
