import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { SQL } from "bun";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createTestServer(
  auth?: ControlPlaneAuthConfig,
  database: "sqlite" | "postgres" = "sqlite",
) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-agent-first-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  let stateStore: SqliteStateStore | Awaited<ReturnType<typeof connectPgStateStore>>;
  if (database === "postgres") {
    if (!POSTGRES_URL) throw new Error("DEEPFACTORY_TEST_POSTGRES_URL is required for PostgreSQL tests");
    const dbName = `agent_first_${Math.random().toString(36).slice(2, 12)}`;
    const admin = new SQL(POSTGRES_URL);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(POSTGRES_URL);
    url.pathname = `/${dbName}`;
    cleanups.push(async () => {
      await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.close();
    });
    stateStore = await connectPgStateStore(url.toString());
    cleanups.push(() => stateStore.close());
  } else {
    stateStore = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => stateStore.close());
  }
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
    enableCoordinator: true,
  });
  const call = async (
    path: string,
    options: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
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
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, headers: response.headers, text, json: json as any };
  };
  return { dir, factory: compiled.factory, stateStore, artifactStore, handler, call };
}

describe("server idempotency keys", () => {
  test("replays the same response without repeating side effects, and conflicts on a different request", async () => {
    const { call, stateStore } = await createTestServer();
    const headers = { "Idempotency-Key": "create-alpha" };
    const first = await call("/api/v1/factories", {
      body: { name: "Alpha", goal: "Ship it" },
      headers,
    });
    expect(first.status).toBe(201);
    const second = await call("/api/v1/factories", {
      body: { name: "Alpha", goal: "Ship it" },
      headers,
    });
    expect(second.status).toBe(first.status);
    expect(second.text).toBe(first.text);
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect((await call("/api/v1/factories")).json.factories).toHaveLength(1);

    const conflict = await call("/api/v1/factories", {
      body: { name: "Beta", goal: "Different body" },
      headers,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(conflict.text).not.toContain("create-alpha");
    expect((await call("/api/v1/factories")).json.factories).toHaveLength(1);

    // A mutating task create replays too (no duplicate Task).
    const factoryId = first.json.factory.id;
    const taskHeaders = { "Idempotency-Key": "create-task-1" };
    const task1 = await call(`/api/v1/factories/${factoryId}/tasks`, {
      body: { title: "First task" },
      headers: taskHeaders,
    });
    const task2 = await call(`/api/v1/factories/${factoryId}/tasks`, {
      body: { title: "First task" },
      headers: taskHeaders,
    });
    expect(task1.status).toBe(201);
    expect(task2.text).toBe(task1.text);
    expect((await call(`/api/v1/factories/${factoryId}/tasks`)).json.tasks).toHaveLength(1);

    // GET/HEAD are unaffected even when a key is supplied.
    expect((await call("/api/v1/factories", { headers })).status).toBe(200);
    expect((await call("/api/v1/factories", { headers })).status).toBe(200);

    // Expired keys are purged and the request executes again.
    const expired = "expired-key";
    const expiredHash = createHash("sha256").update(expired).digest("hex");
    await stateStore.saveIdempotencyKey({
      principal: "anonymous",
      keyHash: expiredHash,
      method: "POST",
      path: "/api/v1/factories",
      requestHash: "old",
      responseStatus: 201,
      responseBody: '{"factory":{"id":"stale"}}',
      createdAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
    });
    const fresh = await call("/api/v1/factories", {
      body: { name: "Gamma" },
      headers: { "Idempotency-Key": expired },
    });
    expect(fresh.status).toBe(201);
    expect(fresh.json.factory.name).toBe("Gamma");
    expect((await call("/api/v1/factories")).json.factories).toHaveLength(2);
  });

  test("options.createRun replays without creating a duplicate Run", async () => {
    const { call } = await createTestServer();
    const headers = { "Idempotency-Key": "run-create-1" };
    const body = { prompt: "Create one run only", title: "One run" };
    const first = await call("/api/v1/runs", { body, headers });
    expect(first.status).toBe(202);
    const runId = first.json.run.id;
    const second = await call("/api/v1/runs", { body, headers });
    expect(second.status).toBe(202);
    expect(second.json.run.id).toBe(runId);
    expect(second.json).toEqual(first.json);
    expect((await call("/api/v1/runs")).json.runs.map((r: { id: string }) => r.id)).toEqual([runId]);
  });

  test("same key is scoped per principal; different users/keys do not replay or conflict", async () => {
    const { call } = await createTestServer({
      enabled: true,
      apiKeys: [
        { key: "key-alice", user: "alice", role: "operator" },
        { key: "key-bob", user: "bob", role: "operator" },
      ],
    });
    const headersFor = (key: string) => ({
      authorization: `Bearer ${key}`,
      "Idempotency-Key": "shared-key",
    });
    const body = { name: "Scoped factory" };
    const alice = await call("/api/v1/factories", { body, headers: headersFor("key-alice") });
    expect(alice.status).toBe(201);
    const bob = await call("/api/v1/factories", { body, headers: headersFor("key-bob") });
    expect(bob.status).toBe(201);
    expect(bob.json.factory.id).not.toBe(alice.json.factory.id);
    const aliceReplay = await call("/api/v1/factories", { body, headers: headersFor("key-alice") });
    expect(aliceReplay.json.factory.id).toBe(alice.json.factory.id);
    // Global keys follow the membership model: each user only sees their own accessible Factories.
    const aliceList = await call("/api/v1/factories", { headers: headersFor("key-alice") });
    expect(aliceList.json.factories.map((f: { factory: { id: string } }) => f.factory.id)).toEqual([
      alice.json.factory.id,
    ]);
    const bobList = await call("/api/v1/factories", { headers: headersFor("key-bob") });
    expect(bobList.json.factories.map((f: { factory: { id: string } }) => f.factory.id)).toEqual([
      bob.json.factory.id,
    ]);
    // Invalid idempotency keys are rejected before side effects.
    const bad = await call("/api/v1/factories", {
      body: { name: "Bad key" },
      headers: { "Idempotency-Key": "x".repeat(300) },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe("INVALID_IDEMPOTENCY_KEY");
  });
});

describe("--if-not-exists semantics", () => {
  test("factory create returns an existing exact-name factory with existing:true, or 409 on duplicates", async () => {
    const { call, stateStore } = await createTestServer();
    const created = await call("/api/v1/factories", { body: { name: "Exact Name" } });
    expect(created.status).toBe(201);
    expect(created.json.existing).toBe(false);
    const replay = await call("/api/v1/factories", {
      body: { name: "Exact Name", ifNotExists: true },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.existing).toBe(true);
    expect(replay.json.factory.id).toBe(created.json.factory.id);
    // Query alias works too.
    const viaQuery = await call("/api/v1/factories?ifNotExists=true", {
      body: { name: "Exact Name" },
    });
    expect(viaQuery.status).toBe(200);
    expect(viaQuery.json.existing).toBe(true);
    // Case-sensitive exact match: a different case creates a separate factory.
    const differentCase = await call("/api/v1/factories", {
      body: { name: "exact name", ifNotExists: true },
    });
    expect(differentCase.status).toBe(201);
    expect((await call("/api/v1/factories")).json.factories).toHaveLength(2);

    // Duplicate names already present (legacy data) require ID disambiguation.
    const now = new Date().toISOString();
    for (const id of ["ws-dup-1", "ws-dup-2"]) {
      await stateStore.createFactory({
        id,
        name: "Duplicate",
        definitionMode: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
    const conflict = await call("/api/v1/factories", {
      body: { name: "Duplicate", ifNotExists: true },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({
      code: "FACTORY_NAME_CONFLICT",
      factoryIds: expect.arrayContaining(["ws-dup-1", "ws-dup-2"]),
    });
  });

  test("library PUT with ifNotExists returns the existing document without overwriting it", async () => {
    const { call } = await createTestServer();
    const factory = await call("/api/v1/factories", { body: { name: "Library Factory" } });
    const factoryId = factory.json.factory.id;
    const first = await call(`/api/v1/factories/${factoryId}/documents`, {
      method: "PUT",
      body: { path: "MEMORY.md", content: "original" },
    });
    expect(first.status).toBe(201);
    expect(first.json.document.version).toBe(1);

    const second = await call(`/api/v1/factories/${factoryId}/documents?ifNotExists=true`, {
      method: "PUT",
      body: { path: "MEMORY.md", content: "replacement should not land" },
    });
    expect(second.status).toBe(200);
    expect(second.json.existing).toBe(true);
    expect(second.json.document.id).toBe(first.json.document.id);
    expect(second.json.document.version).toBe(1);
    expect(second.json.content).toBe("original");
    const read = await call(`/api/v1/factories/${factoryId}/documents/content?path=MEMORY.md`);
    expect(read.json.content).toBe("original");
    const revisions = await call(
      `/api/v1/factories/${factoryId}/documents/${first.json.document.id}/revisions`,
    );
    expect(revisions.json.revisions).toHaveLength(1);

    // Normal optimistic create-only still conflicts.
    const conflict = await call(`/api/v1/factories/${factoryId}/documents`, {
      method: "PUT",
      body: { path: "MEMORY.md", content: "again", expectedVersion: 0 },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe("LIBRARY_DOCUMENT_VERSION_CONFLICT");

    // Missing document is created (ifNotExists is create-or-return-existing).
    const fresh = await call(`/api/v1/factories/${factoryId}/documents`, {
      method: "PUT",
      body: { path: "docs/new.md", content: "fresh", ifNotExists: true },
    });
    expect(fresh.status).toBe(201);
    expect(fresh.json.created).toBe(true);
  });
});

describe("task priority filter", () => {
  test("GET tasks supports CSV priority filters and rejects invalid values", async () => {
    const { call } = await createTestServer();
    const factory = await call("/api/v1/factories", { body: { name: "Priority Factory" } });
    const factoryId = factory.json.factory.id;
    for (const [title, priority] of [
      ["Low task", "low"],
      ["High task", "high"],
      ["Urgent task", "urgent"],
    ] as const) {
      const created = await call(`/api/v1/factories/${factoryId}/tasks`, {
        body: { title, priority },
      });
      expect(created.status).toBe(201);
    }
    const high = await call(`/api/v1/factories/${factoryId}/tasks?priority=high`);
    expect(high.status).toBe(200);
    expect(high.json.tasks.map((task: { title: string }) => task.title)).toEqual(["High task"]);
    const highAndUrgent = await call(
      `/api/v1/factories/${factoryId}/tasks?priority=high,urgent`,
    );
    expect(highAndUrgent.status).toBe(200);
    expect(
      highAndUrgent.json.tasks.map((task: { title: string }) => task.title).sort(),
    ).toEqual(["High task", "Urgent task"]);
    const invalid = await call(`/api/v1/factories/${factoryId}/tasks?priority=critical`);
    expect(invalid.status).toBe(400);
    expect(invalid.json.error).toContain("Invalid task priority");
  });
});

describe("cursor pagination", () => {
  test("factories, tasks, documents, and legacy /api/tasks expose nextCursor with stable ordering", async () => {
    const { call, stateStore } = await createTestServer();
    for (const name of ["One", "Two", "Three"]) {
      const created = await call("/api/v1/factories", { body: { name } });
      expect(created.status).toBe(201);
      await Bun.sleep(2);
    }
    const page1 = await call("/api/v1/factories?limit=1");
    expect(page1.json.factories).toHaveLength(1);
    expect(page1.json.nextCursor).toBeString();
    const page2 = await call(`/api/v1/factories?limit=1&cursor=${encodeURIComponent(page1.json.nextCursor)}`);
    expect(page2.json.factories).toHaveLength(1);
    const page3 = await call(`/api/v1/factories?limit=1&cursor=${encodeURIComponent(page2.json.nextCursor)}`);
    expect(page3.json.factories).toHaveLength(1);
    expect(page3.json.nextCursor).toBeUndefined();
    expect(
      [page1, page2, page3].map((page) => page.json.factories[0].factory.name),
    ).toEqual(["Three", "Two", "One"]);
    expect((await call("/api/v1/factories?cursor=not-a-cursor")).status).toBe(400);

    const factoryId = page1.json.factories[0].factory.id;
    for (const title of ["Task A", "Task B", "Task C"]) {
      expect(
        (await call(`/api/v1/factories/${factoryId}/tasks`, { body: { title } })).status,
      ).toBe(201);
      await Bun.sleep(2);
    }
    const taskPage1 = await call(`/api/v1/factories/${factoryId}/tasks?limit=2`);
    expect(taskPage1.json.tasks).toHaveLength(2);
    expect(taskPage1.json.nextCursor).toBeString();
    const taskPage2 = await call(
      `/api/v1/factories/${factoryId}/tasks?limit=2&cursor=${encodeURIComponent(taskPage1.json.nextCursor)}`,
    );
    expect(taskPage2.json.tasks).toHaveLength(1);
    expect(taskPage2.json.nextCursor).toBeUndefined();
    expect(
      [...taskPage1.json.tasks, ...taskPage2.json.tasks].map((t: { title: string }) => t.title),
    ).toEqual(["Task C", "Task B", "Task A"]);

    for (const [index, path] of ["MEMORY.md", "docs/a.md", "docs/b.md"].entries()) {
      expect(
        (
          await call(`/api/v1/factories/${factoryId}/documents`, {
            method: "PUT",
            body: { path, content: `doc ${index}` },
          })
        ).status,
      ).toBe(201);
    }
    const docPage1 = await call(`/api/v1/factories/${factoryId}/documents?limit=2`);
    expect(docPage1.json.documents.map((d: { path: string }) => d.path)).toEqual(["MEMORY.md", "docs/a.md"]);
    expect(docPage1.json.nextCursor).toBeString();
    const docPage2 = await call(
      `/api/v1/factories/${factoryId}/documents?limit=2&cursor=${encodeURIComponent(docPage1.json.nextCursor)}`,
    );
    expect(docPage2.json.documents.map((d: { path: string }) => d.path)).toEqual(["docs/b.md"]);
    expect(docPage2.json.nextCursor).toBeUndefined();

    // Blueprint runs and the legacy /api/tasks alias share the cursor contract.
    const now = Date.now();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    await stateStore.saveSnapshot({
      id: "snap-cursor",
      factoryName: compiled.factory.name,
      compiledIr: compiled.factory,
      createdAt: new Date(now).toISOString(),
    });
    for (const index of [0, 1, 2]) {
      const iso = new Date(now + index * 1000).toISOString();
      await stateStore.createBlueprintRun({
        id: `task-cursor-${index}`,
        snapshotId: "snap-cursor",
        triggerSource: "api",
        prompt: `Cursor ${index}`,
        status: "completed",
        scopeStack: [],
        factoryId,
        createdAt: iso,
        updatedAt: iso,
      });
    }
    const legacyPage1 = await call("/api/tasks?limit=2");
    expect(legacyPage1.json.tasks).toHaveLength(2);
    expect(legacyPage1.json.nextCursor).toBeString();
    const legacyPage2 = await call(
      `/api/tasks?limit=2&cursor=${encodeURIComponent(legacyPage1.json.nextCursor)}`,
    );
    expect(legacyPage2.json.tasks).toHaveLength(1);
    expect(legacyPage2.json.nextCursor).toBeUndefined();
    expect(
      [...legacyPage1.json.tasks, ...legacyPage2.json.tasks].map(
        (item: { task: { id: string } }) => item.task.id,
      ),
    ).toEqual(["task-cursor-2", "task-cursor-1", "task-cursor-0"]);

    const blueprintPage1 = await call("/api/v1/runs?kind=blueprint&limit=2");
    expect(blueprintPage1.json.runs).toHaveLength(2);
    expect(blueprintPage1.json.nextCursor).toBeString();
    const blueprintPage2 = await call(
      `/api/v1/runs?kind=blueprint&limit=2&cursor=${encodeURIComponent(blueprintPage1.json.nextCursor)}`,
    );
    expect(blueprintPage2.json.runs).toHaveLength(1);
    expect(blueprintPage2.json.nextCursor).toBeUndefined();
  });

  test("runs list supports cursor pagination for agent, blueprint, and all kinds", async () => {
    const { call, stateStore, factory } = await createTestServer();
    const factoryCreated = await call("/api/v1/factories", { body: { name: "Runs Factory" } });
    const factoryId = factoryCreated.json.factory.id;
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    await stateStore.saveSnapshot({
      id: "snap-runs",
      factoryName: compiled.factory.name,
      compiledIr: compiled.factory,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    for (const index of [0, 1, 2]) {
      const iso = new Date(base + index * 1000).toISOString();
      await stateStore.createRun({
        id: `run-page-${index}`,
        scopePath: [],
        workerName: "w",
        harnessType: "mock",
        status: "succeeded",
        inputs: { prompt: `agent ${index}` },
        createdAt: iso,
        startedAt: iso,
        updatedAt: iso,
      });
      await stateStore.createBlueprintRun({
        id: `task-page-${index}`,
        snapshotId: "snap-runs",
        triggerSource: "api",
        prompt: `blueprint ${index}`,
        status: "completed",
        scopeStack: [],
        factoryId,
        createdAt: iso,
        updatedAt: iso,
      });
    }
    // Agent kind.
    const agentPage1 = await call("/api/v1/runs?kind=agent&limit=2");
    expect(agentPage1.json.runs.map((r: { id: string }) => r.id)).toEqual(["run-page-2", "run-page-1"]);
    const agentPage2 = await call(
      `/api/v1/runs?kind=agent&limit=2&cursor=${encodeURIComponent(agentPage1.json.nextCursor)}`,
    );
    expect(agentPage2.json.runs.map((r: { id: string }) => r.id)).toEqual(["run-page-0"]);
    expect(agentPage2.json.nextCursor).toBeUndefined();
    // All kinds: pages cover every run exactly once, with no duplicates.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await call(
        `/api/v1/runs?kind=all&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(result.status).toBe(200);
      seen.push(...result.json.runs.map((r: { id: string }) => r.id));
      cursor = result.json.nextCursor;
      if (!cursor) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([
      "run-page-0",
      "run-page-1",
      "run-page-2",
      "task-page-0",
      "task-page-1",
      "task-page-2",
    ]);
    // The factory fixture is unused structurally but keeps the test honest about scope.
    expect(factory.name).toBe(compiled.factory.name);
  });
});

describe("Ticket 4 server features on PostgreSQL", () => {
  test.skipIf(!POSTGRES_URL)(
    "idempotency keys, if-not-exists, and cursors work against PgStateStore",
    async () => {
      const { call } = await createTestServer(undefined, "postgres");
      const headers = { "Idempotency-Key": "pg-create-1" };
      const first = await call("/api/v1/factories", {
        body: { name: "PG Alpha" },
        headers,
      });
      expect(first.status).toBe(201);
      const replay = await call("/api/v1/factories", {
        body: { name: "PG Alpha" },
        headers,
      });
      expect(replay.status).toBe(201);
      expect(replay.text).toBe(first.text);
      expect((await call("/api/v1/factories")).json.factories).toHaveLength(1);
      const conflict = await call("/api/v1/factories", {
        body: { name: "Different" },
        headers,
      });
      expect(conflict.status).toBe(409);
      expect(conflict.json.code).toBe("IDEMPOTENCY_KEY_CONFLICT");

      const ifNotExists = await call("/api/v1/factories", {
        body: { name: "PG Alpha", ifNotExists: true },
      });
      expect(ifNotExists.status).toBe(200);
      expect(ifNotExists.json).toMatchObject({
        existing: true,
        factory: { id: first.json.factory.id },
      });

      for (const name of ["Second", "Third"]) {
        await call("/api/v1/factories", { body: { name } });
        await Bun.sleep(3);
      }
      const page1 = await call("/api/v1/factories?limit=1");
      expect(page1.json.factories).toHaveLength(1);
      expect(page1.json.nextCursor).toBeString();
      const page2 = await call(
        `/api/v1/factories?limit=1&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
      );
      expect(page2.json.factories).toHaveLength(1);
      const page3 = await call(
        `/api/v1/factories?limit=1&cursor=${encodeURIComponent(page2.json.nextCursor)}`,
      );
      expect(page3.json.factories).toHaveLength(1);
      expect(page3.json.nextCursor).toBeUndefined();
      expect(
        new Set([
          page1.json.factories[0].factory.id,
          page2.json.factories[0].factory.id,
          page3.json.factories[0].factory.id,
        ]).size,
      ).toBe(3);

      const factoryId = first.json.factory.id;
      const doc1 = await call(`/api/v1/factories/${factoryId}/documents`, {
        method: "PUT",
        body: { path: "MEMORY.md", content: "one" },
      });
      expect(doc1.status).toBe(201);
      const docAgain = await call(
        `/api/v1/factories/${factoryId}/documents?ifNotExists=true`,
        { method: "PUT", body: { path: "MEMORY.md", content: "two" } },
      );
      expect(docAgain.status).toBe(200);
      expect(docAgain.json.existing).toBe(true);
      expect(docAgain.json.document.version).toBe(1);

      await call(`/api/v1/factories/${factoryId}/tasks`, {
        body: { title: "PG low", priority: "low" },
      });
      await call(`/api/v1/factories/${factoryId}/tasks`, {
        body: { title: "PG high", priority: "high" },
      });
      const high = await call(`/api/v1/factories/${factoryId}/tasks?priority=high`);
      expect(high.status).toBe(200);
      expect(high.json.tasks.map((task: { title: string }) => task.title)).toEqual(["PG high"]);
    },
  );
});

describe("CLI API catalog matches server routes", () => {
  test("every catalog operation and alias resolves to a real Control Plane route", async () => {
    const { API_CATALOG } = await import("../../../apps/cli/src/api-catalog.ts");
    const { handler } = await createTestServer();
    const fill = (path: string): string => {
      if (path.includes("/providers/:id")) return path.replace(":id", "anthropic");
      return path
        .replace(":id", "missing-resource")
        .replace(":taskIdOrKey", "DF-1")
        .replace(":docId", "doc-missing")
        .replace(":slug", "missing-suite")
        .replace(":name", "missing-automation");
    };
    for (const entry of API_CATALOG) {
      for (const path of [entry.path, ...(entry.aliases ?? [])]) {
        const urlPath = fill(path);
        const isStream = urlPath.endsWith("/stream");
        const response = await handler(
          new Request(`http://127.0.0.1${urlPath}`, {
            method: entry.method,
            headers: entry.body ? { "content-type": "application/json" } : {},
            ...(entry.method === "GET" || entry.method === "DELETE" ? {} : { body: "{}" }),
          }),
        );
        const text = isStream ? "" : await response.text();
        if (isStream) await response.body?.cancel();
        const body = text.trim().startsWith("{") ? (JSON.parse(text) as { error?: string }) : {};
        expect(
          body.error ?? "",
          `${entry.operation} ${entry.method} ${urlPath}`,
        ).not.toBe(`Not found: ${entry.method} ${urlPath}`);
        expect(response.status, `${entry.operation} ${entry.method} ${urlPath}`).not.toBe(405);
      }
    }
  });
});
