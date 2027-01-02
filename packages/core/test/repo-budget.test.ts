import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { getRepoKey, type FactorySource, type TaskBudget } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  getSpendingDay,
  GitHubCodeForgeAdapter,
  ModelGateway,
  parseRepoBudget,
  parseRuntimeYaml,
  type CloudAgentRunEngineOptions,
} from "../src/index.ts";
import { allowRepoFactories } from "./allow-repo-factories.ts";
import { startFakeProvider } from "./fake-provider.ts";

const KEY = "fake-provider-key-0123456789";
const HOSTILE_AGENT = join(import.meta.dir, "hostile-agent.cjs");
const SHOP: FactorySource = { codeForge: "github", owner: "Acme", name: "Shop", branch: "main", commit: "abc" };
const OTHER: FactorySource = { ...SHOP, name: "other" };
/** What one reply of the fake provider uses. Its cost is far below a cent. */
const REPLY_TOKENS = 1050;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function setUp(budgets: CloudAgentRunEngineOptions["budgets"] = {}, extraSecrets: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "repo-budget-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const provider = startFakeProvider(KEY);
  cleanups.push(() => provider.stop());
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const secrets = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: provider.url, ...extraSecrets };
  const factory = {
    name: "test",
    rootDir: dir,
    workers: {
      coder: {
        name: "coder",
        role: "implementer",
        prompt: "You write code.",
        execution: {
          kind: "harness",
          harness: { type: "claude-code", model: "claude-sonnet-5-5", auth: { source: "secret" } },
        },
        runner: "default",
        secrets: Object.keys(secrets),
        mcpServers: {},
        requiredRepos: [],
        skills: [],
        hooks: [],
        networkPolicy: null,
        spawnableBy: [],
      },
    },
    runners: {
      default: {
        name: "default",
        os: "linux",
        linux: { dockerImage: "unused" },
        instanceShape: { vcpus: 1, memoryGb: 1 },
        capabilities: { computerUse: false },
        setupCommands: [],
        runnerHash: "repo-budget",
      },
    },
    scorers: {},
  } as unknown as CompiledFactory;
  const adapters = {
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: secrets }),
    codeForges: {
      github: new GitHubCodeForgeAdapter({
        webBaseUrl: pathToFileURL(dir).href,
        secretProvider: new EnvSecretProvider({ env: {} }),
      }),
    },
    repoFactories: allowRepoFactories(dir, { secrets, repos: [SHOP, OTHER] }),
    factory,
    harnesses: { "claude-code": new ClaudeCodeHarnessAdapter({ binary: HOSTILE_AGENT }) },
    budgets,
  };
  const engine = new CloudAgentRunEngine(adapters);
  const start = async (prompt: string, definitionSource?: FactorySource, extra: { blueprintRunId?: string; parentRunId?: string } = {}) => {
    const { run } = await engine.enqueueRun({ prompt, worker: "coder", definitionSource, ...extra }, { deferWake: true });
    return engine.executeRun(run.id);
  };
  const createBlueprintRun = async (id: string, definitionSource: FactorySource, budget?: TaskBudget) => {
    const now = new Date().toISOString();
    await stateStore.saveSnapshot({ id: `${id}-snapshot`, factoryName: "test", compiledIr: factory, createdAt: now });
    await stateStore.createBlueprintRun({
      id,
      snapshotId: `${id}-snapshot`,
      triggerSource: "test",
      prompt: "Work",
      status: "running",
      scopeStack: [],
      definitionSource,
      budget,
      createdAt: now,
      updatedAt: now,
    });
  };
  const spend = (source: FactorySource, usd: number) => stateStore.addRepoSpending(getRepoKey(source), getSpendingDay(), usd);
  return { dir, engine, adapters, provider, stateStore, start, createBlueprintRun, spend };
}

