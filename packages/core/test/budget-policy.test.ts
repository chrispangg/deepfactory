import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { CompiledFactory } from "@deepagentsdk/factory-spec";
import {
  BudgetPolicy,
  CloudAgentRunEngine,
  limitRepoTask,
  parseBudgetSettingsInput,
  repoBudgetFromPolicy,
  resolveEffectiveBudgetPolicy,
  resolveRunBudgetWithPolicy,
  resolveTaskLimitWithPolicy,
} from "../src/index.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("effective budget policy precedence", () => {
  test("deployment ceilings win over saved overrides and lock the field", () => {
    const policy = resolveEffectiveBudgetPolicy(
      {
        maxRunTokens: 500,
        maxTaskCostUsd: 10,
        repos: { maxTaskTokens: 1_000_000, maxDayCostUsd: 80 },
      },
      {
        agentRun: { maxRunTokens: 100, maxRunCostUsd: 2 },
        blueprintRun: { maxTaskTokens: 3_000_000, maxTaskCostUsd: 5 },
        repos: { maxTaskTokens: 4_000_000, maxTaskCostUsd: 12, maxDayCostUsd: 40 },
      },
    );
    expect(policy.agentRun.maxRunTokens).toMatchObject({
      effective: 500,
      saved: 100,
      source: "deployment",
      locked: true,
    });
    expect(policy.agentRun.maxRunCostUsd).toMatchObject({
      effective: 2,
      source: "saved",
      locked: false,
    });
    expect(policy.blueprintRun.maxTaskTokens).toMatchObject({
      effective: 3_000_000,
      source: "saved",
    });
    expect(policy.blueprintRun.maxTaskCostUsd).toMatchObject({
      effective: 10,
      source: "deployment",
      locked: true,
    });
    expect(policy.repos.maxTaskTokens).toMatchObject({
      effective: 1_000_000,
      source: "deployment",
      locked: true,
    });
    expect(policy.repos.maxTaskCostUsd).toMatchObject({
      effective: 12,
      defaultValue: 20,
      source: "saved",
    });
    expect(policy.repos.maxDayCostUsd).toMatchObject({
      effective: 80,
      source: "deployment",
      locked: true,
    });
  });

  test("repo fields fall back to built-in 10M / $20 / $50 ceilings", () => {
    const policy = resolveEffectiveBudgetPolicy();
    expect(repoBudgetFromPolicy(policy)).toEqual({
      maxTaskTokens: 10_000_000,
      maxTaskCostUsd: 20,
      maxDayCostUsd: 50,
    });
  });

  test("run and task overrides still work within deployment ceilings", () => {
    const noCeiling = resolveEffectiveBudgetPolicy(
      {},
      {
        agentRun: { maxRunTokens: 1_000, maxRunCostUsd: 5 },
        blueprintRun: { maxTaskTokens: 2_000, maxTaskCostUsd: 8 },
      },
    );
    expect(resolveRunBudgetWithPolicy(noCeiling)).toEqual({
      maxRunTokens: 1_000,
      maxRunCostUsd: 5,
    });
    expect(resolveRunBudgetWithPolicy(noCeiling, { maxRunTokens: 300 })).toEqual({
      maxRunTokens: 300,
      maxRunCostUsd: 5,
    });
    // Existing contract: a request override of 0 disables a default.
    expect(resolveRunBudgetWithPolicy(noCeiling, { maxRunTokens: 0, maxRunCostUsd: 0 })).toBeUndefined();
    expect(resolveTaskLimitWithPolicy(noCeiling, { maxTaskTokens: 500 })).toEqual({
      maxTaskTokens: 500,
      maxTaskCostUsd: 8,
    });
    expect(resolveTaskLimitWithPolicy(noCeiling, { maxTaskTokens: 0 })).toEqual({
      maxTaskCostUsd: 8,
    });

    const locked = resolveEffectiveBudgetPolicy(
      { maxRunTokens: 1_000, maxTaskTokens: 2_000 },
      { agentRun: { maxRunTokens: 100 }, blueprintRun: { maxTaskTokens: 100 } },
    );
    expect(resolveRunBudgetWithPolicy(locked, { maxRunTokens: 5_000 })).toEqual({
      maxRunTokens: 1_000,
    });
    expect(resolveRunBudgetWithPolicy(locked, { maxRunTokens: 0 })).toEqual({
      maxRunTokens: 1_000,
    });
    expect(resolveTaskLimitWithPolicy(locked, { maxTaskTokens: 10_000 })).toEqual({
      maxTaskTokens: 2_000,
    });
    expect(resolveTaskLimitWithPolicy(locked, { maxTaskTokens: 1_500 })).toEqual({
      maxTaskTokens: 1_500,
    });
  });

  test("repo ceilings always cap a task limit", () => {
    const policy = resolveEffectiveBudgetPolicy({ repos: { maxTaskTokens: 1_000, maxTaskCostUsd: 2 } });
    const taskLimit = resolveTaskLimitWithPolicy(policy, { maxTaskTokens: 5_000, maxTaskCostUsd: 9 });
    expect(limitRepoTask(taskLimit, repoBudgetFromPolicy(policy))).toEqual({
      maxTaskTokens: 1_000,
      maxTaskCostUsd: 2,
    });
  });

  test("settings input parser enforces expectedVersion and rejects unknown keys", () => {
    const current = {
      version: 2,
      updatedAt: "2026-01-01T00:00:00.000Z",
      agentRun: { maxRunTokens: 500 },
    };
    const conflict = parseBudgetSettingsInput(
      { expectedVersion: 1, agentRun: { maxRunTokens: 600 } },
      current,
    );
    expect(conflict).toMatchObject({ ok: false, status: 409, code: "BUDGET_SETTINGS_CONFLICT" });
    const ok = parseBudgetSettingsInput(
      { expectedVersion: 2, agentRun: { maxRunTokens: 600 }, repos: { maxDayCostUsd: 40 } },
      current,
    );
    expect(ok).toEqual({
      ok: true,
      expectedVersion: 2,
      overrides: {
        agentRun: { maxRunTokens: 600 },
        repos: { maxDayCostUsd: 40 },
      },
    });
  });
});

