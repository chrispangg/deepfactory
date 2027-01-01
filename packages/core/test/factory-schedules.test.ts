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
  ControlPlaneEventBus,
  createControlPlaneHandler,
  nextCronOccurrence,
  parseCronExpression,
} from "../src/index.ts";
import type { ControlPlaneAuthConfig } from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("cron helpers", () => {
  test("nextCronOccurrence finds the next UTC minute strictly after a timestamp", () => {
    expect(nextCronOccurrence("0 2 * * *", new Date("2026-12-31T01:59:59.000Z"))?.toISOString()).toBe(
      "2026-12-31T02:00:00.000Z",
    );
    expect(nextCronOccurrence("0 2 * * *", new Date("2026-12-31T02:00:00.000Z"))?.toISOString()).toBe(
      "2027-01-01T02:00:00.000Z",
    );
    expect(nextCronOccurrence("*/15 * * * *", new Date("2026-12-31T02:07:30.000Z"))?.toISOString()).toBe(
      "2026-12-31T02:15:00.000Z",
    );
    expect(nextCronOccurrence("0 9 * * 1", new Date("2026-12-31T00:00:00.000Z"))?.toISOString()).toBe(
      "2027-01-04T09:00:00.000Z",
    );
    expect(nextCronOccurrence("0 0 31 2 *", new Date("2026-12-31T00:00:00.000Z"))).toBeNull();
    expect(() => parseCronExpression("not a cron")).toThrow();
  });
});

async function buildServer(auth?: ControlPlaneAuthConfig) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-schedules-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
    auth,
    enableWorker: false,
  });
  const call = async (
    path: string,
    options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const response = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
        headers: {
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(options.headers ?? {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      }),
    );
    const text = await response.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, json };
  };
  return { handler, call, stateStore, dir };
}

const REPO = { codeForge: "github" as const, owner: "acme-eng", name: "storefront" };

