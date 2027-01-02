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
import type { FactoryRecord, RunRecord, StateStore, TaskRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  RunWorkerPool,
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

async function startEnv(
  database: (typeof DATABASES)[number],
  options: { worker?: boolean; onRunUpdated?: (run: RunRecord) => void } = {},
) {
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
    ...(options.onRunUpdated ? { onRunUpdated: options.onRunUpdated } : {}),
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
  const workerPool = options.worker
    ? new RunWorkerPool({ engine: runEngine, stateStore, pollIntervalMs: 20 })
    : undefined;
  const server = startControlPlaneServer({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    ...(workerPool ? { workerPool } : {}),
    secretProvider,
    enableWorker: Boolean(workerPool),
    enableCron: false,
    host: "127.0.0.1",
    port: 0,
    mcpTokenSecret: "task-create-order-test-secret",
  });
  cleanups.push(() => server.stop(true));

  return { base: `http://127.0.0.1:${server.port}`, stateStore, runEngine };
}

async function request<T>(
  base: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body !== undefined
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

const apiGet = <T>(base: string, path: string) => request<T>(base, "GET", path);
const apiPost = <T>(base: string, path: string, body: unknown) =>
  request<T>(base, "POST", path, body);
const postTask = <T>(base: string, factoryId: string, body: unknown, sync = false) =>
  apiPost<T>(base, `/api/v1/factories/${factoryId}/tasks${sync ? "?sync=true" : ""}`, body);
const getTask = (base: string, factoryId: string, taskId: string) =>
  apiGet<{ task: TaskRecord }>(base, `/api/v1/factories/${factoryId}/tasks/${taskId}`);

async function createFactory(base: string, name: string): Promise<FactoryRecord> {
  const res = await apiPost<{ factory: FactoryRecord }>(base, "/api/v1/factories", { name });
  expect(res.status).toBe(201);
  return res.body.factory;
}

const agentStart = (prompt: string) => ({
  kind: "agent",
  worker: "implementer",
  harness: "mock",
  prompt,
});
const blueprintStart = (prompt: string) => ({ kind: "blueprint", prompt });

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

async function subscribeFactoryEvents(base: string, factoryId: string) {
  const sse = await subscribeSse(`${base}/api/events/stream?schema=2&factoryId=${factoryId}`);
  cleanups.push(() => sse.close());
  return sse;
}

type SseSession = Awaited<ReturnType<typeof subscribeFactoryEvents>>;

function taskEvents(frames: SseFrame[], taskId: string) {
  return frames
    .filter((frame) => frame.event === "task_updated" && frame.data.payload?.id === taskId)
    .map((frame) => ({
      action: frame.data.payload?.action,
      version: frame.data.payload?.version,
      status: frame.data.payload?.status,
    }));
}

const eventPairs = (events: ReturnType<typeof taskEvents>) =>
  events.map((event) => [event.action, event.version]);

/** A later task event proves every earlier frame was delivered; no sleep needed for duplicate checks. */
async function markAndWait(
  sse: SseSession,
  base: string,
  factoryId: string,
  label: string,
): Promise<string> {
  const marker = await postTask<{ task: TaskRecord }>(base, factoryId, {
    title: `Marker ${label}`,
  });
  expect(marker.status).toBe(201);
  const markerId = marker.body.task.id;
  await sse.waitFor((frames) =>
    frames.some(
      (frame) =>
        frame.event === "task_updated" &&
        frame.data.payload?.id === markerId &&
        frame.data.payload?.action === "created",
    ),
  );
  return markerId;
}

for (const database of DATABASES) {
  describe(`Task creation event order (${database})`, () => {
    test("sync Agent and Blueprint starts announce created v1 then updated v2 and return the current Task", async () => {
      const { base, stateStore } = await startEnv(database);
      const factory = await createFactory(base, `Sync ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);
      const cases = [
        {
          title: "Sync agent task",
          start: agentStart("Complete the sync agent task"),
          status: "done",
        },
        {
          title: "Sync blueprint task",
          start: blueprintStart("Add a database schema migration for user preferences table"),
          status: "needs_you",
        },
      ] as const;

      for (const item of cases) {
        const res = await postTask<{ task: TaskRecord; run: { id: string } }>(
          base,
          factory.id,
          { title: item.title, start: item.start },
          true,
        );
        expect(res.status).toBe(201);
        const taskId = res.body.task.id;
        expect(res.body.task.status).toBe(item.status);
        expect(res.body.task.version).toBe(2);
        expect(res.body.task.linkedRunIds).toEqual([res.body.run.id]);

        const get = await getTask(base, factory.id, taskId);
        expect(get.status).toBe(200);
        expect(get.body.task.status).toBe(item.status);
        expect(get.body.task.version).toBe(2);
        expect(get.body.task.linkedRunIds).toEqual(res.body.task.linkedRunIds);
        expect(get.body.task.updatedAt).toBe(res.body.task.updatedAt);

        const stored = await stateStore.getTask(factory.id, taskId);
        expect(stored?.status).toBe(item.status);
        expect(stored?.version).toBe(2);

        await markAndWait(sse, base, factory.id, item.title);
        const events = taskEvents(sse.frames, taskId);
        expect(eventPairs(events)).toEqual([
          ["created", 1],
          ["updated", 2],
        ]);
        expect(events[0]?.status).toBe("in_progress");
        expect(events[1]?.status).toBe(item.status);
      }
    }, 90_000);

    test("successful Agent launches keep queued replay and announcements without a temporary hold lease", async () => {
      for (const sync of [false, true]) {
        const updates: RunRecord[] = [];
        const { base, stateStore } = await startEnv(database, {
          onRunUpdated: (run) => updates.push(run),
        });
        const factory = await createFactory(
          base,
          `Launch replay ${sync ? "sync" : "async"} ${database}`,
        );
        const prompt = "Preserve queued start events";
        const res = await postTask<{ task: TaskRecord; run: RunRecord }>(
          base,
          factory.id,
          { title: `Replay ${sync ? "sync" : "async"}`, start: agentStart(prompt) },
          sync,
        );
        expect(res.status).toBe(201);
        const runId = res.body.run.id;
        const events = (await stateStore.listEvents({ runId })).map(({ event }) => event);
        const messages = await stateStore.listRunMessages(runId);
        const stored = await stateStore.getRun(runId);

        expect(messages).toHaveLength(1);
        expect(messages[0]?.status).toBe(sync ? "completed" : "queued");
        const lifecycle: Array<{ kind: string; messageId?: string; status?: string }> = [];
        for (const event of events) {
          if (event.kind === "user_message") {
            lifecycle.push({ kind: event.kind, messageId: event.messageId });
          } else if (event.kind === "run_status") {
            lifecycle.push({ kind: event.kind, status: event.status });
          }
        }
        expect(lifecycle).toEqual(
          sync
            ? [
                { kind: "user_message", messageId: messages[0]!.id },
                { kind: "run_status", status: "queued" },
                { kind: "run_status", status: "running" },
                { kind: "run_status", status: "succeeded" },
              ]
            : [
                { kind: "user_message", messageId: messages[0]!.id },
                { kind: "run_status", status: "queued" },
              ],
        );
        expect(
          events.filter((event) => event.kind === "run_status" && event.status === "queued"),
        ).toHaveLength(1);

        expect(updates.map((run) => run.status)).toEqual(
          sync ? ["queued", "running", "succeeded"] : ["queued"],
        );
        expect(updates[0]).toMatchObject({ status: "queued" });
        expect(updates[0]?.leaseOwner).toBeUndefined();
        expect(updates[0]?.leaseExpiresAt).toBeUndefined();

        const expectedStatus = sync ? "succeeded" : "queued";
        expect(res.body.run.status).toBe(expectedStatus);
        expect(stored?.status).toBe(expectedStatus);
        if (!sync) {
          expect(res.body.run.leaseOwner).toBeUndefined();
          expect(res.body.run.leaseExpiresAt).toBeUndefined();
          expect(stored?.leaseOwner).toBeUndefined();
          expect(stored?.leaseExpiresAt).toBeUndefined();
        }
      }
    }, 120_000);

    test("async wake publishes created v1 before updated v2 and returns the linked Task", async () => {
      const { base, stateStore } = await startEnv(database, { worker: true });
      const factory = await createFactory(base, `Async wake ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);

      const res = await postTask<{ task: TaskRecord; run: { id: string } }>(base, factory.id, {
        title: "Async wake agent task",
        start: agentStart("Complete after async wake"),
      });
      expect(res.status).toBe(201);
      expect(res.body.task.status).toBe("in_progress");
      expect(res.body.task.version).toBe(1);
      expect(res.body.task.linkedRunIds).toEqual([res.body.run.id]);
      const taskId = res.body.task.id;

      await sse.waitFor(
        (frames) =>
          taskEvents(frames, taskId).some(
            (event) => event.action === "updated" && event.version === 2,
          ),
        30_000,
      );
      await waitUntil(async () => (await stateStore.getRun(res.body.run.id))?.status === "succeeded");
      await markAndWait(sse, base, factory.id, "async wake");

      const events = taskEvents(sse.frames, taskId);
      expect(eventPairs(events)).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);
      expect(events[0]?.status).toBe("in_progress");
      expect(events[1]?.status).toBe("done");
      const stored = await stateStore.getTask(factory.id, taskId);
      expect(stored?.status).toBe("done");
      expect(stored?.version).toBe(2);
    }, 60_000);

    test("a poll before the link write cannot claim the run before created, for sync and async starts", async () => {
      const { base, stateStore, runEngine } = await startEnv(database);
      const originalUpdateTask = stateStore.updateTask.bind(stateStore);

      for (const sync of [false, true]) {
        const factory = await createFactory(
          base,
          `Poll before link ${sync ? "sync" : "async"} ${database}`,
        );
        const sse = await subscribeFactoryEvents(base, factory.id);
        const claimsDuringLink: Array<string | null> = [];
        stateStore.updateTask = async (factoryId, taskIdOrKey, patch, expectedVersion) => {
          if (Array.isArray(patch.linkedRunIds) && patch.linkedRunIds.length > 0) {
            // Deterministic interleave: right before the link is written, an independent poller
            // looks for runnable work. It must find nothing until `created` is published.
            const claimed = await stateStore.claimNextRunnableRun("other-poller", 60_000);
            claimsDuringLink.push(claimed?.id ?? null);
            if (claimed) {
              // Reproduces the old race: the poller ran the queued run before `created`.
              await runEngine.executeRun(claimed.id, "other-poller");
            }
          }
          return originalUpdateTask(factoryId, taskIdOrKey, patch, expectedVersion);
        };
        try {
          const res = await postTask<{
            task: TaskRecord;
            run: {
              id: string;
              status: string;
              leaseOwner?: string;
              leaseExpiresAt?: string;
              cancelRequestedAt?: string;
            };
          }>(
            base,
            factory.id,
            {
              title: `Poll before link ${sync ? "sync" : "async"}`,
              start: agentStart("Wait for created before polling"),
            },
            sync,
          );
          expect(res.status).toBe(201);
          const runId = res.body.run.id;
          const taskId = res.body.task.id;
          expect(claimsDuringLink).toEqual([null]);

          if (sync) {
            expect(res.body.run.status).toBe("succeeded");
            expect(res.body.task.status).toBe("done");
            expect(res.body.task.version).toBe(2);
            const storedRun = await stateStore.getRun(runId);
            expect(storedRun?.status).toBe("succeeded");
            const storedTask = await stateStore.getTask(factory.id, taskId);
            expect(storedTask?.status).toBe("done");
            expect(storedTask?.version).toBe(2);
            expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();
          } else {
            // Wire response and persisted state agree while the run is queued after `created`.
            expect(res.body.run.status).toBe("queued");
            expect(res.body.task.status).toBe("in_progress");
            expect(res.body.task.version).toBe(1);
            const storedRun = await stateStore.getRun(runId);
            expect(storedRun?.status).toBe("queued");
            expect(storedRun?.leaseOwner).toBeUndefined();
            expect(storedRun?.leaseExpiresAt).toBeUndefined();
            expect(storedRun?.cancelRequestedAt).toBeUndefined();
            const storedTask = await stateStore.getTask(factory.id, taskId);
            expect(storedTask?.status).toBe("in_progress");
            expect(storedTask?.version).toBe(1);
            expect(storedTask?.linkedRunIds).toEqual([runId]);

            // Once `created` is out, the run is genuinely available to a polling worker.
            const claimed = await stateStore.claimNextRunnableRun("other-poller", 60_000);
            expect(claimed?.id).toBe(runId);
            await runEngine.executeRun(claimed!.id, "other-poller");
            const finalTask = await stateStore.getTask(factory.id, taskId);
            expect(finalTask?.status).toBe("done");
            expect(finalTask?.version).toBe(2);
          }

          await sse.waitFor(
            (frames) =>
              taskEvents(frames, taskId).some(
                (event) => event.action === "updated" && event.status === "done",
              ),
            30_000,
          );
          await markAndWait(sse, base, factory.id, `poll before link ${sync ? "sync" : "async"}`);
          expect(eventPairs(taskEvents(sse.frames, taskId))).toEqual([
            ["created", 1],
            ["updated", 2],
          ]);
        } finally {
          stateStore.updateTask = originalUpdateTask;
        }
      }
    }, 90_000);

    test("a stop requested while linking a started Task is preserved and not made claimable", async () => {
      const { base, stateStore, runEngine } = await startEnv(database);
      const factory = await createFactory(base, `Cancel during link ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);

      const originalUpdateTask = stateStore.updateTask.bind(stateStore);
      let cancelledRunId: string | undefined;
      const cancelledAt = new Date().toISOString();
      stateStore.updateTask = async (factoryId, taskIdOrKey, patch, expectedVersion) => {
        const saved = await originalUpdateTask(factoryId, taskIdOrKey, patch, expectedVersion);
        if (
          saved &&
          !cancelledRunId &&
          Array.isArray(patch.linkedRunIds) &&
          patch.linkedRunIds.length > 0
        ) {
          // Stop the Run immediately after the link update, before the route publishes `created`.
          cancelledRunId = patch.linkedRunIds[0]!;
          await stateStore.requestRunCancel(cancelledRunId, cancelledAt);
        }
        return saved;
      };
      let res: {
        status: number;
        body: {
          task: TaskRecord;
          run: { id: string; status: string; leaseOwner?: string; cancelRequestedAt?: string };
        };
      };
      try {
        res = await postTask<typeof res.body>(base, factory.id, {
          title: "Stopped while linking",
          start: agentStart("Stop while the Task link is being saved"),
        });
      } finally {
        stateStore.updateTask = originalUpdateTask;
      }
      expect(res!.status).toBe(201);
      expect(cancelledRunId).toBeDefined();
      const runId = cancelledRunId!;
      expect(res!.body.run.id).toBe(runId);

      const storedRun = await stateStore.getRun(runId);
      expect(storedRun?.status).toBe("cancelling");
      expect(storedRun?.cancelRequestedAt).toBeDefined();
      expect(new Date(storedRun!.cancelRequestedAt!).getTime()).toBe(new Date(cancelledAt).getTime());
      expect(res!.body.run.status).toBe(storedRun!.status);
      expect(res!.body.run.cancelRequestedAt).toBe(storedRun!.cancelRequestedAt);
      expect(res!.body.run.leaseOwner).toBe(storedRun!.leaseOwner);

      // A cancelling Run stays out of normal polling and is never resurrected as queued.
      expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();

      const taskId = res!.body.task.id;
      const storedTask = await stateStore.getTask(factory.id, taskId);
      expect(storedTask?.status).toBe("in_progress");
      expect(storedTask?.version).toBe(1);
      expect(storedTask?.linkedRunIds).toEqual([runId]);
      expect(res!.body.task.status).toBe(storedTask!.status);
      expect(res!.body.task.version).toBe(storedTask!.version);
      expect(res!.body.task.linkedRunIds).toEqual(storedTask!.linkedRunIds);

      await sse.waitFor((frames) =>
        taskEvents(frames, taskId).some((event) => event.action === "created" && event.version === 1),
      );
      await markAndWait(sse, base, factory.id, "cancel during link");
      expect(eventPairs(taskEvents(sse.frames, taskId))).toEqual([["created", 1]]);

      // The hold has a finite lease: once it lapses, recovery settles the stop as cancelled.
      await stateStore.updateRun(runId, {
        leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
      });
      const recovered = await runEngine.recoverNextRun(runId);
      expect(recovered).not.toBeNull();
      await recovered!.settled;
      const settledRun = await stateStore.getRun(runId);
      expect(settledRun?.status).toBe("cancelled");
      expect(settledRun?.cancelRequestedAt).toBeDefined();
      expect(new Date(settledRun!.cancelRequestedAt!).getTime()).toBe(new Date(cancelledAt).getTime());
      expect(settledRun?.finishedAt).toBeDefined();
    }, 60_000);

    test("an async start returns the linked Task without a post-wake read", async () => {
      const { base, stateStore } = await startEnv(database);
      const factory = await createFactory(base, `Async read ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);

      const originalGetTask = stateStore.getTask.bind(stateStore);
      const originalUpdateTask = stateStore.updateTask.bind(stateStore);
      let linkedTaskId: string | undefined;
      stateStore.updateTask = async (factoryId, taskIdOrKey, patch, expectedVersion) => {
        const updated = await originalUpdateTask(factoryId, taskIdOrKey, patch, expectedVersion);
        if (
          updated &&
          Array.isArray(patch.linkedRunIds) &&
          patch.linkedRunIds.length > 0
        ) {
          linkedTaskId = updated.id;
        }
        return updated;
      };
      stateStore.getTask = async (factoryId, taskIdOrKey) => {
        if (linkedTaskId && taskIdOrKey === linkedTaskId) {
          throw new Error("Unexpected post-wake Task read");
        }
        return originalGetTask(factoryId, taskIdOrKey);
      };
      try {
        const res = await postTask<{ task: TaskRecord; run: { id: string } }>(base, factory.id, {
          title: "Async read-free task",
          start: agentStart("Queue without a post-wake read"),
        });
        expect(res.status).toBe(201);
        expect(linkedTaskId).toBe(res.body.task.id);
        expect(res.body.task.status).toBe("in_progress");
        expect(res.body.task.version).toBe(1);
        expect(res.body.task.linkedRunIds).toEqual([res.body.run.id]);

        await markAndWait(sse, base, factory.id, "async read");
        expect(eventPairs(taskEvents(sse.frames, res.body.task.id))).toEqual([["created", 1]]);
        const stored = await originalGetTask(factory.id, res.body.task.id);
        expect(stored?.status).toBe("in_progress");
        expect(stored?.version).toBe(1);
        expect((await stateStore.getRun(res.body.run.id))?.status).toBe("queued");
      } finally {
        stateStore.getTask = originalGetTask;
        stateStore.updateTask = originalUpdateTask;
      }
    }, 60_000);

    test("plain creation, invalid starts, and existing-Task starts keep their event behavior", async () => {
      const { base } = await startEnv(database);
      const factory = await createFactory(base, `Validation ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);

      const plain = await postTask<{ task: TaskRecord }>(base, factory.id, {
        title: "Plain board task",
      });
      expect(plain.status).toBe(201);
      expect(plain.body.task.version).toBe(0);
      expect(plain.body.task.status).toBe("queued");
      expect(plain.body.task.linkedRunIds).toEqual([]);
      const plainGet = await getTask(base, factory.id, plain.body.task.id);
      expect(plainGet.status).toBe(200);
      expect(plainGet.body.task.version).toBe(0);

      const badWorker = await postTask<{ error?: string }>(base, factory.id, {
        title: "Bad worker",
        start: { ...agentStart("Nope"), worker: "does-not-exist" },
      });
      expect(badWorker.status).toBe(400);
      const badStage = await postTask<{ error?: string }>(base, factory.id, {
        title: "Bad stage",
        start: { kind: "blueprint", startStage: "no_such_stage" },
      });
      expect(badStage.status).toBe(400);

      const started = await postTask<{ task: TaskRecord; run: { id: string } }>(
        base,
        factory.id,
        { title: "Existing task start", start: agentStart("Queue the async agent task") },
      );
      expect(started.status).toBe(201);
      expect(started.body.task.version).toBe(1);
      const existing = await apiPost<{ run: { id: string } }>(
        base,
        `/api/v1/factories/${factory.id}/tasks/${started.body.task.id}/runs`,
        agentStart("Second async agent run"),
      );
      expect(existing.status).toBe(202);

      const markerId = await markAndWait(sse, base, factory.id, "validation");
      expect(eventPairs(taskEvents(sse.frames, plain.body.task.id))).toEqual([["created", 0]]);
      expect(eventPairs(taskEvents(sse.frames, started.body.task.id))).toEqual([
        ["created", 1],
        ["updated", 2],
      ]);
      const eventIds = new Set(
        sse.frames
          .filter((frame) => frame.event === "task_updated")
          .map((frame) => frame.data.payload?.id),
      );
      expect(eventIds).toEqual(new Set([plain.body.task.id, started.body.task.id, markerId]));

      const list = await apiGet<{ tasks: TaskRecord[] }>(
        base,
        `/api/v1/factories/${factory.id}/tasks`,
      );
      expect(list.status).toBe(200);
      expect(list.body.tasks.map((task) => task.id).sort()).toEqual(
        [plain.body.task.id, started.body.task.id, markerId].sort(),
      );
    }, 60_000);

    test("a failed link does not return the unlinked v0 Task as started", async () => {
      const { base, stateStore, runEngine } = await startEnv(database);
      const factory = await createFactory(base, `Link failure ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);

      const originalUpdateTask = stateStore.updateTask.bind(stateStore);
      let failedRunId: string | undefined;
      stateStore.updateTask = async (factoryId, taskIdOrKey, patch, expectedVersion) => {
        if (Array.isArray(patch.linkedRunIds) && patch.linkedRunIds.length > 0) {
          failedRunId = patch.linkedRunIds[0];
          return null;
        }
        return originalUpdateTask(factoryId, taskIdOrKey, patch, expectedVersion);
      };
      try {
        const res = await postTask<{ task?: TaskRecord; error?: string }>(base, factory.id, {
          title: "Link failure task",
          start: agentStart("Fail to link"),
        });
        expect(res.status).toBe(400);
        expect(res.body.task).toBeUndefined();
      } finally {
        stateStore.updateTask = originalUpdateTask;
      }

      await markAndWait(sse, base, factory.id, "link failure");
      const list = await apiGet<{ tasks: TaskRecord[] }>(
        base,
        `/api/v1/factories/${factory.id}/tasks`,
      );
      const failed = list.body.tasks.find((task) => task.title === "Link failure task");
      expect(failed).toBeDefined();
      expect(failed?.version).toBe(0);
      expect(failed?.linkedRunIds).toEqual([]);
      expect(taskEvents(sse.frames, failed!.id)).toEqual([]);

      // Recovery settles the failed-link Run as a cancelled job instead of starting it unlinked.
      expect(failedRunId).toBeDefined();
      const held = await stateStore.getRun(failedRunId!);
      expect(held?.status).toBe("cancelling");
      expect(held?.cancelRequestedAt).toBeDefined();
      expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();
      await stateStore.updateRun(failedRunId!, {
        leaseExpiresAt: new Date(Date.now() - 1_000).toISOString(),
      });
      const recovered = await runEngine.recoverNextRun(failedRunId!);
      expect(recovered).not.toBeNull();
      await recovered!.settled;
      const cancelledRun = await stateStore.getRun(failedRunId!);
      expect(cancelledRun?.status).toBe("cancelled");
      expect(cancelledRun?.cancelRequestedAt).toBe(held?.cancelRequestedAt);
      expect((await stateStore.listRunMessages(failedRunId!)).map((m) => m.status)).toEqual([
        "cancelled",
      ]);
    }, 60_000);

    test("a sync read failure after a successful start leaves the durable Task in place", async () => {
      const { base, stateStore } = await startEnv(database);
      const factory = await createFactory(base, `Read failure ${database}`);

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
        const res = await postTask<{ error?: string; task?: TaskRecord }>(
          base,
          factory.id,
          {
            title: "Read failure task",
            start: agentStart("Complete before the read fails"),
          },
          true,
        );
        expect(res.status).toBe(400);
      } finally {
        stateStore.getTask = originalGetTask;
        stateStore.updateTask = originalUpdateTask;
      }

      expect(startedTaskId).toBeDefined();
      const stored = await originalGetTask(factory.id, startedTaskId!);
      expect(stored?.status).toBe("done");
      expect(stored?.version).toBe(2);
      const listed = await stateStore.listTasks(factory.id, { limit: 200 });
      expect(listed.map((task) => task.id)).toContain(startedTaskId!);
    }, 60_000);
  });
}
