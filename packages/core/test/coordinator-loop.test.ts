import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { CoordinatorEventRecord, FactoryRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  CoordinatorLoop,
  startControlPlaneServer,
  type CoordinatorTurnInput,
  type CoordinatorTurnRunner,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createEnv(opts?: { debounceMs?: number; workerConcurrency?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-coord-loop-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider();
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
    concurrency: opts?.workerConcurrency ?? 4,
    coordinatorDebounceMs: opts?.debounceMs ?? 120,
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    coordinatorDebounceMs: opts?.debounceMs ?? 120,
  });

  return { dir, factory: compiled.factory, stateStore, artifactStore, runEngine, orchestrator };
}

async function createFactory(
  stateStore: SqliteStateStore,
  id: string,
  status: FactoryRecord["status"] = "active",
): Promise<FactoryRecord> {
  const now = new Date().toISOString();
  return stateStore.createFactory({
    id,
    name: `Workspace ${id}`,
    definitionMode: "auto",
    repos: [],
    status,
    createdAt: now,
    updatedAt: now,
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("CoordinatorLoop & lifecycle wake hooks", () => {
  test("coalesces 5 simultaneous child_run_finished completions into 1 Foreman turn", async () => {
    // A wider window than the 120ms used elsewhere: on a busy CI box the five runs can finish
    // hundreds of milliseconds apart, and the first turn has to catch all five of them anyway.
    const { stateStore, runEngine } = createEnv({ debounceMs: 1_000 });
    const ws = await createFactory(stateStore, "ws-coalesce");

    const turns: Array<{ factoryId: string; events: CoordinatorEventRecord[] }> = [];
    const runner: CoordinatorTurnRunner = {
      async runTurn(input) {
        turns.push({ factoryId: input.workspace.id, events: input.events });
      },
    };

    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: runner,
      // Polling often enough to race the debounce window proves poll ticks cannot claim
      // the earliest event before the rest of the burst becomes available.
      pollIntervalMs: 25,
    });
    cleanups.push(() => loop.stop());
    runEngine.setCoordinatorWakeCallback((_wsId, delayMs) => loop.wake(delayMs));
    loop.start();

    // Enqueue and execute 5 independent workspace worker runs concurrently
    const runIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { run } = await runEngine.enqueueRun({
        prompt: `Parallel task #${i + 1}`,
        worker: "implementer",
        factoryId: ws.id,
      });
      runIds.push(run.id);
    }

    await Promise.all(
      runIds.map(async (id, index) => {
        if (index > 0) await Bun.sleep(index * 100);
        await runEngine.executeRun(id, `test-worker-${id}`);
      }),
    );

    // Before debounce window expires, no turn should have executed yet
    expect(turns).toHaveLength(0);

    // Wait for the debounced coalesced turn to complete
    await waitUntil(() => turns.length >= 1, 5_000);
    await loop.waitForIdle();
    // Give any stray second wake a brief moment to prove it does NOT fire
    await Bun.sleep(80);

    expect(turns).toHaveLength(1);
    expect(turns[0]!.factoryId).toBe(ws.id);
    expect(turns[0]!.events).toHaveLength(5);
    expect(turns[0]!.events.every((e) => e.kind === "child_run_finished")).toBe(true);
    const finishedRunIds = turns[0]!.events.map((e) => String(e.payload.runId)).sort();
    expect(finishedRunIds).toEqual([...runIds].sort());

    const doneEvents = await stateStore.listCoordinatorEvents(ws.id, { status: "done" });
    expect(doneEvents).toHaveLength(5);
  });

  test("wakes immediately (0ms) for user_message without waiting for background debounce", async () => {
    const { stateStore, artifactStore, runEngine, orchestrator, factory } = createEnv({
      debounceMs: 10_000,
    });
    const ws = await createFactory(stateStore, "ws-immediate");

    const turns: CoordinatorTurnInput[] = [];
    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn(input) {
          turns.push(input);
        },
      },
      // Long poll interval proves immediate wake(0) drives execution instead of waiting for poll
      pollIntervalMs: 10_000,
    });

    const server = startControlPlaneServer({
      factory,
      stateStore,
      artifactStore,
      orchestrator,
      runEngine,
      coordinatorLoop: loop,
      enableCron: false,
      port: 0,
    });
    cleanups.push(async () => {
      server.stop(true);
      await loop.stop();
    });

    const tStart = Date.now();
    const res = await fetch(`http://127.0.0.1:${server.port}/api/v1/workspaces/${ws.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Kick off the auth migration" }),
    });
    expect(res.status).toBe(202);

    await waitUntil(() => turns.length === 1, 1_500);
    const elapsed = Date.now() - tStart;
    expect(elapsed).toBeLessThan(1_000);
    expect(turns[0]!.events).toHaveLength(1);
    expect(turns[0]!.events[0]!.kind).toBe("user_message");
  });

  test("BlueprintOrchestrator emits deduplicated blueprint_gate_opened and blueprint_task_finished events", async () => {
    const { stateStore, orchestrator, factory } = createEnv({ debounceMs: 0 });
    const ws = await createFactory(stateStore, "ws-blueprint");

    const task = await orchestrator.startTask(factory, {
      prompt: "Build audited payment service",
      factoryId: ws.id,
      triggerSource: "coordinator",
    });
    expect(task.factoryId).toBe(ws.id);

    // Run until sample-factory's schema_signoff gate opens
    const pausedOutcome = await orchestrator.runUntilBlocked(task.id);
    expect(pausedOutcome.task.status).toBe("waiting_on_gate");
    expect(pausedOutcome.openGate).toBeDefined();

    const gateEvents = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    expect(gateEvents.some((e) => e.kind === "blueprint_gate_opened")).toBe(true);
    const gateEv = gateEvents.find((e) => e.kind === "blueprint_gate_opened")!;
    expect(gateEv.payload.blueprintRunId).toBe(task.id);
    expect(gateEv.payload.gateId).toBe(pausedOutcome.openGate!.id);

    // Re-running runUntilBlocked while paused must NOT duplicate the gate_opened event
    await orchestrator.runUntilBlocked(task.id);
    const afterReRun = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    expect(afterReRun.filter((e) => e.kind === "blueprint_gate_opened")).toHaveLength(1);

    // Human answers gate -> Blueprint runs to completion -> emits blueprint_task_finished
    await orchestrator.respondToGate(pausedOutcome.openGate!.id, {
      answer: "approve",
      answeredBy: "chris",
    });
    const finalOutcome = await orchestrator.runUntilBlocked(task.id);
    expect(finalOutcome.task.status).toBe("completed");

    const allEvents = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    const finishEvent = allEvents.find((e) => e.kind === "blueprint_task_finished");
    expect(finishEvent).toBeDefined();
    expect(finishEvent!.payload.blueprintRunId).toBe(task.id);
    expect(finishEvent!.payload.status).toBe("completed");

    // Also verify stopBlueprintRun emits blueprint_task_finished with status='cancelled'
    const cancelledTask = await orchestrator.startTask(factory, {
      prompt: "Task to cancel",
      factoryId: ws.id,
      triggerSource: "coordinator",
    });
    await orchestrator.stopBlueprintRun(cancelledTask.id);
    const afterCancel = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    const cancelEv = afterCancel.find(
      (e) => e.kind === "blueprint_task_finished" && e.payload.blueprintRunId === cancelledTask.id,
    );
    expect(cancelEv).toBeDefined();
    expect(cancelEv!.payload.status).toBe("cancelled");
  });

  test("skips paused workspaces until resumed", async () => {
    const { stateStore } = createEnv();
    const ws = await createFactory(stateStore, "ws-paused", "paused");

    const now = new Date().toISOString();
    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { content: "Queued while paused" },
      availableAt: now,
      createdAt: now,
    });

    const turns: CoordinatorTurnInput[] = [];
    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn(input) {
          turns.push(input);
        },
      },
      pollIntervalMs: 30,
    });
    cleanups.push(() => loop.stop());
    loop.start();

    await Bun.sleep(120);
    expect(turns).toHaveLength(0);
    expect((await stateStore.listCoordinatorEvents(ws.id, { status: "pending" })).length).toBe(1);

    // Resume workspace -> queued event runs cleanly
    await stateStore.updateFactory(ws.id, { status: "active" });
    loop.wake(0);
    await waitUntil(() => turns.length === 1, 2_000);
    expect(turns[0]!.workspace.id).toBe(ws.id);
  });

  test("rate-limit circuit breaker trips cleanly and resumes after wake window rolls over", async () => {
    const { stateStore } = createEnv();
    const ws = await createFactory(stateStore, "ws-ratelimit");

    let fakeNowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const turns: string[] = [];
    const rateLimitedEvents: Array<{ retryAt: string; count: number }> = [];

    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn(input) {
          turns.push(input.events.map((e) => e.id).join(","));
        },
      },
      maxWakesPerHour: 2,
      wakeWindowMs: 60_000,
      pollIntervalMs: 60_000,
      now: () => fakeNowMs,
      onRateLimited: ({ events, retryAt }) => {
        rateLimitedEvents.push({ retryAt, count: events.length });
      },
    });
    cleanups.push(() => loop.stop());
    loop.start();

    // Wake 1 -> runs
    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { n: 1 },
      availableAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
    });
    await loop.tick();
    await loop.waitForIdle();
    expect(turns).toHaveLength(1);

    // Wake 2 -> runs (hits cap of 2)
    fakeNowMs += 5_000;
    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { n: 2 },
      availableAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
    });
    await loop.tick();
    await loop.waitForIdle();
    expect(turns).toHaveLength(2);

    // Wake 3 within same window -> circuit breaker trips, defers to window reset
    fakeNowMs += 5_000;
    const ev3 = await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { n: 3 },
      availableAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
    });
    await loop.tick();
    await loop.waitForIdle();

    expect(turns).toHaveLength(2);
    expect(rateLimitedEvents).toHaveLength(1);
    const pendingAfterTrip = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    expect(pendingAfterTrip.map((e) => e.id)).toEqual([ev3!.id]);
    expect(pendingAfterTrip[0]!.errorMessage).toContain("wake rate limit");

    // Advance fake clock past wakeWindowMs (60s from first wake) -> Wake 3 now executes!
    fakeNowMs = Date.parse("2026-12-26T10:01:01.000Z");
    await loop.tick();
    await loop.waitForIdle();

    expect(turns).toHaveLength(3);
    expect(await stateStore.listCoordinatorEvents(ws.id, { status: "pending" })).toHaveLength(0);
  });

  test("backs off failed events up to maxAttempts and then permanently marks them failed", async () => {
    const { stateStore } = createEnv();
    const ws = await createFactory(stateStore, "ws-backoff");

    let fakeNowMs = Date.parse("2026-12-26T11:00:00.000Z");
    let attemptsSeen = 0;
    const failures: Array<{ exhausted: boolean; error: string }> = [];

    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn() {
          attemptsSeen += 1;
          throw new Error("upstream model 503");
        },
      },
      maxAttempts: 3,
      retryBaseDelayMs: 1_000,
      pollIntervalMs: 60_000,
      now: () => fakeNowMs,
      onTurnFailed: ({ exhausted, error }) => failures.push({ exhausted, error }),
    });
    cleanups.push(() => loop.stop());
    loop.start();

    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { content: "flaky" },
      availableAt: new Date(fakeNowMs).toISOString(),
      createdAt: new Date(fakeNowMs).toISOString(),
    });

    // Attempt 1 -> backs off 1000ms
    await loop.tick();
    await loop.waitForIdle();
    expect(attemptsSeen).toBe(1);
    expect(failures[0]!.exhausted).toBe(false);

    // Before backoff expires -> does not retry
    fakeNowMs += 500;
    await loop.tick();
    await loop.waitForIdle();
    expect(attemptsSeen).toBe(1);

    // Attempt 2 -> backs off 2000ms
    fakeNowMs += 600;
    await loop.tick();
    await loop.waitForIdle();
    expect(attemptsSeen).toBe(2);
    expect(failures[1]!.exhausted).toBe(false);

    // Attempt 3 -> exhausted -> permanently marked failed
    fakeNowMs += 2_100;
    await loop.tick();
    await loop.waitForIdle();
    expect(attemptsSeen).toBe(3);
    expect(failures[2]!.exhausted).toBe(true);

    const failed = await stateStore.listCoordinatorEvents(ws.id, { status: "failed" });
    expect(failed).toHaveLength(1);
    expect(failed[0]!.attempts).toBe(3);
    expect(failed[0]!.errorMessage).toContain("upstream model 503");
  });

  test("uses a dedicated RunSlots lane isolated from saturated coding worker slots", async () => {
    const { stateStore, runEngine } = createEnv({ workerConcurrency: 1 });
    const ws = await createFactory(stateStore, "ws-isolated-lane");

    // Saturate CloudAgentRunEngine's worker RunSlots completely
    const occupiedWorkerSlot = await runEngine.slots.take();
    expect(occupiedWorkerSlot).not.toBeNull();
    cleanups.push(() => occupiedWorkerSlot?.release());

    const turns: string[] = [];
    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn(input) {
          turns.push(input.workspace.id);
        },
      },
      maxConcurrentTurns: 2,
      pollIntervalMs: 25,
    });
    cleanups.push(() => loop.stop());
    loop.start();

    const now = new Date().toISOString();
    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { content: "Worker lane is full, Foreman must still respond!" },
      availableAt: now,
      createdAt: now,
    });

    await waitUntil(() => turns.length === 1, 1_500);
    expect(turns).toEqual([ws.id]);
  });

  test("multi-replica leases serialize turns per workspace and prevent double-execution", async () => {
    const { stateStore } = createEnv();
    const ws = await createFactory(stateStore, "ws-replica");

    let activeInWorkspace = 0;
    let maxConcurrent = 0;
    const processedEventIds: string[] = [];

    const makeRunner = (): CoordinatorTurnRunner => ({
      async runTurn(input) {
        activeInWorkspace += 1;
        maxConcurrent = Math.max(maxConcurrent, activeInWorkspace);
        await Bun.sleep(60);
        for (const ev of input.events) processedEventIds.push(ev.id);
        activeInWorkspace -= 1;
      },
    });

    const loopA = new CoordinatorLoop({
      stateStore,
      turnRunner: makeRunner(),
      workerId: "replica-a",
      pollIntervalMs: 15,
    });
    const loopB = new CoordinatorLoop({
      stateStore,
      turnRunner: makeRunner(),
      workerId: "replica-b",
      pollIntervalMs: 15,
    });
    cleanups.push(() => loopA.stop());
    cleanups.push(() => loopB.stop());

    const now = new Date().toISOString();
    const ev = await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { content: "Process once" },
      availableAt: now,
      createdAt: now,
    });

    loopA.start();
    loopB.start();

    await waitUntil(() => processedEventIds.length >= 1, 2_000);
    await Promise.all([loopA.waitForIdle(), loopB.waitForIdle()]);
    await Bun.sleep(50);

    expect(maxConcurrent).toBe(1);
    expect(processedEventIds).toEqual([ev!.id]);
  });

  test("graceful stop aborts in-flight turns and releases workspace leases cleanly", async () => {
    const { stateStore } = createEnv();
    const ws = await createFactory(stateStore, "ws-shutdown");

    const turnStarted = Promise.withResolvers<void>();
    let sawAbort = false;

    const loop = new CoordinatorLoop({
      stateStore,
      turnRunner: {
        async runTurn({ signal }) {
          turnStarted.resolve();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              sawAbort = true;
              reject(new Error("aborted"));
            });
          });
        },
      },
      pollIntervalMs: 20,
    });

    const now = new Date().toISOString();
    await stateStore.enqueueCoordinatorEvent({
      factoryId: ws.id,
      kind: "user_message",
      payload: { content: "Long turn" },
      availableAt: now,
      createdAt: now,
    });

    loop.start();
    await turnStarted.promise;

    await loop.stop();
    expect(sawAbort).toBe(true);

    // Workspace lease must be released and interrupted event re-queued for next server
    const freshWs = await stateStore.getFactory(ws.id);
    expect(freshWs?.leaseOwner).toBeUndefined();
    expect(freshWs?.leaseExpiresAt).toBeUndefined();

    const pending = await stateStore.listCoordinatorEvents(ws.id, { status: "pending" });
    expect(pending).toHaveLength(1);
  });
});