describe("a task of a repo's factory", () => {
  test("is stopped at its limit while the agent works, and starts nothing more", async () => {
    const { engine, provider, start, createBlueprintRun } = setUp({ repos: { maxTaskTokens: 2 * REPLY_TOKENS } });
    await createBlueprintRun("task", SHOP);
    const run = await start("ask one; ask two; ask three", SHOP, { blueprintRunId: "task" });
    expect(run).toMatchObject({ status: "failed", errorCode: "TASK_LIMIT_REACHED" });
    expect(run.errorMessage).toContain("reached its limit of 2,100 tokens");
    expect(provider.requests).toHaveLength(2);

    await engine.submitFollowUp(run.id, { content: "ask four" }, { deferWake: true });
    expect(await engine.executeRun(run.id)).toMatchObject({ status: "failed", errorCode: "TASK_LIMIT_REACHED" });
    expect((await start("ask five", SHOP, { blueprintRunId: "task" })).status).toBe("failed");
    expect(provider.requests).toHaveLength(2);
  });

  test("counts its child runs, with or without a task", async () => {
    const { provider, start } = setUp({ repos: { maxTaskTokens: 2 * REPLY_TOKENS } });
    const parent = await start("ask one", SHOP);
    expect(parent.status).toBe("succeeded");
    const child = await start("ask two; ask three", SHOP, { parentRunId: parent.id });
    expect(child).toMatchObject({ status: "failed", errorCode: "TASK_LIMIT_REACHED" });
    expect(provider.requests).toHaveLength(2);
  });

  // Both stages change the same line, so an agent has to merge their work.
  test.each([
    ["counts stages that run at the same time and the agent that merges them", 4, 3, "completed"],
    ["stops the agent that merges their work", 3, 3, "failed"],
    ["starts no merge once those stages have used it up", 2, 2, "failed"],
  ])("%s", async (_, maxReplies, replies, status) => {
    const { dir, engine, adapters, provider, stateStore, spend } = setUp({ repos: { maxTaskTokens: maxReplies * REPLY_TOKENS } });
    const folder = join(dir, SHOP.owner, `${SHOP.name}.git`);
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=a", "-c", "user.email=a@b.c", "-C", folder, ...args]);
    mkdirSync(folder, { recursive: true });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const stage = (name: string, next: string): ResolvedBlueprintStage => ({
      kind: "leaf",
      name,
      worker: "coder",
      prompt: `echo ${name} > work.txt`,
      gates: [],
      to: [{ stage: next }],
    });
    const factory: CompiledFactory = {
      ...adapters.factory,
      blueprint: {
        worker: "coder",
        start: [{ stage: "api" }],
        stages: { api: stage("api", "page"), page: stage("page", "end") },
        parallel: [["api", "page"]],
        stageIndex: {
          api: { scopePath: [], worker: "coder", kind: "leaf" },
          page: { scopePath: [], worker: "coder", kind: "leaf" },
        },
      },
    };

    const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine: engine });
    const started = await orchestrator.startTask(factory, {
      // Every agent runs this line, whatever else it's asked.
      prompt: "Work\nask one",
      definitionSource: SHOP,
      repo: { codeForge: SHOP.codeForge, owner: SHOP.owner, name: SHOP.name },
    });
    const { task } = await orchestrator.runUntilBlocked(started.id);

    expect(task).toMatchObject({ status });
    expect(provider.requests).toHaveLength(replies);
    const { usage } = await engine.usageLimits.getTaskUsage(task);
    expect(usage.tokens).toBe(replies * REPLY_TOKENS);
    expect(await spend(SHOP, 0)).toBeCloseTo(usage.costUsd, 10);
    const runs = await stateStore.listRunsForBlueprintRun(task.id);
    expect(runs.filter(({ errorCode }) => errorCode === "TASK_LIMIT_REACHED").length > 0).toBe(status === "failed");
  });

  test("can get a lower limit from its request, but no higher one", async () => {
    const { engine, stateStore, createBlueprintRun } = setUp({ repos: { maxTaskTokens: 5_000 } });
    const limits = [];
    for (const maxTaskTokens of [undefined, 0, 9_000, 3_000]) {
      const id = `task-${maxTaskTokens}`;
      await createBlueprintRun(id, SHOP, { maxTaskTokens });
      limits.push((await engine.usageLimits.getTaskUsage((await stateStore.getBlueprintRun(id))!)).limit);
    }
    expect(limits).toEqual([5_000, 5_000, 5_000, 3_000].map((maxTaskTokens) => ({ maxTaskTokens, maxTaskCostUsd: 20 })));
  });

  test("a saved Blueprint default does not cap standalone runs or Manager workspaces", async () => {
    const { stateStore, engine, start, spend } = setUp();
    await stateStore.saveBudgetSettings({
      expectedVersion: null,
      overrides: { blueprintRun: { maxTaskTokens: 1 }, repos: { maxDayCostUsd: 3 } },
      updatedAt: new Date().toISOString(),
    });
    expect(await engine.usageLimits.resolveStandaloneLimit()).toEqual({});
    expect((await start("ask one", SHOP)).status).toBe("succeeded");
    await spend(SHOP, 3);
    expect(await engine.usageLimits.findReachedDayLimit(SHOP)).toContain("midnight UTC");
    expect(await engine.usageLimits.findReachedDayLimit(OTHER)).toBeUndefined();
  });

  test("applies live repo ceilings and enforces them on retry", async () => {
    const { adapters, engine, stateStore, start, createBlueprintRun } = setUp();
    // Save a repo ceiling after the engine and UsageLimits were constructed.
    const saved = await stateStore.saveBudgetSettings({
      expectedVersion: null,
      overrides: { repos: { maxTaskTokens: 2 * REPLY_TOKENS } },
      updatedAt: new Date().toISOString(),
      updatedBy: "ada",
    });
    expect(saved?.version).toBe(1);
    await createBlueprintRun("task", SHOP, { maxTaskTokens: 9_000 });
    const run = await start("ask one; ask two; ask three", SHOP, { blueprintRunId: "task" });
    expect(run).toMatchObject({ status: "failed", errorCode: "TASK_LIMIT_REACHED" });
    expect(run.errorMessage).toContain("reached its limit of 2,100 tokens");

    // Retrying with a larger request budget cannot bypass the saved repo ceiling.
    await stateStore.updateBlueprintRun("task", { status: "failed" });
    const retry = new BlueprintOrchestrator(adapters).retryBlueprintRun("task", {
      budget: { maxTaskTokens: 100_000 },
    });
    await expect(retry).rejects.toThrow(/reached its limit of 2,100 tokens/);

    // Reset the saved ceiling: a new task uses the built-in default again.
    await stateStore.saveBudgetSettings({
      expectedVersion: 1,
      overrides: {},
      updatedAt: new Date().toISOString(),
      updatedBy: "ada",
    });
    await createBlueprintRun("task-2", SHOP);
    expect((await stateStore.getBlueprintRun("task-2"))!.budget).toBeUndefined();
    expect((await engine.usageLimits.getTaskUsage((await stateStore.getBlueprintRun("task-2"))!)).limit).toEqual({
      maxTaskTokens: 10_000_000,
      maxTaskCostUsd: 20,
    });
  });

  test("doesn't tell people to raise a limit they can't raise", async () => {
    const { adapters, stateStore, createBlueprintRun, spend } = setUp();
    await createBlueprintRun("task", SHOP);
    await stateStore.updateBlueprintRun("task", { status: "failed" });
    await spend(SHOP, 50);
    const retry = new BlueprintOrchestrator(adapters).retryBlueprintRun("task", { budget: { maxTaskCostUsd: 1_000 } });
    await expect(retry).rejects.toThrow(/^The factory of Acme\/Shop reached its limit of \$50\.00 a day.* starts again\.$/);
  });
});

