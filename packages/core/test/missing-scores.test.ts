import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory, type CompiledFactory, type ResolvedBenchmarkSuite } from "@deepagentsdk/factory-spec";
import {
  AnthropicMessagesClient,
  BenchmarkEngine,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  LlmScorerJudge,
  OpenAIChatClient,
  ScorerEngine,
  type ScorerJudge,
} from "../src/index.ts";

const KEY = "fake-key-0123456789";
const PRIVATE = "a private reply of the provider";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function loadFactory(model?: string): CompiledFactory {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("The sample factory doesn't compile");
  const [name, scorer] = Object.entries(compiled.factory.scorers)[0]!;
  return { ...compiled.factory, scorers: { [name]: { ...scorer, model } } };
}

/** A provider that answers in the format of both APIs. */
function startProvider(answer: () => string | Response | Promise<Response>) {
  const server = Bun.serve({
    port: 0,
    fetch: async () => {
      const reply = await answer();
      if (reply instanceof Response) return reply;
      return Response.json({
        model: "judge-1",
        content: [{ type: "text", text: reply }],
        choices: [{ message: { content: reply } }],
      });
    },
  });
  cleanups.push(() => server.stop(true));
  return server.url.href;
}

const CLIENTS = { Anthropic: AnthropicMessagesClient, OpenAI: OpenAIChatClient };
const LABEL = JSON.stringify({ label: "approve", rationale: "It has tests." });

test.each([
  ["Anthropic", "https://api.anthropic.com", "max_tokens"],
  ["OpenAI", "https://api.openai.com", "max_completion_tokens"],
  ["OpenAI", "https://openrouter.ai/api", "max_completion_tokens"],
  ["OpenAI", "https://api.deepseek.com", "max_tokens"],
] as const)("%s's API at %s gets only settings that reasoning models accept", async (provider, baseUrl, limit) => {
  let body: Record<string, unknown> = {};
  const fetchImpl = async (_: string | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return Response.json({});
  };
  await new CLIENTS[provider]({ apiKey: KEY, baseUrl, fetchImpl }).complete({ system: "", user: "", model: "judge" });
  const { messages: _, system: __, ...settings } = body;
  expect(settings).toEqual({
    model: "judge",
    [limit]: 16_000,
    ...(provider === "OpenAI" ? { response_format: { type: "json_object" } } : {}),
  });
});

