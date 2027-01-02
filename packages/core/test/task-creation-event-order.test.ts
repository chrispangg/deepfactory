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

/** Both adapters can expire a lease through its owner without sleeping or editing timestamps. */
async function expireLease(store: StateStore, runId: string) {
  const run = await store.getRun(runId);
  if (!run?.leaseOwner) throw new Error(`Expected a lease for ${runId}`);
  expect(await store.renewRunLease(runId, run.leaseOwner, 0)).toBe(true);
}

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

    for (const sync of [false, true]) {
      const mode = sync ? "sync" : "async";

      test(`${mode} Agent keeps its queued notifications and cannot be polled before linking`, async () => {
        const updates: RunRecord[] = [];
        const { base, stateStore, runEngine } = await startEnv(database, {
          onRunUpdated: (run) => updates.push(run),
        });
        const factory = await createFactory(base, `Poll ${mode} ${database}`);
        const sse = await subscribeFactoryEvents(base, factory.id);
        const update = stateStore.updateTask.bind(stateStore);
        const polls: Array<string | null> = [];
        stateStore.updateTask = async (id, key, patch, version) => {
          if (patch.linkedRunIds?.length) {
            const claimed = await stateStore.claimNextRunnableRun("other-poller", 60_000);
            polls.push(claimed?.id ?? null);
            if (claimed) await runEngine.executeRun(claimed.id, "other-poller");
          }
          return update(id, key, patch, version);
        };

        const res = await postTask<{ task: TaskRecord; run: RunRecord }>(
          base,
          factory.id,
          { title: "Poll before link", start: agentStart("Review changes") },
          sync,
        );
        stateStore.updateTask = update;
        expect(res.status).toBe(201);
        expect(polls).toEqual([null]);
        const { task, run } = res.body;
        const messages = await stateStore.listRunMessages(run.id);
        const events = (await stateStore.listEvents({ runId: run.id })).map(({ event }) => event);
        expect(messages).toHaveLength(1);
        expect(messages[0]?.status).toBe(sync ? "completed" : "queued");
        expect(events[0]).toMatchObject({ kind: "user_message", messageId: messages[0]!.id });
        expect(events[1]).toMatchObject({ kind: "run_status", status: "queued" });
        const statuses: RunRecord["status"][] = sync ? ["queued", "running", "succeeded"] : ["queued"];
        expect(events.filter((e) => e.kind === "run_status").map((e) => e.status)).toEqual(statuses);
        expect(updates.map((r) => r.status)).toEqual(statuses);
        expect(updates[0]?.leaseOwner).toBeUndefined();
        expect(updates[0]?.leaseExpiresAt).toBeUndefined();
        const stored = await stateStore.getRun(run.id);
        expect(run.status).toBe(sync ? "succeeded" : "queued");
        expect(stored?.status).toBe(run.status);
        expect(run.leaseOwner).toBeUndefined();
        expect(run.leaseExpiresAt).toBeUndefined();
        expect(stored?.leaseOwner).toBeUndefined();
        expect(stored?.leaseExpiresAt).toBeUndefined();
        expect(stored?.inputs).toEqual(run.inputs);
        expect(stored?.cancelRequestedAt).toBeUndefined();
        expect(task.status).toBe(sync ? "done" : "in_progress");
        expect(task.version).toBe(sync ? 2 : 1);
        expect(task.linkedRunIds).toEqual([run.id]);
        expect(await stateStore.getTask(factory.id, task.id)).toMatchObject({
          status: task.status,
          version: task.version,
          linkedRunIds: [run.id],
        });

        const claimed = await stateStore.claimNextRunnableRun("other-poller", 60_000);
        if (sync) {
          expect(claimed).toBeNull();
        } else {
          expect(claimed?.id).toBe(run.id);
          await runEngine.executeRun(run.id, "other-poller");
        }
        expect(await stateStore.getTask(factory.id, task.id)).toMatchObject({ status: "done", version: 2 });
        await markAndWait(sse, base, factory.id, mode);
        expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1], ["updated", 2]]);
      }, 60_000);

      test(`${mode} Agent honors a stop while the Task link is being saved`, async () => {
        const { base, stateStore } = await startEnv(database);
        const factory = await createFactory(base, `Stop ${mode} ${database}`);
        const sse = await subscribeFactoryEvents(base, factory.id);
        const update = stateStore.updateTask.bind(stateStore);
        let stopped: RunRecord | undefined;
        stateStore.updateTask = async (id, key, patch, version) => {
          const saved = await update(id, key, patch, version);
          const runId = patch.linkedRunIds?.[0];
          if (saved && runId && !stopped) {
            const stop = await apiPost<{ run: RunRecord }>(base, `/api/v1/runs/${runId}/cancel`, {});
            expect(stop.status).toBe(202);
            stopped = stop.body.run;
          }
          return saved;
        };
        const res = await postTask<{ task: TaskRecord; run: RunRecord }>(
          base,
          factory.id,
          { title: "Stopped while linking", start: agentStart("Stop before work begins") },
          sync,
        );
        stateStore.updateTask = update;
        expect(res.status).toBe(201);
        const { task, run } = res.body;
        expect(stopped?.id).toBe(run.id);
        expect(stopped?.cancelRequestedAt).toBeDefined();
        expect(run.status).toBe("cancelled");
        expect(run.finishedAt).toBeDefined();
        expect(run.cancelRequestedAt).toBe(stopped!.cancelRequestedAt);
        expect(run.leaseOwner).toBeUndefined();
        expect(await stateStore.getRun(run.id)).toMatchObject({
          status: "cancelled",
          cancelRequestedAt: run.cancelRequestedAt,
        });
        expect((await stateStore.listRunMessages(run.id))[0]?.status).toBe("cancelled");
        expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();
        expect(task).toMatchObject({ status: "in_progress", version: 1, linkedRunIds: [run.id] });
        expect(await stateStore.getTask(factory.id, task.id)).toMatchObject({
          status: task.status,
          version: task.version,
          linkedRunIds: task.linkedRunIds,
        });
        await markAndWait(sse, base, factory.id, mode);
        expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1]]);
      }, 60_000);
    }

    test("a late first message cannot re-announce a cancelled start as queued", async () => {
      const { base, stateStore, runEngine } = await startEnv(database);
      const factory = await createFactory(base, `Late message ${database}`);
      const append = stateStore.appendRunMessage.bind(stateStore);
      let runId: string | undefined;
      stateStore.appendRunMessage = async (message) => {
        runId = message.runId;
        await expireLease(stateStore, runId);
        await (await runEngine.recoverNextRun(runId))!.settled;
        return append(message);
      };
      const res = await postTask(base, factory.id, {
        title: "Slow first message",
        start: agentStart("The server stops while saving the first message"),
      });
      expect(res.status).toBe(400);
      expect(runId).toBeDefined();
      expect((await stateStore.getRun(runId!))?.status).toBe("cancelled");
      expect((await stateStore.listRunMessages(runId!))[0]?.status).toBe("cancelled");
      const events = (await stateStore.listEvents({ runId })).map(({ event }) => event);
      expect(events.filter((e) => e.kind === "run_status").map((e) => e.status)).toEqual(["cancelled"]);
      expect(await stateStore.listTasks(factory.id)).toHaveLength(0);
    }, 60_000);

    test("recovery cannot start work before creation, even if the link was already saved", async () => {
      const { base, stateStore, runEngine } = await startEnv(database);
      const factory = await createFactory(base, `Cut-off start ${database}`);
      const sse = await subscribeFactoryEvents(base, factory.id);
      const update = stateStore.updateTask.bind(stateStore);

      for (const position of ["before", "after"]) {
        stateStore.updateTask = async (id, key, patch, version) => {
          const runId = patch.linkedRunIds?.[0];
          if (!runId) return update(id, key, patch, version);
          stateStore.updateTask = update;
          const saved = position === "after" ? await update(id, key, patch, version) : null;
          await expireLease(stateStore, runId);
          const recovery = await runEngine.recoverNextRun(runId);
          expect(recovery).not.toBeNull();
          await recovery!.settled;
          return saved ?? update(id, key, patch, version);
        };
        const res = await postTask<{ task: TaskRecord; run: RunRecord }>(base, factory.id, {
          title: `Lease expired ${position} saving the link`,
          start: agentStart("Never execute an unannounced start"),
        });
        expect(res.status).toBe(201);
        const { task, run } = res.body;
        expect(run.status).toBe("cancelled");
        expect(run.leaseOwner).toBeUndefined();
        expect((await stateStore.listRunMessages(run.id))[0]?.status).toBe("cancelled");
        expect(await stateStore.claimNextRunnableRun("other-worker", 60_000)).toBeNull();
        await markAndWait(sse, base, factory.id, position);
        expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1]]);
      }

      // Once announced and released, an interrupted worker still follows normal recovery.
      const started = await postTask<{ run: RunRecord }>(base, factory.id, {
        title: "Published start",
        start: agentStart("Recover after publication"),
      });
      const runId = started.body.run.id;
      expect((await stateStore.claimNextRunnableRun("first-worker", 0))?.id).toBe(runId);
      await (await runEngine.recoverNextRun(runId))!.settled;
      expect((await stateStore.claimNextRunnableRun("second-worker", 60_000))?.id).toBe(runId);
    }, 60_000);

    test("a new lease owner keeps the Run when the link finishes", async () => {
      const { base, stateStore } = await startEnv(database);
      const factory = await createFactory(base, `Lease takeover ${database}`);
      const update = stateStore.updateTask.bind(stateStore);
      stateStore.updateTask = async (id, key, patch, version) => {
        const saved = await update(id, key, patch, version);
        const runId = patch.linkedRunIds?.[0];
        if (runId) {
          await expireLease(stateStore, runId);
          expect((await stateStore.claimCutOffRun("other-server", 60_000, runId))?.id).toBe(runId);
        }
        return saved;
      };
      const res = await postTask<{ run: RunRecord }>(base, factory.id, {
        title: "Lease takeover",
        start: agentStart("Work moved to another server"),
      });
      expect(res.status).toBe(201);
      expect((await stateStore.getRun(res.body.run.id))?.leaseOwner).toBe("other-server");
      expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();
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

      // An unlinked Run must neither restart nor add its own link during cancellation.
      expect(failedRunId).toBeDefined();
      const held = await stateStore.getRun(failedRunId!);
      expect(held?.cancelRequestedAt).toBeDefined();
      if (held?.leaseOwner) {
        await expireLease(stateStore, held.id);
        await (await runEngine.recoverNextRun(held.id))?.settled;
      }
      expect((await stateStore.getRun(failedRunId!))?.status).toBe("cancelled");
      expect((await stateStore.listRunMessages(failedRunId!))[0]?.status).toBe("cancelled");
      expect(await stateStore.claimNextRunnableRun("other-poller", 60_000)).toBeNull();
      await markAndWait(sse, base, factory.id, "link failure after recovery");
      expect(taskEvents(sse.frames, failed!.id)).toEqual([]);
      expect((await stateStore.getTask(factory.id, failed!.id))?.linkedRunIds).toEqual([]);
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
