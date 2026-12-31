import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { getRepoKey, type FactorySource, type RunRecord, type BlueprintRunRecord } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedBlueprintStage, ResolvedScorer } from "@deepagentsdk/factory-spec";
import {
  AnthropicMessagesClient,
  BlueprintOrchestrator,
  getSpendingDay,
  LlmBlueprintEvaluator,
  LlmScorerJudge,
  MAX_ANSWER_TOKENS,
  OpenAIChatClient,
  ScorerEngine,
  UsageLimits,
  type RepoBudget,
} from "../src/index.ts";

const KEY = "fake-key-0123456789";
const MODEL = "judge";
/** One reply uses 1,100 tokens. The highest estimate for a short request is $0.51 to $0.55. */
const PRICES = { [MODEL]: { input: 100, output: 32 } };
const REPLY = { tokens: 1_100, costUsd: 0.1032 };
const SHOP: FactorySource = { codeForge: "github", owner: "Acme", name: "Shop", branch: "main", commit: "abc" };
const LABEL = JSON.stringify({ label: "good", rationale: "It has tests." });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createScorer(extra: Partial<ResolvedScorer> = {}): ResolvedScorer {
  return {
    slug: "quality",
    name: "Quality",
    rubric: "Is it good?",
    target: { kind: "task" },
    output: "classification",
    labels: [
      { value: "good", score: 1 },
      { value: "bad", score: 0 },
    ],
    passingScore: 1,
    samplingRate: 100,
    model: MODEL,
    secrets: [],
    mcpServers: {},
    ...extra,
  };
}