describe.each(["Anthropic", "OpenAI"] as const)("a scorer whose model is from %s", (provider) => {
  const refuse = (status: number) => () => new Response(`${PRIVATE} ${KEY}`, { status });
  const grade = (answer: Parameters<typeof startProvider>[0], model?: string) => {
    const client = new CLIENTS[provider]({ apiKey: KEY, baseUrl: startProvider(answer) });
    const scorer = Object.values(loadFactory(model).scorers)[0]!;
    return new LlmScorerJudge({ client }).grade({ scorer, taskPrompt: "Fix it", transcript: "", scopeLabel: "run-1" });
  };

  test.each([
    ["the key is wrong", refuse(401), "The model didn't answer: the provider refused the server's API key (error 401)."],
    ["the key may not use it", refuse(403), "The model didn't answer: the provider refused the server's API key (error 403)."],
    ["nobody knows the model", refuse(404), "The model didn't answer: the provider can't find 'judge' (error 404)."],
    ["there's no credit", refuse(429), "The model didn't answer: the provider allows no more requests for now, or the account has no credit left (error 429)."],
    ["the provider is down", refuse(500), "The model didn't answer: the provider reported error 500."],
    ["the reply is no JSON", () => new Response(PRIVATE), "The model's answer can't be read."],
    ["the reply is empty JSON", () => Response.json(null), "The model didn't answer."],
    ["the answer is only words", () => PRIVATE, "The model's answer can't be read."],
    ["the label is unknown", () => JSON.stringify({ label: PRIVATE }), "The model's answer has none of the scorer's labels."],
    [
      "the model thinks until it has no tokens left",
      () => Response.json({ content: [{ type: "thinking" }], stop_reason: "max_tokens", choices: [{ message: { content: "" }, finish_reason: "length" }] }),
      "The model used all 16,000 tokens it may use before it finished its answer.",
    ],
    ["there's no label", () => "{}", "The model's answer has none of the scorer's labels."],
  ])("gives no score when %s", async (_, answer, noScore) => {
    expect(await grade(answer, "judge")).toEqual({ noScore });
    expect(await grade(answer)).toMatchObject({ label: "approve", modelUsed: "heuristic" });
  });

  test("gives no score when the model never answers", async () => {
    const createSignal = AbortSignal.timeout;
    using _ = spyOn(AbortSignal, "timeout").mockImplementation(() => createSignal.call(AbortSignal, 50));
    const hang = () => new Promise<Response>(() => {});
    expect(await grade(hang, "judge")).toEqual({ noScore: "The model didn't answer within 300 seconds." });
    // The headers can arrive in time and the rest never.
    const stall = () => new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("{")) }));
    expect(await grade(stall, "judge")).toEqual({ noScore: "The model didn't answer within 300 seconds." });
  });

  test("gives no score when the server can't reach the provider, or has no key", async () => {
    const context = {
      scorer: Object.values(loadFactory("judge").scorers)[0]!,
      taskPrompt: "Fix it",
      transcript: "",
      scopeLabel: "run-1",
    };
    const secretProvider = new EnvSecretProvider({ env: {} });
    const baseUrl = "http://127.0.0.1:1";
    const ask = (options: { apiKey?: string }) =>
      new LlmScorerJudge({ client: new CLIENTS[provider]({ ...options, secretProvider, baseUrl }) }).grade(context);
    expect(await ask({ apiKey: KEY })).toEqual({
      noScore: "The model didn't answer: the server couldn't reach the provider.",
    });
    expect(await ask({})).toEqual({
      noScore: `The model didn't answer: the server has no API key '${provider.toUpperCase()}_API_KEY'.`,
    });
    expect(await new LlmScorerJudge().grade(context)).toEqual({
      noScore: "The model didn't answer: the server has no API key for a model provider.",
    });
  });

  test("gives a score when it answers", async () => {
    expect(await grade(() => LABEL, "judge")).toEqual({
      label: "approve",
      rationale: "It has tests.",
      modelUsed: "judge-1",
    });
  });
});

function setUp(factory: CompiledFactory, judge: ScorerJudge) {
  const dir = mkdtempSync(join(tmpdir(), "missing-scores-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const adapters = {
    factory,
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
  };
  const runEngine = new CloudAgentRunEngine(adapters);
  const scorerEngine = new ScorerEngine({ stateStore, judge });
  const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine, scorerEngine });
  const benchmarkEngine = new BenchmarkEngine({ stateStore, runEngine, scorerEngine, forceHarnessType: "mock" });
  const handler = createControlPlaneHandler({ ...adapters, orchestrator, runEngine, scorerEngine, benchmarkEngine });
  const call = async (path: string, method = "GET") => {
    const res = await handler(new Request(`http://localhost${path}`, { method }));
    return (await res.json()) as Record<string, any>;
  };
  return { orchestrator, benchmarkEngine, call };
}

