import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import type { FactoryRecord, StateStore, TaskRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  startControlPlaneServer,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function openStore(database: (typeof DATABASES)[number], dir: string): Promise<StateStore> {
  if (database === "sqlite") {
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
  }
  const name = `task_create_order_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${name}`;
  const store = await connectPgStateStore(url.toString());
  cleanups.push(async () => {
    await store.close();
    await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.close();
  });
  return store;
}

async function startEnv(database: (typeof DATABASES)[number]) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-task-create-order-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = await openStore(database, dir);
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const harnesses = { mock: new MockHarnessAdapter() };
  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
    concurrency: 2,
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
  const server = startControlPlaneServer({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    enableWorker: false,
    enableCron: false,
    host: "127.0.0.1",
    port: 0,
    mcpTokenSecret: "task-create-order-test-secret",
  });
  cleanups.push(() => server.stop(true));

  return { base: `http://127.0.0.1:${server.port}`, stateStore };
}

async function jsonFetch<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function createFactory(base: string, name: string): Promise<FactoryRecord> {
  const res = await jsonFetch<{ factory: FactoryRecord }>(`${base}/api/v1/factories`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  expect(res.status).toBe(201);
  return res.body.factory;
}

interface SseFrame {
  event: string;
  data: {
    type?: string;
    factoryId?: string;
    payload?: Record<string, unknown>;
  };
}

async function subscribeSse(url: string) {
  const controller = new AbortController();
  const frames: SseFrame[] = [];
  let buffer = "";
  let connected = false;
  let closed = false;
  let readError: unknown;

  const res = await fetch(url, { signal: controller.signal });
  if (!res.body) throw new Error("Expected an SSE response body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  void (async () => {
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          let event = "message";
          let dataLine = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          const data = JSON.parse(dataLine) as SseFrame["data"];
          frames.push({ event, data });
          if (event === "connected") connected = true;
        }
      }
    } catch (err) {
      if (!closed) readError = err;
    }
  })();

  await waitUntil(() => {
    if (readError) throw readError;
    return connected;
  }, 5_000);

  return {
    frames,
    waitFor(predicate: (frames: SseFrame[]) => boolean, timeoutMs = 15_000) {
      return waitUntil(() => predicate(frames), timeoutMs);
    },
    close() {
      closed = true;
      controller.abort();
    },
  };
}

function taskEventsFor(frames: SseFrame[], taskId: string) {
  return frames
    .filter(
      (frame) =>
        frame.event === "task_updated" &&
        frame.data.payload?.id === taskId,
    )
    .map((frame) => ({
      action: frame.data.payload?.action,
      version: frame.data.payload?.version,
      status: frame.data.payload?.status,
    }));
}