function setUpEngine(budgets: ConstructorParameters<typeof CloudAgentRunEngine>[0]["budgets"] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "budget-policy-engine-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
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
          harness: { type: "mock", model: "mock-model", auth: { source: "secret" } },
        },
        runner: "default",
        secrets: [],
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
        runnerHash: "budget-policy",
      },
    },
    scorers: {},
  } as unknown as CompiledFactory;
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const engine = new CloudAgentRunEngine({
    stateStore,
    artifactStore,
    factory,
    sandboxProvider: new LocalSandboxProvider(),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { mock: new MockHarnessAdapter() },
    budgets,
  });
  const start = async (budget?: { maxRunTokens: number }) => {
    const { run } = await engine.enqueueRun(
      { prompt: "do one turn", worker: "coder", budget },
      { deferWake: true },
    );
    return engine.executeRun(run.id);
  };
  return { engine, stateStore, start, dbPath: join(dir, "state.db") };
}

describe("saved budget settings apply to new runs without restarting", () => {
  test("an existing worker observes a new token default, a request override and a reset", async () => {
    const { engine, stateStore, start, dbPath } = setUpEngine();
    const first = await start();
    expect(first.status).toBe("succeeded");
    expect((first.usage?.inputTokens ?? 0) + (first.usage?.outputTokens ?? 0)).toBe(140);

    const queued = await engine.enqueueRun(
      { prompt: "queued before a settings change", worker: "coder" },
      { deferWake: true },
    );
    // A separate connection represents the admin server. Close it before the worker reads.
    const server = new SqliteStateStore(dbPath);
    await server.saveBudgetSettings({
      expectedVersion: null,
      overrides: { agentRun: { maxRunTokens: 50 } },
      updatedAt: new Date().toISOString(),
      updatedBy: "ada",
    });
    server.close();
    const stopped = await engine.executeRun(queued.run.id);
    expect(stopped).toMatchObject({ status: "failed", errorCode: "BUDGET_EXCEEDED" });
    expect(stopped.errorMessage).toContain("Run token budget exceeded: 140 tokens > limit 50.");

    expect((await start({ maxRunTokens: 200 })).status).toBe("succeeded");

    // Reset the default without restarting the worker.
    await stateStore.saveBudgetSettings({
      expectedVersion: 1,
      overrides: {},
      updatedAt: new Date().toISOString(),
      updatedBy: "ada",
    });
    const next = await start();
    expect(next.status).toBe("succeeded");
  });

  test("explicit deployment ceilings stay authoritative over saved settings and request overrides", async () => {
    const { stateStore, start } = setUpEngine({ maxRunTokens: 60 });
    await stateStore.saveBudgetSettings({
      expectedVersion: null,
      overrides: { agentRun: { maxRunTokens: 500 } },
      updatedAt: new Date().toISOString(),
      updatedBy: "ada",
    });
    const stopped = await start({ maxRunTokens: 500 });
    expect(stopped).toMatchObject({ status: "failed", errorCode: "BUDGET_EXCEEDED" });
    expect(stopped.errorMessage).toContain("limit 60");

    const policy = await new BudgetPolicy({
      stateStore,
      deploymentBudgets: { maxRunTokens: 60 },
    }).getEffective();
    expect(policy.policy.agentRun.maxRunTokens).toMatchObject({
      effective: 60,
      source: "deployment",
      locked: true,
    });
  });
});