function setUp(
  repos: Partial<RepoBudget> = {},
  { api = "anthropic", answer = LABEL }: { api?: "anthropic" | "openai"; answer?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "server-requests-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const provider = { requests: 0, respond: undefined as (() => Response | Promise<Response>) | undefined };
  const server = Bun.serve({
    port: 0,
    fetch: async () => {
      provider.requests += 1;
      if (provider.respond) return provider.respond();
      await Bun.sleep(20);
      return Response.json(
        api === "anthropic"
          ? { model: MODEL, content: [{ type: "text", text: answer }], usage: { input_tokens: 1_000, output_tokens: 100 } }
          : { model: MODEL, choices: [{ message: { content: answer } }], usage: { prompt_tokens: 1_000, completion_tokens: 100 } },
      );
    },
  });
  cleanups.push(() => server.stop(true));

  const usageLimits = new UsageLimits({ stateStore, budgets: { repos }, modelPrices: PRICES });
  const Client = api === "anthropic" ? AnthropicMessagesClient : OpenAIChatClient;
  const client = new Client({ apiKey: KEY, baseUrl: server.url.href, defaultModel: MODEL, usageLimits });
  const judge = new LlmScorerJudge({ client });
  const scorerEngine = new ScorerEngine({ stateStore, judge });
  const evaluator = new LlmBlueprintEvaluator({ client });

  const createBlueprintRun = async (id: string, definitionSource?: FactorySource): Promise<BlueprintRunRecord> => {
    const now = new Date().toISOString();
    await stateStore.saveSnapshot({ id: `${id}-snapshot`, factoryName: "test", compiledIr: {} as CompiledFactory, createdAt: now });
    await stateStore.createBlueprintRun({
      id,
      snapshotId: `${id}-snapshot`,
      triggerSource: "test",
      prompt: "Work",
      status: "completed",
      scopeStack: [],
      definitionSource,
      createdAt: now,
      updatedAt: now,
    });
    return (await stateStore.getBlueprintRun(id))!;
  };
  const score = (task: BlueprintRunRecord, ...scorers: ResolvedScorer[]) =>
    scorerEngine.scoreCompletedTask(
      { scorers: Object.fromEntries(scorers.map((scorer) => [scorer.name, scorer])) } as unknown as CompiledFactory,
      task.id,
    );
  const getUsage = async (task: BlueprintRunRecord) => (await usageLimits.getTaskUsage(task)).usage;
  const spend = (usd: number) => stateStore.addRepoSpending(getRepoKey(SHOP), getSpendingDay(), usd);
  return { dir, stateStore, provider, client, judge, scorerEngine, evaluator, usageLimits, createBlueprintRun, score, getUsage, spend };
}

describe.each(["anthropic", "openai"] as const)("a score from %s", (api) => {
  test("counts for the task and the day of a repo's own factory, and for no other", async () => {
    const { createBlueprintRun, score, getUsage, spend } = setUp({}, { api });
    const task = await createBlueprintRun("repo", SHOP);
    expect((await score(task, createScorer())).scores).toMatchObject([{ label: "good" }]);
    expect(await getUsage(task)).toEqual({ tokens: REPLY.tokens, costUsd: expect.closeTo(REPLY.costUsd, 10) });
    expect(await spend(0)).toBeCloseTo(REPLY.costUsd, 10);

    const own = await createBlueprintRun("server");
    expect((await score(own, createScorer({ model: "unknown" }))).scores).toHaveLength(1);
    expect(await getUsage(own)).toEqual({ tokens: 0, costUsd: 0 });
    expect(await spend(0)).toBeCloseTo(REPLY.costUsd, 10);
  });
});

test("a request that times out counts as the most it could have used", async () => {
  const { provider, createBlueprintRun, score, getUsage, spend } = setUp();
  const task = await createBlueprintRun("task", SHOP);
  const createSignal = AbortSignal.timeout;
  using _ = spyOn(AbortSignal, "timeout").mockImplementation(() => createSignal.call(AbortSignal, 50));
  provider.respond = () => new Promise<Response>(() => {});
  // In most languages other than English, a character is about a token.
  const { missingScores } = await score(task, createScorer({ rubric: "é".repeat(3_000) + "好".repeat(3_000) }));
  expect(missingScores).toMatchObject([{ reason: "The model didn't answer within 300 seconds." }]);
  const { tokens, costUsd } = await getUsage(task);
  expect(tokens).toBeGreaterThan(5_000 + MAX_ANSWER_TOKENS);
  expect(costUsd).toBeCloseTo(((tokens - MAX_ANSWER_TOKENS) * 100 + MAX_ANSWER_TOKENS * 32) / 1_000_000, 10);
  expect(await spend(0)).toBeCloseTo(costUsd, 10);

  provider.respond = () => new Response("", { status: 504 });
  await score(task, createScorer());
  expect((await getUsage(task)).tokens).toBeGreaterThan(tokens + MAX_ANSWER_TOKENS);
});

test("an answer that's cut off counts what it used", async () => {
  const { provider, createBlueprintRun, score, getUsage, spend } = setUp();
  const task = await createBlueprintRun("task", SHOP);
  provider.respond = () =>
    Response.json({
      model: MODEL,
      stop_reason: "max_tokens",
      content: [],
      usage: { input_tokens: 1_000, output_tokens: MAX_ANSWER_TOKENS },
    });
  const { missingScores } = await score(task, createScorer());
  expect(missingScores[0]!.reason).toStartWith("The model used all 16,000 tokens");
  expect((await getUsage(task)).tokens).toBe(1_000 + MAX_ANSWER_TOKENS);
  expect(await spend(0)).toBeCloseTo(0.612, 10);
});

test("a request that the provider refuses doesn't count", async () => {
  const { provider, createBlueprintRun, score, getUsage, spend } = setUp();
  const task = await createBlueprintRun("task", SHOP);
  provider.respond = () => new Response("", { status: 401 });
  expect((await score(task, createScorer())).missingScores).toHaveLength(1);
  expect(provider.requests).toBe(1);
  expect((await getUsage(task)).tokens).toBe(0);
  expect(await spend(0)).toBeCloseTo(0, 10);
});

describe("nothing is asked", () => {
  test("at the day's limit, and people see why there's no score", async () => {
    const { provider, createBlueprintRun, score, spend } = setUp();
    await spend(50);
    const { scores, missingScores } = await score(
      await createBlueprintRun("task", SHOP),
      createScorer(),
      createScorer({ name: "Simple", model: undefined }),
    );
    expect(missingScores).toMatchObject([{ scorerName: "Quality", model: MODEL }]);
    expect(missingScores[0]!.reason).toStartWith(
      "The model wasn't asked. The factory of Acme/Shop reached its limit of $50.00 a day: it has spent $50.00",
    );
    expect(scores).toMatchObject([{ scorerName: "Simple", modelUsed: "heuristic" }]);
    expect(provider.requests).toBe(0);
  });

  test("when nobody knows the price", async () => {
    const { provider, createBlueprintRun, score } = setUp();
    const { missingScores } = await score(await createBlueprintRun("task", SHOP), createScorer({ model: "unknown" }));
    expect(missingScores[0]!.reason).toStartWith("The model wasn't asked. DeepFactory doesn't know what 'unknown' costs");
    expect(provider.requests).toBe(0);
  });

  test("by a client that can't count", async () => {
    const { provider, client, createBlueprintRun } = setUp();
    const uncounted = new AnthropicMessagesClient({ apiKey: KEY, baseUrl: "http://127.0.0.1:1" });
    const task = await createBlueprintRun("task", SHOP);
    const request = { system: "", user: "", requestedFor: { task } };
    await expect(uncounted.complete(request)).rejects.toThrow("can't count");
    await client.complete(request);
    expect(provider.requests).toBe(1);
  });

  test("for a choice at a limit or without a price, which goes by its words", async () => {
    const { provider, client, evaluator, createBlueprintRun, spend } = setUp({}, { answer: '{"open":false,"nextStage":"docs"}' });
    const task = await createBlueprintRun("task", SHOP);
    const stage = { name: "plan", gates: [{ name: "review", when: "Security matters" }] } as unknown as ResolvedBlueprintStage;
    const text = { task, taskPrompt: "Fix the security hole", stageOutputsSummary: "" };
    const edges = [{ stage: "docs", when: "Only documentation" }, { stage: "code", when: "A security problem" }];
    const choose = async (by = evaluator) => [
      (await by.evaluateGates({ ...text, stage }))?.name,
      (await by.evaluateTransition({ ...text, stage, edges, gateAnswers: {} })).nextStage,
    ];
    expect(await choose()).toEqual([undefined, "docs"]);
    expect(await spend(0)).toBeCloseTo(2 * REPLY.costUsd, 10);
    expect(await choose(new LlmBlueprintEvaluator({ client, model: "unknown" }))).toEqual(["review", "code"]);
    await spend(50);
    expect(await choose()).toEqual(["review", "code"]);
    expect(provider.requests).toBe(2);
  });
});

test("a repo with many scorers stops at its task's limit", async () => {
  const { provider, createBlueprintRun, score, getUsage } = setUp({ maxTaskCostUsd: 2.5 });
  const task = await createBlueprintRun("task", SHOP);
  const scorers = Array.from({ length: 40 }, (_, i) => createScorer({ name: `Scorer ${i}` }));
  const { scores, missingScores } = await score(task, ...scorers);
  expect(scores).toHaveLength(provider.requests);
  expect(scores.length).toBeGreaterThan(5);
  expect(scores.length + missingScores.length).toBe(40);
  expect((await getUsage(task)).costUsd).toBeLessThanOrEqual(2.5);
  expect(missingScores.at(-1)!.reason).toBe("The model wasn't asked. The request could take its task over the limit.");
});

test("very long instructions aren't sent if they could pass a limit, and set nothing aside", async () => {
  const { provider, createBlueprintRun, score, getUsage, spend } = setUp({ maxDayCostUsd: 5 });
  const task = await createBlueprintRun("task", SHOP);
  const long = createScorer({ name: "Long", rubric: "Look closely. ".repeat(20_000) });
  const { scores, missingScores } = await score(task, long, createScorer());
  expect(missingScores).toMatchObject([
    { reason: "The model wasn't asked. The request could take the factory of Acme/Shop over its limit for the day." },
  ]);
  expect(scores).toHaveLength(1);
  expect(provider.requests).toBe(1);
  expect((await getUsage(task)).tokens).toBe(REPLY.tokens);
  expect(await spend(0)).toBeCloseTo(REPLY.costUsd, 10);
});

test.each([
  ["one task", 1],
  ["several tasks", 20],
])("requests of %s at once can't pass a limit together", async (_, taskCount) => {
  const { provider, judge, createBlueprintRun, spend } = setUp(taskCount === 1 ? { maxTaskCostUsd: 2 } : { maxDayCostUsd: 2 });
  const tasks = await Promise.all(Array.from({ length: taskCount }, (_, i) => createBlueprintRun(`task-${i}`, SHOP)));
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      judge.grade({
        requestedFor: { task: tasks[i % taskCount]! },
        scorer: createScorer(),
        taskPrompt: "Work",
        transcript: "",
        scopeLabel: "task",
      }),
    ),
  );
  const scored = results.filter((result) => "label" in result).length;
  expect(scored).toBe(provider.requests);
  // The highest estimate of each is over $0.50.
  expect(scored).toBeGreaterThan(0);
  expect(scored).toBeLessThan(4);
  expect(await spend(0)).toBeCloseTo(scored * REPLY.costUsd, 10);
});

