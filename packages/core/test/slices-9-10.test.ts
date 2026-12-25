import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import { compileFactory, type CompiledFactory } from "@specfoundry/spec";
import {
  AnthropicMessagesClient,
  BenchmarkEngine,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  extractJsonObject,
  LlmBlueprintEvaluator,
  LlmScorerJudge,
  OpenAIChatClient,
  ScorerEngine,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFactoryWithBenchmarks(): CompiledFactory {
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  return {
    ...compiled.factory,
    benchmarks: {
      "reliability-bench": {
        slug: "reliability-bench",
        name: "Reliability Bench",
        description: "Compares Sonnet vs Opus on webhook reliability tasks",
        target: { kind: "worker", worker: "implementer" },
        correctnessScorer: { model: "claude-haiku-4-5" },
        configurations: [
          {
            name: "sonnet",
            workers: [
              {
                worker: "implementer",
                execution: {
                  kind: "harness",
                  harness: { type: "claude-code", model: "claude-sonnet-4-6" },
                },
              },
            ],
          },
          {
            name: "opus",
            workers: [
              {
                worker: "implementer",
                execution: {
                  kind: "harness",
                  harness: { type: "claude-code", model: "claude-opus-4-6" },
                },
              },
            ],
          },
        ],
        tasks: [
          {
            slug: "retry-backoff",
            title: "Fix retry backoff",
            prompt: "Add jittered exponential backoff to webhook retries.",
            successCriteria: "Retry delay increases exponentially with jitter and tests pass.",
            tags: ["reliability"],
            startingRepoRefs: [],
          },
          {
            slug: "idempotent-delivery",
            title: "Deduplicate delivery IDs",
            prompt: "Ensure duplicate webhook deliveries are ignored atomically.",
            successCriteria: "Duplicate delivery IDs do not trigger duplicate tasks.",
            tags: ["webhooks"],
            startingRepoRefs: [],
          },
        ],
      },
    },
  };
}

describe("Slice 9: Live LLM Blueprint Evaluator & Live LLM Scorer Judge", () => {
  test("AnthropicMessagesClient & OpenAIChatClient extract JSON and power LlmBlueprintEvaluator + LlmScorerJudge", async () => {
    expect(extractJsonObject('```json\n{"open": true, "reason": "schema change"}\n```')).toEqual({
      open: true,
      reason: "schema change",
    });

    const anthropicCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const anthropic = new AnthropicMessagesClient({
      apiKey: "sk-ant-test",
      defaultModel: "claude-haiku-4-5",
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        anthropicCalls.push({ url: String(input), body });
        const userText = String((body.messages as Array<{ content: string }>)[0]?.content ?? "");
        if (userText.includes("Gate Condition")) {
          return new Response(
            JSON.stringify({
              model: "claude-haiku-4-5",
              content: [{ type: "text", text: '{"open": true, "reason": "Touches SQL schema"}' }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            model: "claude-haiku-4-5",
            content: [
              {
                type: "text",
                text: '{"nextStage": "implement", "reason": "Spec was approved by reviewer"}',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const compiled = compileFactory(SAMPLE_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const specStage = compiled.factory.blueprint!.stages.spec!;
    const evaluator = new LlmBlueprintEvaluator({
      client: anthropic,
      fallbackToDeterministic: false,
    });

    const gate = await evaluator.evaluateGates({
      taskPrompt: "Alter billing table",
      stage: specStage,
      stageOutputsSummary: "Adds ALTER TABLE migration",
    });
    expect(gate?.name).toBe("schema_signoff");

    const transition = await evaluator.evaluateTransition({
      taskPrompt: "Alter billing table",
      stage: specStage,
      edges: specStage.to,
      stageOutputsSummary: "Spec complete",
      gateAnswers: { schema_signoff: { answer: "approved" } },
    });
    expect(transition.nextStage).toBe("implement");
    expect(anthropicCalls).toHaveLength(2);
    expect(anthropicCalls[0]!.url).toContain("/v1/messages");

    // OpenAI client powering LlmScorerJudge
    const openai = new OpenAIChatClient({
      apiKey: "sk-openai-test",
      defaultModel: "gpt-4o-mini",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: "gpt-4o-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    label: "approve",
                    rationale: "Clean implementation with passing test evidence.",
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });

    const scorer = Object.values(compiled.factory.scorers)[0]!;
    const judge = new LlmScorerJudge({ client: openai, fallbackToHeuristic: false });
    const verdict = await judge.grade({
      scorer,
      taskPrompt: "Fix bug",
      transcript: "[assistant] Fixed bug and verified tests pass.",
      scopeLabel: "run-123",
    });
    expect(verdict.label).toBe("approve");
    expect(verdict.modelUsed).toBe("gpt-4o-mini");
  });

  test("a model gets a minute to pick a stage, and five to grade a long transcript", async () => {
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("The sample factory doesn't compile");
    using timeout = spyOn(AbortSignal, "timeout");
    const fetchImpl = async () => new Response("", { status: 500 });
    for (const Client of [AnthropicMessagesClient, OpenAIChatClient]) {
      timeout.mockClear();
      const client = new Client({ apiKey: "key", fetchImpl });
      await new LlmBlueprintEvaluator({ client }).evaluateTransition({
        taskPrompt: "Fix it",
        stage: { name: "start" },
        edges: [{ stage: "plan", when: "It's big" }, { stage: "build" }],
        stageOutputsSummary: "",
        gateAnswers: {},
      });
      const scorer = Object.values(compiled.factory.scorers)[0]!;
      await new LlmScorerJudge({ client }).grade({ scorer, taskPrompt: "Fix it", transcript: "", scopeLabel: "run-1" });
      expect(timeout.mock.calls).toEqual([[60_000], [300_000]]);
    }
  });

  test("LlmBlueprintEvaluator & LlmScorerJudge fall back cleanly when LLM provider fails", async () => {
    const failingClient = new AnthropicMessagesClient({
      apiKey: "bad-key",
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) return;

    const evaluator = new LlmBlueprintEvaluator({
      client: failingClient,
      fallbackToDeterministic: true,
    });
    const specStage = compiled.factory.blueprint!.stages.spec!;
    const decision = await evaluator.evaluateTransition({
      taskPrompt: "Migration",
      stage: specStage,
      edges: specStage.to,
      stageOutputsSummary: "Done",
      gateAnswers: { schema_signoff: { answer: "revise" } },
    });
    expect(decision.nextStage).toBe("spec");

    const judge = new LlmScorerJudge({ client: failingClient, fallbackToHeuristic: true });
    const scorer = Object.values(compiled.factory.scorers)[0]!;
    const verdict = await judge.grade({
      scorer,
      taskPrompt: "Run task",
      transcript: "[assistant] Completed cleanly",
      scopeLabel: "run-fallback",
    });
    expect(verdict.label).toBe("approve");
  });
});

describe("Slice 10: Multi-Agent Orchestration, On-Demand Scoring & Benchmark Engine", () => {
  test("spawns child runs, enforces spawnableBy, delivers mailbox results, scores standalone runs, and runs benchmark matrix via HTTP API", async () => {
    const dir = createTempDir("specfoundry-s9-10-");
    const factory = createFactoryWithBenchmarks();
    // Enforce spawnableBy on implementer so only foreman can spawn it
    factory.workers.implementer = {
      ...factory.workers.implementer!,
      spawnableBy: ["foreman"],
    };

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });
    const harnesses = { mock: new MockHarnessAdapter() };
    const eventBus = new ControlPlaneEventBus();

    const scorerEngine = new ScorerEngine({ stateStore });
    const orchestrator = new BlueprintOrchestrator({
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
      scorerEngine,
    });
    const runEngine = new CloudAgentRunEngine({
      factory,
      stateStore,
      artifactStore,
      sandboxProvider,
      secretProvider,
      harnesses,
      forceHarnessType: "mock",
    });
    const benchmarkEngine = new BenchmarkEngine({
      stateStore,
      runEngine,
      scorerEngine,
      forceHarnessType: "mock",
    });

    const handler = createControlPlaneHandler({
      factory,
      stateStore,
      orchestrator,
      runEngine,
      scorerEngine,
      benchmarkEngine,
      secretProvider,
      eventBus,
    });

    try {
      // 1. Create parent run as foreman
      const parentRes = await handler(
        new Request("http://localhost/api/v1/runs?sync=true", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Coordinate audit", worker: "foreman", harness: "mock" }),
        }),
      );
      expect(parentRes.status).toBe(201);
      const { run: parentRun } = (await parentRes.json()) as { run: { id: string } };

      // 2. Score standalone run on demand via POST /api/v1/runs/:id/score
      const scoreRes = await handler(
        new Request(`http://localhost/api/v1/runs/${parentRun.id}/score`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(scoreRes.status).toBe(201);
      const scored = (await scoreRes.json()) as { scores: Array<{ passed: boolean; runId: string }> };
      expect(scored.scores).toHaveLength(1);
      expect(scored.scores[0]?.passed).toBe(true);
      expect(scored.scores[0]?.runId).toBe(parentRun.id);

      // 3. Spawn child run as implementer (allowed since parent is foreman)
      const spawnRes = await handler(
        new Request(`http://localhost/api/v1/runs/${parentRun.id}/children?sync=true`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: "Audit authentication handlers",
            worker: "implementer",
            harness: "mock",
          }),
        }),
      );
      expect(spawnRes.status).toBe(201);
      const { run: childRun } = (await spawnRes.json()) as { run: { id: string; parentRunId: string; status: string } };
      expect(childRun.parentRunId).toBe(parentRun.id);
      expect(childRun.status).toBe("succeeded");

      // 4. Child spawning implementer is rejected with 403 because spawnableBy=["foreman"]
      const forbiddenRes = await handler(
        new Request(`http://localhost/api/v1/runs/${childRun.id}/children`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Unauthorized spawn", worker: "implementer" }),
        }),
      );
      expect(forbiddenRes.status).toBe(403);

      // 5. Verify parent mailbox received both initial dispatch message and child result
      const mbxRes = await handler(
        new Request(`http://localhost/api/v1/runs/${parentRun.id}/mailbox`),
      );
      expect(mbxRes.status).toBe(200);
      const { messages } = (await mbxRes.json()) as {
        messages: Array<{ kind: string; fromRunId: string; toRunId: string }>;
      };
      expect(messages.some((m) => m.kind === "message" && m.toRunId === childRun.id)).toBe(true);
      expect(messages.some((m) => m.kind === "result" && m.fromRunId === childRun.id)).toBe(true);

      // 6. Execute Benchmark Suite matrix (2 configs x 2 tasks = 4 trials) via POST /api/v1/benchmarks/:slug/run
      const benchRes = await handler(
        new Request("http://localhost/api/v1/benchmarks/reliability-bench/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(benchRes.status).toBe(201);
      const benchPayload = (await benchRes.json()) as {
        benchmarkRun: { id: string; status: string };
        trials: Array<{ configName: string; taskSlug: string; passed: boolean }>;
        summaryByConfig: Array<{ configName: string; total: number; passed: number; passRate: number }>;
      };
      expect(benchPayload.benchmarkRun.status).toBe("completed");
      expect(benchPayload.trials).toHaveLength(4);
      expect(benchPayload.summaryByConfig).toHaveLength(2);
      expect(benchPayload.summaryByConfig.every((s) => s.total === 2 && s.passRate === 1)).toBe(true);

      // 7. GET /api/v1/benchmarks lists suites and persisted runs
      const listBenchRes = await handler(new Request("http://localhost/api/v1/benchmarks"));
      expect(listBenchRes.status).toBe(200);
      const listBench = (await listBenchRes.json()) as {
        suites: Array<{ slug: string }>;
        runs: Array<{ benchmarkRun: { id: string } }>;
      };
      expect(listBench.suites.map((s) => s.slug)).toEqual(["reliability-bench"]);
      expect(listBench.runs.map((r) => r.benchmarkRun.id)).toContain(benchPayload.benchmarkRun.id);
    } finally {
      stateStore.close();
    }
  });
});
