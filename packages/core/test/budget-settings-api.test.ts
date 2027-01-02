import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  createControlPlaneHandler,
  type ControlPlaneAuthConfig,
  type DeploymentBudgets,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const ADMIN = { authorization: "Bearer sk-budget-admin", "content-type": "application/json" };
const MEMBER = { authorization: "Bearer sk-budget-member", "content-type": "application/json" };
const VIEWER = { authorization: "Bearer sk-budget-viewer", "content-type": "application/json" };
const SCOPED_OWNER = { authorization: "Bearer sk-budget-scoped-owner", "content-type": "application/json" };

const AUTH: ControlPlaneAuthConfig = {
  enabled: true,
  sessionSecret: "budget-settings-api-test-secret",
  apiKeys: [
    { key: "sk-budget-admin", user: "ada", role: "admin" },
    { key: "sk-budget-member", user: "omar", role: "member" },
    { key: "sk-budget-viewer", user: "vera", role: "viewer" },
    { key: "sk-budget-scoped-owner", user: "olga", role: "owner", factories: ["ws-budget"] },
  ],
};

// biome-ignore lint/suspicious/noExplicitAny: tests inspect JSON payloads loosely.
type Json = any;

async function readJson(res: Response): Promise<Json> {
  return (await res.json()) as Json;
}

function fieldOf(payload: Json, section: "agentRun" | "blueprintRun" | "repos", key: string): Json {
  const found = payload.sections[section].find((field: { key: string }) => field.key === key);
  if (!found) throw new Error(`Missing field ${section}.${key}`);
  return found;
}

function createServer(budgets: DeploymentBudgets = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-budget-settings-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: {} });
  const adapters = {
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider(),
    harnesses: { mock: new MockHarnessAdapter() },
    secretProvider,
  };
  const runEngine = new CloudAgentRunEngine({ ...adapters, factory: compiled.factory, budgets });
  const orchestrator = new BlueprintOrchestrator({ ...adapters, runEngine });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    auth: AUTH,
    runEngine,
  });
  return { handler, stateStore };
}

type Handler = (req: Request) => Promise<Response>;

function request(
  handler: Handler,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  const headers = opts.headers ?? ADMIN;
  return handler(
    new Request(`http://localhost${path}`, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    }),
  );
}