test("a task finishes without its score, says why everywhere, and can be scored later", async () => {
  let isDown = true;
  const baseUrl = startProvider(() => (isDown ? new Response(PRIVATE, { status: 500 }) : LABEL));
  const factory = loadFactory("judge");
  const judge = new LlmScorerJudge({ client: new OpenAIChatClient({ apiKey: KEY, baseUrl }) });
  const { orchestrator, call } = setUp({ ...factory, blueprint: undefined, scorers: targetTask(factory) }, judge);

  const { id } = await orchestrator.startTask({ ...factory, blueprint: undefined, scorers: targetTask(factory) }, { prompt: "Fix it" });
  const outcome = await orchestrator.runUntilBlocked(id);
  const missing = {
    blueprintRunId: id,
    runId: expect.any(String),
    scorerName: "Implementation Code Quality",
    model: "judge",
    reason: "The model didn't answer: the provider reported error 500.",
    createdAt: expect.any(String),
  };
  expect(outcome).toMatchObject({ task: { status: "completed" }, scores: [], missingScores: [missing] });

  const { runId } = outcome.missingScores[0]!;
  for (const path of [`/api/tasks/${id}`, `/api/v1/runs/${runId}`, `/api/v1/runs/${runId}/scores`]) {
    expect(await call(path)).toMatchObject({ scores: [], missingScores: [missing] });
  }
  expect((await call("/api/tasks")).tasks[0]).toMatchObject({ scores: [], missingScores: [missing] });
  expect(await call("/api/scores")).toEqual({
    scores: [],
    missingScores: [{ missing, taskPrompt: "Fix it" }],
    summary: { total: 0, passed: 0, failed: 0, passRate: null, avgScore: null, unscored: 1 },
  });

  expect(await call(`/api/v1/runs/${runId}/score`, "POST")).toMatchObject({ scores: [], missingScores: [missing] });
  isDown = false;
  expect(await call(`/api/v1/runs/${runId}/score`, "POST")).toMatchObject({ scores: [{ passed: true }], missingScores: [] });
  expect(await call("/api/scores")).toMatchObject({
    missingScores: [],
    summary: { total: 1, passed: 1, failed: 0, passRate: 1, avgScore: 1, unscored: 0 },
  });
});

function targetTask(factory: CompiledFactory): CompiledFactory["scorers"] {
  const [name, scorer] = Object.entries(factory.scorers)[0]!;
  return { [name]: { ...scorer, target: { kind: "workers", workers: [factory.foreman] } } };
}

test("a benchmark's averages leave out trials without a score", async () => {
  const task = (slug: string) => ({ slug, title: slug, prompt: slug, successCriteria: "It works.", tags: [], startingRepoRefs: [] });
  const worker = {
    worker: "implementer",
    execution: { kind: "harness", harness: { type: "claude-code", model: "claude-sonnet-5-5" } },
  };
  const suite = {
    slug: "bench",
    name: "Bench",
    target: { kind: "worker", worker: "implementer" },
    correctnessScorer: { model: "judge" },
    configurations: [{ name: "mixed", workers: [worker] }, { name: "silent", workers: [worker] }],
    tasks: [task("first"), task("second"), task("third")],
  } as unknown as ResolvedBenchmarkSuite;
  const factory = { ...loadFactory(), benchmarks: { bench: suite } };
  const judge: ScorerJudge = {
    grade: async ({ taskPrompt, scopeLabel }) => {
      if (scopeLabel.includes("silent") || taskPrompt === "third") return { noScore: "The model didn't answer." };
      return { label: taskPrompt === "first" ? "pass" : "partial", rationale: "Looked at it." };
    },
  };
  const { benchmarkEngine, call } = setUp(factory, judge);
  const { benchmarkRun, trials } = await benchmarkEngine.runSuite(factory, "bench");
  expect(benchmarkRun.status).toBe("completed");
  expect(trials[2]).toMatchObject({
    status: "succeeded",
    score: null,
    passed: null,
    rationale: "The model didn't answer.",
  });

  const saved = await call(`/api/v1/benchmarks/runs/${benchmarkRun.id}`);
  expect(saved.trials.map((trial: { score: number | null }) => trial.score)).toEqual([1, 0.5, null, null, null, null]);
  expect(saved.summaryByConfig).toMatchObject([
    { configName: "mixed", total: 3, passed: 1, failed: 1, unscored: 1, passRate: 0.5, avgScore: 0.75 },
    { configName: "silent", total: 3, passed: 0, failed: 0, unscored: 3, passRate: null, avgScore: null },
  ]);
});