test("a child run's score counts for the request that started it all", async () => {
  const { stateStore, usageLimits, scorerEngine } = setUp();
  const createRun = async (id: string, extra: Partial<RunRecord> = {}) => {
    const now = new Date().toISOString();
    await stateStore.createRun({
      id,
      workerName: "coder",
      runnerName: "default",
      harnessType: "mock",
      status: "succeeded",
      definitionSource: SHOP,
      createdAt: now,
      updatedAt: now,
      ...extra,
    } as RunRecord);
  };
  await createRun("parent");
  await createRun("child", { parentRunId: "parent" });
  await scorerEngine.scoreRun({ scorers: { quality: createScorer() } } as unknown as CompiledFactory, "child");
  expect(await stateStore.addServerModelUsage("parent", { tokens: 0, costUsd: 0 })).toMatchObject({ tokens: REPLY.tokens });
  const strict = new UsageLimits({ stateStore, budgets: { repos: { maxTaskTokens: REPLY.tokens } } });
  expect(await strict.findReachedLimit((await stateStore.getRun("child"))!)).toContain("reached its limit of 1,100 tokens");
  expect(await usageLimits.findReachedLimit((await stateStore.getRun("child"))!)).toBeUndefined();
});

test("the choice of a task's first stage counts for that task", async () => {
  const { dir, stateStore, evaluator, getUsage } = setUp({}, { answer: '{"nextStage":"docs"}' });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    evaluator,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { mock: new MockHarnessAdapter() },
  });
  const leaf = { scopePath: [], worker: "coder", kind: "leaf" };
  const factory = {
    name: "test",
    rootDir: dir,
    scorers: {},
    blueprint: {
      worker: "coder",
      start: [{ stage: "code", when: "Code" }, { stage: "docs", when: "Documentation" }],
      stages: {},
      stageIndex: { code: leaf, docs: leaf },
    },
  } as unknown as CompiledFactory;
  const task = await orchestrator.startTask(factory, { prompt: "Work", definitionSource: SHOP });
  expect(task.scopeStack[0]!.currentStage).toBe("docs");
  expect((await getUsage(task)).tokens).toBe(REPLY.tokens);
});