describe("a repo's limit for the day", () => {
  test("stops its runs, and only its own", async () => {
    const { provider, start, spend } = setUp({ repos: { maxDayCostUsd: 5 } });
    await spend(SHOP, 4.9999);
    const run = await start("ask one; ask two; ask three", SHOP);
    expect(run).toMatchObject({ status: "failed", errorCode: "TASK_LIMIT_REACHED" });
    expect(run.errorMessage).toContain("The factory of Acme/Shop reached its limit of $5.00 a day");
    expect(provider.requests).toHaveLength(1);

    expect((await start("ask four", { ...SHOP, owner: "ACME", branch: "next" })).errorMessage).toContain("didn't start");
    expect(provider.requests).toHaveLength(1);

    // The same factory files in another repo, and the server's own factory.
    expect((await start("ask five", OTHER)).status).toBe("succeeded");
    expect((await start("ask six")).status).toBe("succeeded");
    expect(await spend(OTHER, 0)).toBeGreaterThan(0);
  });
});

describe("a repo's factory is refused", () => {
  test("when its agent would call the model itself", async () => {
    const { start } = setUp({}, { CLAUDE_CODE_OAUTH_TOKEN: "fake-login" });
    const run = await start("ask one", SHOP);
    expect(run.status).toBe("failed");
    expect(run.errorMessage).toContain("because Claude Code signs in with a Claude subscription.");
    expect(run.usage).toBeUndefined();
  });

  test("when nobody knows what its model costs", async () => {
    const { provider, start } = setUp({}, { FAKE_MODEL: "claude-unknown" });
    expect(await start("ask one; ask two", SHOP)).toMatchObject({ status: "failed", errorCode: "MODEL_PRICE_UNKNOWN" });
    expect(provider.requests).toHaveLength(1);
    expect((await start("ask one; ask two")).status).toBe("succeeded");
  });
});