for (const database of DATABASES) {
  describe(`Task creation event order (${database})`, () => {
    test("sync Agent start announces created v1 before updated v2 and returns the current Task", async () => {
      const { base, stateStore } = await startEnv(database);
      const ws = await createFactory(base, `Sync Agent ${database}`);
      const sse = await subscribeSse(
        `${base}/api/events/stream?schema=2&factoryId=${ws.id}`,
      );
      cleanups.push(() => sse.close());

      const res = await jsonFetch<{ task: TaskRecord; run: { id: string } }>(
        `${base}/api/v1/factories/${ws.id}/tasks?sync=true`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Sync agent task",
            start: {
              kind: "agent",
              worker: "implementer",
              harness: "mock",
              prompt: "Complete the sync agent task",
            },
          }),
        },
      );
      expect(res.status).toBe(201);
      const taskId = res.body.task.id;

      const get = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${taskId}`,
      );
      expect(get.status).toBe(200);
      await sse.waitFor((frames) => taskEventsFor(frames, taskId).length >= 2);
      await Bun.sleep(50);

      const events = taskEventsFor(sse.frames, taskId);
      expect(events.map((event) => [event.action, event.version])).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);
      expect(events[0]?.status).toBe("in_progress");
      expect(events[1]?.status).toBe("done");

      expect(res.body.task.status).toBe("done");
      expect(res.body.task.version).toBe(2);
      expect(res.body.task.linkedRunIds).toEqual([res.body.run.id]);
      expect(get.body.task.status).toBe("done");
      expect(get.body.task.version).toBe(2);
      expect(get.body.task.linkedRunIds).toEqual(res.body.task.linkedRunIds);

      const stored = await stateStore.getTask(ws.id, taskId);
      expect(stored?.status).toBe("done");
      expect(stored?.version).toBe(2);
    }, 60_000);

    test("sync Blueprint start announces created v1 before updated v2 and returns the current needs_you Task", async () => {
      const { base, stateStore } = await startEnv(database);
      const ws = await createFactory(base, `Sync Blueprint ${database}`);
      const sse = await subscribeSse(
        `${base}/api/events/stream?schema=2&factoryId=${ws.id}`,
      );
      cleanups.push(() => sse.close());

      const res = await jsonFetch<{ task: TaskRecord; run: { id: string } }>(
        `${base}/api/v1/factories/${ws.id}/tasks?sync=true`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Sync blueprint task",
            start: {
              kind: "blueprint",
              prompt: "Add a database schema migration for user preferences table",
            },
          }),
        },
      );
      expect(res.status).toBe(201);
      const taskId = res.body.task.id;

      const get = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${taskId}`,
      );
      expect(get.status).toBe(200);
      await sse.waitFor((frames) => taskEventsFor(frames, taskId).length >= 2, 20_000);
      await Bun.sleep(50);

      const events = taskEventsFor(sse.frames, taskId);
      expect(events.map((event) => [event.action, event.version])).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);
      expect(events[0]?.status).toBe("in_progress");
      expect(events[1]?.status).toBe("needs_you");

      expect(res.body.task.status).toBe("needs_you");
      expect(res.body.task.version).toBe(2);
      expect(res.body.task.linkedRunIds).toEqual([res.body.run.id]);
      expect(get.body.task.status).toBe("needs_you");
      expect(get.body.task.version).toBe(2);
      expect(get.body.task.linkedRunIds).toEqual(res.body.task.linkedRunIds);

      const stored = await stateStore.getTask(ws.id, taskId);
      expect(stored?.status).toBe("needs_you");
      expect(stored?.version).toBe(2);
    }, 60_000);

    test("async starts still announce created v1 first and keep the response current", async () => {
      const { base, stateStore } = await startEnv(database);
      const ws = await createFactory(base, `Async ${database}`);
      const sse = await subscribeSse(
        `${base}/api/events/stream?schema=2&factoryId=${ws.id}`,
      );
      cleanups.push(() => sse.close());

      // Async Agent start: no worker pool runs it, so the Task stays at the linked v1 state.
      const agent = await jsonFetch<{ task: TaskRecord; run: { id: string } }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Async agent task",
            start: {
              kind: "agent",
              worker: "implementer",
              harness: "mock",
              prompt: "Queue the async agent task",
            },
          }),
        },
      );
      expect(agent.status).toBe(201);
      const agentTaskId = agent.body.task.id;
      const agentGet = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${agentTaskId}`,
      );
      expect(agentGet.status).toBe(200);
      expect(agent.body.task.version).toBe(1);
      expect(agent.body.task.status).toBe("in_progress");
      expect(agent.body.task.linkedRunIds).toEqual([agent.body.run.id]);
      expect(agentGet.body.task.version).toBe(1);
      expect(agentGet.body.task.linkedRunIds).toEqual(agent.body.task.linkedRunIds);
      await sse.waitFor((frames) => taskEventsFor(frames, agentTaskId).length >= 1);
      await Bun.sleep(100);
      expect(
        taskEventsFor(sse.frames, agentTaskId).map((event) => [event.action, event.version]),
      ).toEqual([["created", 1]]);
      expect((await stateStore.getRun(agent.body.run.id))?.status).toBe("queued");

      // Starting another Run on that existing Task emits only the updated event, never a duplicate created.
      const existingStart = await jsonFetch<{ run: { id: string } }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${agentTaskId}/runs`,
        {
          method: "POST",
          body: JSON.stringify({
            kind: "agent",
            worker: "implementer",
            harness: "mock",
            prompt: "Second async agent run",
          }),
        },
      );
      expect(existingStart.status).toBe(202);
      await sse.waitFor((frames) => taskEventsFor(frames, agentTaskId).length >= 2);
      await Bun.sleep(50);
      expect(
        taskEventsFor(sse.frames, agentTaskId).map((event) => [event.action, event.version]),
      ).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);

      // Async Blueprint start: background execution may write updated v2, but only after created v1.
      const blueprint = await jsonFetch<{ task: TaskRecord; run: { id: string } }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Async blueprint task",
            start: {
              kind: "blueprint",
              prompt: "Add a database schema migration for billing ledger",
            },
          }),
        },
      );
      expect(blueprint.status).toBe(201);
      const blueprintTaskId = blueprint.body.task.id;
      await sse.waitFor((frames) => taskEventsFor(frames, blueprintTaskId).length >= 1, 15_000);
      expect(taskEventsFor(sse.frames, blueprintTaskId)[0]).toMatchObject({
        action: "created",
        version: 1,
        status: "in_progress",
      });
      await waitUntil(async () => {
        const current = await jsonFetch<{ task: TaskRecord }>(
          `${base}/api/v1/factories/${ws.id}/tasks/${blueprintTaskId}`,
        );
        return current.body.task.status === "needs_you" && current.body.task.version === 2;
      }, 20_000);
      await sse.waitFor((frames) => taskEventsFor(frames, blueprintTaskId).length >= 2, 10_000);
      await Bun.sleep(50);
      expect(
        taskEventsFor(sse.frames, blueprintTaskId).map((event) => [
          event.action,
          event.version,
        ]),
      ).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);
      const blueprintGet = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${blueprintTaskId}`,
      );
      expect(blueprintGet.body.task.status).toBe("needs_you");
      expect(blueprintGet.body.task.version).toBe(2);
      expect([1, 2]).toContain(blueprint.body.task.version);
    }, 60_000);

    test("creation without start and invalid starts keep the existing event and Task behavior", async () => {
      const { base } = await startEnv(database);
      const ws = await createFactory(base, `Validation ${database}`);
      const sse = await subscribeSse(
        `${base}/api/events/stream?schema=2&factoryId=${ws.id}`,
      );
      cleanups.push(() => sse.close());

      const plain = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({ title: "Plain board task" }),
        },
      );
      expect(plain.status).toBe(201);
      expect(plain.body.task.version).toBe(0);
      expect(plain.body.task.status).toBe("queued");
      expect(plain.body.task.linkedRunIds).toEqual([]);
      const plainGet = await jsonFetch<{ task: TaskRecord }>(
        `${base}/api/v1/factories/${ws.id}/tasks/${plain.body.task.id}`,
      );
      expect(plainGet.status).toBe(200);
      expect(plainGet.body.task.version).toBe(0);

      const badWorker = await jsonFetch<{ error?: string }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Bad worker",
            start: {
              kind: "agent",
              worker: "does-not-exist",
              harness: "mock",
              prompt: "Nope",
            },
          }),
        },
      );
      expect(badWorker.status).toBe(400);

      const badStage = await jsonFetch<{ error?: string }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            title: "Bad stage",
            start: { kind: "blueprint", startStage: "no_such_stage" },
          }),
        },
      );
      expect(badStage.status).toBe(400);

      const list = await jsonFetch<{ tasks: TaskRecord[] }>(
        `${base}/api/v1/factories/${ws.id}/tasks`,
      );
      expect(list.status).toBe(200);
      expect(list.body.tasks.map((task) => task.id)).toEqual([plain.body.task.id]);

      await sse.waitFor((frames) => taskEventsFor(frames, plain.body.task.id).length >= 1);
      await Bun.sleep(100);
      expect(
        taskEventsFor(sse.frames, plain.body.task.id).map((event) => [
          event.action,
          event.version,
        ]),
      ).toEqual([["created", 0]]);
      expect(sse.frames.filter((frame) => frame.event === "task_updated")).toHaveLength(1);
    }, 60_000);

    test("a read failure after a successful start leaves the durable Task in place", async () => {
      const { base, stateStore } = await startEnv(database);
      const ws = await createFactory(base, `Read failure ${database}`);

      const originalGetTask = stateStore.getTask.bind(stateStore);
      const originalUpdateTask = stateStore.updateTask.bind(stateStore);
      let startedTaskId: string | undefined;
      stateStore.updateTask = async (factoryId, taskIdOrKey, patch, expectedVersion) => {
        const updated = await originalUpdateTask(factoryId, taskIdOrKey, patch, expectedVersion);
        if (updated && patch.status === "done") startedTaskId = updated.id;
        return updated;
      };
      stateStore.getTask = async (factoryId, taskIdOrKey) => {
        if (startedTaskId && taskIdOrKey === startedTaskId) {
          throw new Error("Simulated read failure after the run started");
        }
        return originalGetTask(factoryId, taskIdOrKey);
      };
      try {
        const res = await jsonFetch<{ error?: string; task?: TaskRecord }>(
          `${base}/api/v1/factories/${ws.id}/tasks?sync=true`,
          {
            method: "POST",
            body: JSON.stringify({
              title: "Read failure task",
              start: {
                kind: "agent",
                worker: "implementer",
                harness: "mock",
                prompt: "Complete before the read fails",
              },
            }),
          },
        );
        expect(res.status).toBe(400);
      } finally {
        stateStore.getTask = originalGetTask;
        stateStore.updateTask = originalUpdateTask;
      }

      expect(startedTaskId).toBeDefined();
      const stored = await originalGetTask(ws.id, startedTaskId!);
      expect(stored?.status).toBe("done");
      expect(stored?.version).toBe(2);
      const listed = await stateStore.listTasks(ws.id, { limit: 200 });
      expect(listed.map((task) => task.id)).toContain(startedTaskId!);
    }, 60_000);
  });
}