describe("budget settings API access controls", () => {
  const routes: Array<{ method: string; path: string; body?: unknown }> = [
    { method: "GET", path: "/api/v1/settings/budgets" },
    {
      method: "PUT",
      path: "/api/v1/settings/budgets",
      body: { expectedVersion: 0, agentRun: { maxRunTokens: 1000 } },
    },
    { method: "DELETE", path: "/api/v1/settings/budgets?expectedVersion=0" },
  ];

  test("anonymous gets 401 and ordinary or Factory-scoped keys get 403", async () => {
    const { handler, stateStore } = createServer();
    for (const route of routes) {
      const anon = await request(handler, route.path, {
        method: route.method,
        headers: { "content-type": "application/json" },
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      expect(anon.status, `${route.method} ${route.path} anon`).toBe(401);
      for (const headers of [MEMBER, VIEWER, SCOPED_OWNER]) {
        const res = await request(handler, route.path, {
          method: route.method,
          headers,
          ...(route.body === undefined ? {} : { body: route.body }),
        });
        expect(res.status, `${route.method} ${route.path} ${headers.authorization}`).toBe(403);
        const body = await readJson(res);
        expect(body.code).toBe("FORBIDDEN_ROLE");
      }
    }
    expect(await stateStore.getBudgetSettings()).toBeNull();
  });
});

describe("GET /api/v1/settings/budgets", () => {
  test("shows built-in repo defaults as inherited and unset run defaults as disabled", async () => {
    const { handler } = createServer();
    const res = await request(handler, "/api/v1/settings/budgets");
    expect(res.status).toBe(200);
    const payload = await readJson(res);
    expect(payload).toMatchObject({ version: 0, updatedAt: null, updatedBy: null });

    const repoTaskTokens = fieldOf(payload, "repos", "maxTaskTokens");
    expect(repoTaskTokens).toMatchObject({
      unit: "tokens",
      deployment: null,
      saved: null,
      defaultValue: 10_000_000,
      effective: 10_000_000,
      source: "default",
      locked: false,
    });
    expect(fieldOf(payload, "repos", "maxTaskCostUsd")).toMatchObject({ effective: 20, source: "default" });
    expect(fieldOf(payload, "repos", "maxDayCostUsd")).toMatchObject({ effective: 50, source: "default" });
    expect(fieldOf(payload, "agentRun", "maxRunTokens")).toMatchObject({
      effective: null,
      source: "unset",
      locked: false,
    });
    expect(fieldOf(payload, "blueprintRun", "maxTaskTokens")).toMatchObject({ effective: null, source: "unset" });
  });

  test("marks explicit deployment ceilings as locked and authoritative", async () => {
    const { handler } = createServer({
      maxRunTokens: 500_000,
      maxTaskCostUsd: 12.5,
      repos: { maxTaskTokens: 1_000_000, maxDayCostUsd: 75 },
    });
    const payload = await readJson(await request(handler, "/api/v1/settings/budgets"));
    expect(fieldOf(payload, "agentRun", "maxRunTokens")).toMatchObject({
      deployment: 500_000,
      effective: 500_000,
      source: "deployment",
      locked: true,
    });
    expect(fieldOf(payload, "blueprintRun", "maxTaskCostUsd")).toMatchObject({
      deployment: 12.5,
      effective: 12.5,
      source: "deployment",
      locked: true,
    });
    expect(fieldOf(payload, "repos", "maxTaskTokens")).toMatchObject({
      deployment: 1_000_000,
      effective: 1_000_000,
      source: "deployment",
      locked: true,
    });
    expect(fieldOf(payload, "repos", "maxTaskCostUsd")).toMatchObject({
      deployment: null,
      defaultValue: 20,
      effective: 20,
      source: "default",
      locked: false,
    });
    expect(fieldOf(payload, "repos", "maxDayCostUsd")).toMatchObject({
      deployment: 75,
      effective: 75,
      source: "deployment",
      locked: true,
    });
  });
});

describe("PUT /api/v1/settings/budgets", () => {
  test("validates unknown fields, invalid values, versions and locked deployment fields", async () => {
    const { handler } = createServer({ maxTaskTokens: 1_000_000 });
    const save = (body: unknown, headers = ADMIN) =>
      request(handler, "/api/v1/settings/budgets", { method: "PUT", headers, body });

    expect((await save({ agentRun: { maxRunTokens: 5 } })).status).toBe(400);
    const unknownTop = await save({ expectedVersion: 0, unknown: 1 });
    expect(unknownTop.status).toBe(400);
    expect((await readJson(unknownTop)).code).toBe("INVALID_BUDGET_SETTINGS");

    const unknownNested = await save({ expectedVersion: 0, repos: { maxDailyCostUsd: 5 } });
    expect(unknownNested.status).toBe(400);
    expect((await readJson(unknownNested)).error).toContain("Unknown field 'repos.maxDailyCostUsd'");

    for (const bad of [
      { expectedVersion: null, repos: { maxDayCostUsd: 5 } },
      { expectedVersion: 0 },
      { expectedVersion: 0, agentRun: [] },
      { expectedVersion: 0, agentRun: { maxRunTokens: 0 } },
      { expectedVersion: 0, agentRun: { maxRunTokens: -5 } },
      { expectedVersion: 0, agentRun: { maxRunTokens: 1.5 } },
      { expectedVersion: 0, repos: { maxDayCostUsd: "50" } },
      { expectedVersion: 0, repos: { maxDayCostUsd: null, extra: 1 } },
    ]) {
      const res = await save(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await readJson(res)).code).toBe("INVALID_BUDGET_SETTINGS");
    }

    const locked = await save({ expectedVersion: 0, blueprintRun: { maxTaskTokens: 500_000 } });
    expect(locked.status).toBe(400);
    expect(await readJson(locked)).toMatchObject({ code: "BUDGET_FIELD_LOCKED" });

    const clearedLocked = await save({ expectedVersion: 0, blueprintRun: { maxTaskTokens: null } });
    expect(clearedLocked.status).toBe(200);
    expect(fieldOf(await readJson(clearedLocked), "blueprintRun", "maxTaskTokens")).toMatchObject({
      deployment: 1_000_000,
      effective: 1_000_000,
      source: "deployment",
      locked: true,
    });
  });

  test("persists saves, rejects stale versions without overwriting, resets a field and resets all", async () => {
    const { handler, stateStore } = createServer();
    const put = (body: unknown) =>
      request(handler, "/api/v1/settings/budgets", { method: "PUT", body });

    const saved = await put({
      expectedVersion: 0,
      agentRun: { maxRunTokens: 2_000_000, maxRunCostUsd: 8.5 },
      blueprintRun: { maxTaskTokens: 9_000_000, maxTaskCostUsd: 15 },
      repos: { maxTaskTokens: 7_000_000, maxTaskCostUsd: 12, maxDayCostUsd: 25 },
    });
    expect(saved.status).toBe(200);
    const payload = await readJson(saved);
    expect(payload).toMatchObject({ version: 1, updatedBy: "ada" });
    expect(fieldOf(payload, "agentRun", "maxRunTokens")).toMatchObject({
      saved: 2_000_000,
      effective: 2_000_000,
      source: "saved",
    });
    expect(fieldOf(payload, "repos", "maxDayCostUsd")).toMatchObject({
      saved: 25,
      effective: 25,
      source: "saved",
      defaultValue: 50,
    });
    expect((await stateStore.getBudgetSettings())?.version).toBe(1);

    // A second admin with a stale version cannot silently overwrite the first save.
    const stale = await put({ expectedVersion: 0, agentRun: { maxRunTokens: 5_000_000 } });
    expect(stale.status).toBe(409);
    expect(await readJson(stale)).toMatchObject({ code: "BUDGET_SETTINGS_CONFLICT" });
    const afterStale = await readJson(await request(handler, "/api/v1/settings/budgets"));
    expect(fieldOf(afterStale, "agentRun", "maxRunTokens")).toMatchObject({
      saved: 2_000_000,
      effective: 2_000_000,
    });

    // Clear one saved field with null.
    const cleared = await put({ expectedVersion: 1, agentRun: { maxRunCostUsd: null } });
    expect(cleared.status).toBe(200);
    const afterClear = await readJson(cleared);
    expect(afterClear.version).toBe(2);
    expect(fieldOf(afterClear, "agentRun", "maxRunCostUsd")).toMatchObject({
      saved: null,
      effective: null,
      source: "unset",
    });
    expect(fieldOf(afterClear, "agentRun", "maxRunTokens")).toMatchObject({ saved: 2_000_000 });

    // Reset requires a matching expectedVersion.
    const missingVersion = await request(handler, "/api/v1/settings/budgets", { method: "DELETE" });
    expect(missingVersion.status).toBe(400);
    for (const query of ["expectedVersion=2&unknown=1", "expectedVersion=2&expectedVersion=1", "expectedVersion=1.5"]) {
      const invalid = await request(handler, "/api/v1/settings/budgets?" + query, { method: "DELETE" });
      expect(invalid.status).toBe(400);
    }
    const staleReset = await request(handler, "/api/v1/settings/budgets?expectedVersion=1", {
      method: "DELETE",
    });
    expect(staleReset.status).toBe(409);

    const reset = await request(handler, "/api/v1/settings/budgets?expectedVersion=2", {
      method: "DELETE",
    });
    expect(reset.status).toBe(200);
    const afterReset = await readJson(reset);
    expect(afterReset.version).toBe(3);
    expect(fieldOf(afterReset, "agentRun", "maxRunTokens")).toMatchObject({
      saved: null,
      effective: null,
      source: "unset",
    });
    expect(fieldOf(afterReset, "blueprintRun", "maxTaskTokens")).toMatchObject({
      saved: null,
      effective: null,
      source: "unset",
    });
    for (const [key, value] of [
      ["maxTaskTokens", 10_000_000],
      ["maxTaskCostUsd", 20],
      ["maxDayCostUsd", 50],
    ] as const) {
      expect(fieldOf(afterReset, "repos", key)).toMatchObject({
        saved: null,
        effective: value,
        source: "default",
      });
    }
  });

  test("records redacted audit events for saves and resets", async () => {
    const { handler } = createServer();
    const saved = await request(handler, "/api/v1/settings/budgets", {
      method: "PUT",
      body: { expectedVersion: 0, repos: { maxDayCostUsd: 25 } },
    });
    expect(saved.status).toBe(200);
    const reset = await request(handler, "/api/v1/settings/budgets?expectedVersion=1", {
      method: "DELETE",
    });
    expect(reset.status).toBe(200);

    const auditRes = await request(handler, "/api/v1/admin/audit?action=budget.settings_updated");
    expect(auditRes.status).toBe(200);
    const updated = await readJson(auditRes);
    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]).toMatchObject({
      action: "budget.settings_updated",
      targetType: "server_budget",
      targetId: "default",
      actorName: "ada",
    });
    expect(updated.events[0].metadata).toMatchObject({
      actor: "ada",
      version: 1,
      overrides: { repos: { maxDayCostUsd: 25 } },
    });

    const resetEvents = await readJson(
      await request(handler, "/api/v1/admin/audit?action=budget.settings_reset"),
    );
    expect(resetEvents.events).toHaveLength(1);
    expect(resetEvents.events[0].metadata).toMatchObject({ actor: "ada", version: 2 });
  });
});