describe("Factory Schedules API", () => {
  test("creates, lists, updates, pauses, triggers and deletes agent and blueprint cron jobs", async () => {
    const { call, stateStore } = await buildServer();
    const createdFactory = await call("/api/v1/factories", {
      body: { name: "Schedule Factory", repos: [REPO] },
    });
    expect(createdFactory.status).toBe(201);
    const factoryId = createdFactory.json.factory.id;

    const invalidCron = await call(`/api/v1/factories/${factoryId}/schedules`, {
      body: {
        name: "Bad cron",
        cron: "not-a-cron",
        kind: "agent",
        prompt: "Do something",
        repo: REPO,
        worker: "implementer",
      },
    });
    expect(invalidCron.status).toBe(400);

    const agentCreate = await call(`/api/v1/factories/${factoryId}/schedules`, {
      body: {
        name: "Nightly audit",
        description: "Audit the storefront",
        cron: "0 2 * * *",
        kind: "agent",
        prompt: "Audit docs links",
        repo: REPO,
        worker: "implementer",
      },
    });
    expect(agentCreate.status).toBe(201);
    const agentSchedule = agentCreate.json.schedule;
    expect(agentSchedule).toMatchObject({
      factoryId,
      name: "Nightly audit",
      cron: "0 2 * * *",
      enabled: true,
      kind: "agent",
      launch: { prompt: "Audit docs links", worker: "implementer" },
    });
    expect(agentSchedule.id).toStartWith("sched_");
    expect(agentSchedule.nextRunAt).toBeString();

    const blueprintCreate = await call(`/api/v1/factories/${factoryId}/schedules`, {
      body: {
        name: "Weekly release",
        cron: "0 9 * * 1",
        kind: "blueprint",
        prompt: "Prepare weekly release",
        startStage: "triage",
      },
    });
    expect(blueprintCreate.status).toBe(201);
    const blueprintSchedule = blueprintCreate.json.schedule;
    expect(blueprintSchedule.kind).toBe("blueprint");
    expect(blueprintSchedule.launch.startStage).toBe("triage");

    const listed = await call(`/api/v1/factories/${factoryId}/schedules`);
    expect(listed.status).toBe(200);
    expect(listed.json.schedules.map((s: { id: string }) => s.id)).toContain(agentSchedule.id);
    expect(listed.json.schedules).toHaveLength(2);

    const patched = await call(
      `/api/v1/factories/${factoryId}/schedules/${agentSchedule.id}`,
      {
        method: "PATCH",
        body: { enabled: false, cron: "*/15 * * * *", description: null },
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.json.schedule).toMatchObject({
      enabled: false,
      cron: "*/15 * * * *",
    });
    expect(patched.json.schedule.description).toBeUndefined();

    const manualBlueprint = await call(
      `/api/v1/factories/${factoryId}/schedules/${blueprintSchedule.id}/run`,
      { method: "POST" },
    );
    expect(manualBlueprint.status).toBe(202);
    expect(manualBlueprint.json.kind).toBe("blueprint");
    expect(manualBlueprint.json.run.id).toStartWith("task-");
    expect(manualBlueprint.json.schedule.lastRunId).toBe(manualBlueprint.json.run.id);
    expect(await stateStore.getBlueprintRun(manualBlueprint.json.run.id)).not.toBeNull();

    const manualAgent = await call(
      `/api/v1/factories/${factoryId}/schedules/${agentSchedule.id}/run`,
      { method: "POST" },
    );
    expect(manualAgent.status).toBe(202);
    expect(manualAgent.json.kind).toBe("agent");
    expect(manualAgent.json.run.id).toStartWith("run-");

    const deleted = await call(
      `/api/v1/factories/${factoryId}/schedules/${agentSchedule.id}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.json.deleted).toBe(true);
    expect((await call(`/api/v1/factories/${factoryId}/schedules`)).json.schedules).toHaveLength(1);
  });

  test("tickFactorySchedules fires a due schedule once per UTC minute and records its run", async () => {
    const { handler, call, stateStore } = await buildServer();
    const createdFactory = await call("/api/v1/factories", {
      body: { name: "Tick Factory", repos: [REPO] },
    });
    const factoryId = createdFactory.json.factory.id;
    const created = await call(`/api/v1/factories/${factoryId}/schedules`, {
      body: {
        name: "Morning blueprint",
        cron: "0 6 * * *",
        kind: "blueprint",
        prompt: "Run the morning blueprint",
        repo: REPO,
      },
    });
    expect(created.status).toBe(201);
    const scheduleId = created.json.schedule.id;
    const due = new Date("2026-12-31T06:00:00.000Z");
    expect(await handler.tickFactorySchedules(due)).toBe(1);
    expect(await handler.tickFactorySchedules(due)).toBe(0);
    expect(await handler.tickFactorySchedules(new Date("2026-12-31T06:01:00.000Z"))).toBe(0);

    const stored = await stateStore.getFactorySchedule(scheduleId);
    expect(stored?.lastRunAt).toBe(due.toISOString());
    expect(stored?.lastRunId).toStartWith("task-");
  });

  test("permissions: viewer/approver can read schedules but only owner/manager can change or run them", async () => {
    const auth: ControlPlaneAuthConfig = {
      enabled: true,
      sessionSecret: "schedules-api-test-secret",
      apiKeys: [
        { key: "sk-owner", user: "owner", role: "owner", factories: ["ws-sched-auth"] },
        { key: "sk-manager", user: "manager", role: "manager", factories: ["ws-sched-auth"] },
        { key: "sk-viewer", user: "viewer", role: "viewer", factories: ["ws-sched-auth"] },
        { key: "sk-approver", user: "approver", role: "approver", factories: ["ws-sched-auth"] },
      ],
    };
    const { call, stateStore } = await buildServer(auth);
    const now = "2026-12-31T00:00:00.000Z";
    await stateStore.createFactory({
      id: "ws-sched-auth",
      name: "Auth Schedules",
      definitionMode: "auto",
      repos: [REPO],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    const headers = (key: string) => ({ authorization: `Bearer ${key}` });
    const body = {
      name: "Auth job",
      cron: "0 2 * * *",
      kind: "agent",
      prompt: "Check things",
      repo: REPO,
      worker: "implementer",
    };
    expect(
      (await call("/api/v1/factories/ws-sched-auth/schedules", { body, headers: headers("sk-viewer") })).status,
    ).toBe(403);
    expect(
      (await call("/api/v1/factories/ws-sched-auth/schedules", { body, headers: headers("sk-approver") })).status,
    ).toBe(403);
    const created = await call("/api/v1/factories/ws-sched-auth/schedules", {
      body,
      headers: headers("sk-manager"),
    });
    expect(created.status).toBe(201);
    const scheduleId = created.json.schedule.id;
    expect(
      (await call("/api/v1/factories/ws-sched-auth/schedules", { headers: headers("sk-viewer") })).status,
    ).toBe(200);
    expect(
      (await call(`/api/v1/factories/ws-sched-auth/schedules/${scheduleId}`, {
        method: "PATCH",
        body: { enabled: false },
        headers: headers("sk-viewer"),
      })).status,
    ).toBe(403);
    expect(
      (await call(`/api/v1/factories/ws-sched-auth/schedules/${scheduleId}/run`, {
        method: "POST",
        headers: headers("sk-approver"),
      })).status,
    ).toBe(403);
    expect(
      (await call(`/api/v1/factories/ws-sched-auth/schedules/${scheduleId}`, {
        method: "PATCH",
        body: { enabled: false },
        headers: headers("sk-owner"),
      })).status,
    ).toBe(200);
  });
});
