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
import type { BlueprintRunRecord, FactoryRecord, RunRecord, StateStore, TaskRecord } from "@deepagentsdk/factory-protocol";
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
  options: {
    worker?: boolean;
    onRunUpdated?: (run: RunRecord) => void;
    orchestrator?: { leaseTtlMs?: number; blueprintForeman?: "agent" | "rules" };
  } = {},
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
    ...options.orchestrator,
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

  return { base: `http://127.0.0.1:${server.port}`, stateStore, runEngine, orchestrator };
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

async function subscribeFactoryEvents(base: string, factoryId: string, schema: 1 | 2 = 2) {
  const sse = await subscribeSse(
    `${base}/api/events/stream?schema=${schema}&factoryId=${factoryId}`,
  );
  cleanups.push(() => sse.close());
  return sse;
}

type SseSession = Awaited<ReturnType<typeof subscribeFactoryEvents>>;

function taskEventName(schema: 1 | 2): string {
  return schema === 2 ? "task_updated" : "project_task_updated";
}

function taskEvents(frames: SseFrame[], taskId: string, schema: 1 | 2 = 2) {
  const eventName = taskEventName(schema);
  return frames
    .filter((frame) => frame.event === eventName && frame.data.payload?.id === taskId)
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
  schema: 1 | 2 = 2,
): Promise<string> {
  const marker = await postTask<{ task: TaskRecord }>(base, factoryId, {
    title: `Marker ${label}`,
  });
  expect(marker.status).toBe(201);
  const markerId = marker.body.task.id;
  const eventName = taskEventName(schema);
  await sse.waitFor((frames) =>
    frames.some(
      (frame) =>
        frame.event === eventName &&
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

      const blueprint = await apiPost<{ run: BlueprintRunRecord }>(
        base,
        `/api/v1/factories/${factory.id}/tasks/${plain.body.task.id}/runs?sync=true`,
        blueprintStart("Add a database schema migration for user preferences"),
      );
      expect(blueprint.status).toBe(202);
      expect(blueprint.body.run.status).toBe("waiting_on_gate");
      const markerId = await markAndWait(sse, base, factory.id, "validation");
      expect(eventPairs(taskEvents(sse.frames, plain.body.task.id))).toEqual([
        ["created", 0],
        ["updated", 1],
        ["updated", 2],
      ]);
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

  describe(`Blueprint starts with a new Task (${database})`, () => {
    const start = blueprintStart("Add a database schema migration for user preferences");
    const idle = "2020-01-01T00:00:00.000Z";

    async function setup(options?: Parameters<typeof startEnv>[1]) {
      const env = await startEnv(database, options);
      const factory = await createFactory(env.base, `Blueprint start ${database}`);
      const sse = await subscribeFactoryEvents(env.base, factory.id);
      const launch = (title: string, sync = false) =>
        postTask<{ task: TaskRecord; run: BlueprintRunRecord }>(
          env.base, factory.id, { title, start }, sync,
        );
      return { ...env, factoryId: factory.id, sse, launch };
    }

    // Pause only the first link. Updates from a competing stop or recovery use the real store.
    function duringLink(store: StateStore, when: "before" | "after", action: (id: string) => Promise<void>) {
      const update = store.updateTask.bind(store);
      store.updateTask = async (factoryId, key, patch, version) => {
        const id = patch.linkedRunIds?.[0];
        if (!id) return update(factoryId, key, patch, version);
        store.updateTask = update;
        if (when === "before") await action(id);
        const saved = await update(factoryId, key, patch, version);
        if (when === "after") await action(id);
        return saved;
      };
    }

    for (const sync of [false, true]) {
      const mode = sync ? "sync" : "async";
      test(`${mode} recovery skips an idle Blueprint on both sides of the link write`, async () => {
        const { base, stateStore, orchestrator, factoryId, sse, launch } = await setup();
        const legacy = await subscribeFactoryEvents(base, factoryId, 1);
        for (const when of ["before", "after"] as const) {
          let claimed: string | null | undefined;
          duringLink(stateStore, when, async (id) => {
            await stateStore.updateBlueprintRun(id, { updatedAt: idle });
            const recovery = await orchestrator.recoverNextTask();
            if (recovery) await recovery.outcome;
            claimed = recovery?.blueprintRunId ?? null;
          });
          const res = await launch(`${mode} ${when}`, sync);
          expect(claimed).toBeNull();
          expect(res.status).toBe(201);
          const { task, run } = res.body;
          expect(task).toMatchObject({
            status: sync ? "needs_you" : "in_progress",
            version: sync ? 2 : 1,
            linkedRunIds: [run.id],
          });
          await sse.waitFor((frames) => taskEvents(frames, task.id).length >= 2, 30_000);
          const fresh = await getTask(base, factoryId, task.id);
          expect(fresh.body.task).toMatchObject({ status: "needs_you", version: 2, linkedRunIds: [run.id] });
          if (sync) expect(fresh.body.task).toEqual(task);
          expect((await stateStore.getBlueprintRun(run.id))?.status).toBe("waiting_on_gate");
          for (const [stream, schema] of [[sse, 2], [legacy, 1]] as const) {
            await markAndWait(stream, base, factoryId, when, schema);
            expect(taskEvents(stream.frames, task.id, schema)).toEqual([
              { action: "created", version: 1, status: "in_progress" },
              { action: "updated", version: 2, status: "needs_you" },
            ]);
          }
        }
      }, 90_000);
    }

    test("the reservation includes the Task attachments before the link is published", async () => {
      const { base, stateStore, runEngine, factoryId } = await setup();
      const { document } = await runEngine.getFactoryLibrary().writeDocument({
        factoryId,
        path: "media/attachments/diagram.png",
        content: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        contentType: "image/png",
        authorKind: "human",
      });
      const attachments = [{ path: document.path, contentType: "image/png", sizeBytes: document.sizeBytes }];
      let reserved: BlueprintRunRecord | null = null;
      duringLink(stateStore, "before", async (id) => {
        reserved = await stateStore.getBlueprintRun(id);
      });
      const res = await postTask<{ task: TaskRecord; run: BlueprintRunRecord }>(
        base, factoryId, { title: "Check the diagram", attachments, start }, true,
      );
      expect(res.status).toBe(201);
      expect(reserved).toMatchObject({ awaitingTaskCreation: true, attachments });
      expect(res.body.task).toMatchObject({ attachments, linkedRunIds: [res.body.run.id], status: "needs_you" });
      expect(res.body.run.attachments).toEqual(attachments);
      expect(res.body.run.awaitingTaskCreation).toBeUndefined();
    }, 60_000);

    test("a live server renews its start while linking and releases it for normal recovery", async () => {
      const { base, stateStore, orchestrator, factoryId, sse, launch } = await setup({
        orchestrator: { leaseTtlMs: 1_000 },
      });
      const renew = stateStore.renewBlueprintRunLease.bind(stateStore);
      let renewed: string | undefined;
      duringLink(stateStore, "before", async (id) => {
        stateStore.renewBlueprintRunLease = async (...args) => {
          const ok = await renew(...args);
          if (ok && args[0] === id) renewed = id;
          return ok;
        };
        await waitUntil(() => renewed === id, 5_000);
      });
      // Simulate a server that cannot begin execution after it publishes the Task.
      const lease = stateStore.leaseBlueprintRun.bind(stateStore);
      stateStore.leaseBlueprintRun = async () => false;
      const res = await launch("Resume a released start", true);
      stateStore.leaseBlueprintRun = lease;
      expect(res.status).toBe(201);
      const { task, run } = res.body;
      expect(renewed).toBe(run.id);
      expect(run.status).toBe("queued");
      await stateStore.updateBlueprintRun(run.id, { updatedAt: idle });
      const recovery = await orchestrator.recoverNextTask();
      expect(recovery?.blueprintRunId).toBe(run.id);
      expect((await recovery!.outcome).task.status).toBe("waiting_on_gate");
      await markAndWait(sse, base, factoryId, "resumed");
      expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1], ["updated", 2]]);
    }, 60_000);

    test("a stop prevents execution and only a published start can be retried", async () => {
      const { base, stateStore, factoryId, sse, launch } = await setup();
      for (const when of ["before", "after"] as const) {
        const retry = (id: string) =>
          apiPost<{ run: BlueprintRunRecord }>(base, `/api/v1/runs/${id}/retry?sync=true`, {});
        let early: number | undefined;
        duringLink(stateStore, when, async (id) => {
          const stop = await apiPost(base, `/api/v1/runs/${id}/cancel`, {});
          // A stale publisher must not make a stopped, unannounced Run retryable.
          await stateStore.releaseBlueprintRunStart(id, "another-server");
          if (stop.status === 202) early = (await retry(id)).status;
        });
        const res = await launch(`Stopped ${when} link`);
        expect(early).toBe(409);
        expect(res.status).toBe(201);
        const { task, run } = res.body;
        expect(run.status).toBe("cancelled");
        expect(await stateStore.listRunsForBlueprintRun(run.id)).toEqual([]);
        expect(task).toMatchObject({ version: 1, linkedRunIds: [run.id] });
        const retried = await retry(run.id);
        expect(retried.status).toBe(200);
        expect(retried.body.run.status).toBe("waiting_on_gate");
        await markAndWait(sse, base, factoryId, when);
        expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1], ["updated", 2]]);
      }
    }, 90_000);

    test("follow-ups cannot start or revive the foreman before Task creation", async () => {
      const { base, stateStore, launch } = await setup({ orchestrator: { blueprintForeman: "agent" } });
      const reply = (id: string, sync = true) =>
        apiPost<{ run: RunRecord }>(base, `/api/v1/runs/${id}/followups${sync ? "?sync=true" : ""}`, {
          content: "Describe the plan",
        });
      const early: number[] = [];
      let foremanId = "";
      duringLink(stateStore, "after", async (id) => {
        const [foreman] = await stateStore.listRunsForBlueprintRun(id);
        foremanId = foreman!.id;
        early.push((await reply(id)).status, (await reply(foremanId, false)).status);
        await apiPost(base, `/api/v1/runs/${id}/cancel`, {});
        early.push((await reply(foremanId)).status);
      });
      const res = await launch("Reply while linking");
      expect(early).toEqual([409, 409, 409]);
      expect(res.status).toBe(201);
      expect(res.body.run.status).toBe("cancelled");
      const turns = await stateStore.listRunMessages(foremanId);
      expect(turns.map((message) => message.status)).toEqual(["cancelled"]);
      expect((await stateStore.getRun(foremanId))?.status).toBe("cancelled");

      const published = await reply(foremanId);
      expect(published.status).toBe(200);
      expect(published.body.run.status).toBe("succeeded");
    }, 60_000);

    test("a stop before foreman intake leaves no work for an independent worker", async () => {
      const { base, stateStore, runEngine, factoryId, sse, launch } = await setup({
        orchestrator: { blueprintForeman: "agent" },
      });
      const enqueue = runEngine.enqueueRun.bind(runEngine);
      let stopped: number | undefined;
      let escaped: RunRecord | null = null;
      runEngine.enqueueRun = async (request, opts) => {
        runEngine.enqueueRun = enqueue;
        stopped = (await apiPost(base, `/api/v1/runs/${request.blueprintRunId}/cancel`, {})).status;
        try {
          return await enqueue(request, opts);
        } finally {
          // Poll before the orchestrator can try to repair a late insert.
          escaped = await stateStore.claimNextRunnableRun("standalone-worker", 60_000);
        }
      };
      const res = await launch("Stop during foreman intake");
      expect(stopped).toBe(202);
      expect(escaped).toBeNull();
      expect(res.status).toBe(201);
      const { task, run } = res.body;
      expect(run.status).toBe("cancelled");
      expect(await stateStore.listRunsForBlueprintRun(run.id)).toEqual([]);
      await markAndWait(sse, base, factoryId, "stopped");
      expect(eventPairs(taskEvents(sse.frames, task.id))).toEqual([["created", 1]]);
    }, 60_000);

    for (const failure of ["failed intake", "failed link", "expired start"] as const) {
      test(`${failure} cancels the foreman and its message without an early Task update`, async () => {
        const { base, stateStore, orchestrator, factoryId, sse, launch } = await setup({
          orchestrator: { blueprintForeman: "agent" },
        });
        const create = stateStore.createBlueprintRun.bind(stateStore);
        let owner: string | undefined;
        let runId: string | undefined;
        stateStore.createBlueprintRun = async (task, hold) => {
          owner = hold?.owner;
          runId = task.id;
          return create(task, hold);
        };
        if (failure === "failed intake") {
          stateStore.updateSession = async () => {
            throw new Error("Failed to associate the foreman with its session");
          };
        } else if (failure === "failed link") {
          const update = stateStore.updateTask.bind(stateStore);
          stateStore.updateTask = async (...args) => args[2].linkedRunIds ? null : update(...args);
        } else {
          duringLink(stateStore, "after", async (id) => {
            await stateStore.renewBlueprintRunLease(id, owner!, 0);
            const recovery = await orchestrator.recoverNextTask();
            if (recovery) await recovery.outcome;
          });
        }
        const res = await launch(failure);
        expect(res.status).toBe(failure === "expired start" ? 201 : 400);
        expect(owner).toBeDefined();
        expect((await stateStore.getBlueprintRun(runId!))?.status).toBe("cancelled");
        const runs = await stateStore.listRunsForBlueprintRun(runId!);
        expect(runs).toHaveLength(1);
        expect(runs[0]?.status).toBe("cancelled");
        expect((await stateStore.listRunMessages(runs[0]!.id))[0]?.status).toBe("cancelled");
        expect(await stateStore.claimNextRunnableRun("other-worker", 60_000)).toBeNull();
        expect(await orchestrator.recoverNextTask()).toBeNull();
        const [task] = await stateStore.listTasks(factoryId);
        await markAndWait(sse, base, factoryId, failure);
        if (failure === "failed intake") {
          expect(task).toBeUndefined();
        } else if (failure === "failed link") {
          expect(task).toMatchObject({ version: 0, linkedRunIds: [] });
          expect(taskEvents(sse.frames, task!.id)).toEqual([]);
        } else {
          expect(res.body.run.status).toBe("cancelled");
          expect(task).toMatchObject({ version: 1, linkedRunIds: [runId] });
          expect(eventPairs(taskEvents(sse.frames, task!.id))).toEqual([["created", 1]]);
        }
      }, 60_000);
    }
  });
}