test("requests of a repo's factory leave out what isn't counted, five at a time", async () => {
  const provider = startFakeProvider(KEY);
  const gateway = new ModelGateway();
  const session = gateway.open(async () => {}, { isStrict: true });
  cleanups.push(() => session.close(), () => provider.stop());
  session.setRoutes([{ route: { id: "main", api: "openai", keyName: "KEY", upstream: provider.url }, key: KEY }]);
  let open = 0;
  let most = 0;
  provider.onRequest = async () => {
    most = Math.max(most, ++open);
    await Bun.sleep(30);
    open--;
    return undefined;
  };
  const send = () =>
    fetch(`${session.url}main/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${session.token}` },
      body: JSON.stringify({
        model: "gpt-5.5",
        service_tier: "priority",
        tools: [{ type: "function", name: "shell" }, { type: "image_generation" }, { type: "code_interpreter" }],
      }),
    });
  const replies = await Promise.all(Array.from({ length: 12 }, send));
  expect(replies.map(({ status }) => status)).toEqual(Array(12).fill(200));
  expect(most).toBe(5);
  expect(provider.requests[0]!.body).toEqual({ model: "gpt-5.5", tools: [{ type: "function", name: "shell" }] });
});

describe("budgets.repos in runtime.yaml", () => {
  const read = (budgets: string) =>
    parseRuntimeYaml(
      `state: { provider: sqlite }\nartifacts: { provider: local-fs }\nsecrets: { provider: env }\nsandbox: { provider: docker }\nbudgets: ${budgets}`,
    ).budgets?.repos;

  test("is read, and empty limits are left to the defaults", () => {
    expect(read('{ repos: { maxDayCostUsd: "80", maxTaskTokens: "" } }')).toEqual({ maxDayCostUsd: 80 });
  });

  test("fails when it's misspelt or no limit at all", () => {
    expect(() => read("{ repos: { maxDailyCostUsd: 5 } }")).toThrow("unknown setting: 'budgets.repos.maxDailyCostUsd'");
    for (const maxDayCostUsd of [0, -1, "two"]) {
      expect(() => parseRepoBudget({ maxDayCostUsd })).toThrow("must be a number above 0");
    }
  });
});
