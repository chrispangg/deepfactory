import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { EventRecord, NormalizedEvent, RunRecord, WorkflowStepRecord } from "@deepagentsdk/factory-protocol";
import {
  cancelChildRunIfActive,
  cancelWorkflowSteps,
  finalizeCancelledWorkflowJob,
  SecretRedactor,
  settleWorkflowStep,
} from "../src/index.ts";

const NOW = "2027-01-01T00:00:00.000Z";
const ROOT_ID = "run-lifecycle-root";
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-workflow-lifecycle-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => store.close());
  await createRun(store, ROOT_ID, { workerName: "foreman", status: "running" });

  const events: NormalizedEvent[] = [];
  const publish = ({ event }: EventRecord) => { events.push(event); };
  const cancelCalls: string[] = [];
  const cancelRun = async (runId: string): Promise<RunRecord> => {
    cancelCalls.push(runId);
    const run = await store.getRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);
    await store.updateRun(runId, { status: "cancelled" });
    return { ...run, status: "cancelled" };
  };
  return { store, events, publish, cancelCalls, cancelRun };
}

async function createRun(
  store: SqliteStateStore,
  id: string,
  overrides: Partial<RunRecord> = {},
): Promise<RunRecord> {
  const run: RunRecord = {
    id,
    scopePath: [],
    workerName: "reviewer",
    harnessType: "mock",
    status: "running",
    startedAt: NOW,
    ...overrides,
  };
  await store.createRun(run);
  return run;
}

async function createJob(
  store: SqliteStateStore,
  id: string,
  status: "queued" | "running" = "running",
) {
  await store.createWorkflowJob({
    id,
    parentRunId: ROOT_ID,
    planRevision: 1,
    script: "return 1;",
    limits: { maxAgents: 5, maxParallel: 1 },
    createdAt: NOW,
  });
  if (status === "running") {
    await store.updateWorkflowJob(id, {
      status: "running",
      leaseOwner: "lifecycle-test",
      leaseExpiresAt: "2027-01-01T00:05:00.000Z",
      startedAt: NOW,
      updatedAt: NOW,
    });
  }
}

async function createStep(
  store: SqliteStateStore,
  jobId: string,
  ordinal: number,
  overrides: Partial<WorkflowStepRecord> = {},
): Promise<WorkflowStepRecord> {
  const step: WorkflowStepRecord = {
    id: `wfs_${jobId}_${ordinal}`,
    jobId,
    parentRunId: ROOT_ID,
    ordinal,
    callHash: `hash-${ordinal}`,
    workerName: "reviewer",
    prompt: `step ${ordinal}`,
    changes: "none",
    status: "running",
    createdAt: NOW,
    startedAt: NOW,
    ...overrides,
  };
  return store.upsertWorkflowStep(step);
}

describe("workflow lifecycle policy", () => {
  test("completion events are redacted before replay and live delivery", async () => {
    const { store, publish, events, cancelRun } = await setup();
    const secret = "workflow-sensitive-value";
    const redactor = new SecretRedactor({ TOKEN: secret });
    await createJob(store, "redact");
    await createStep(store, "redact", 0, { workerName: secret });
    await finalizeCancelledWorkflowJob({
      stateStore: store, publish, cancelRun,
      redactEvent: (event) => redactor.redactEvent(event),
      job: (await store.getWorkflowJob("redact"))!,
      reason: `Failure containing ${secret}`,
    });
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect((await store.listEvents({ runId: ROOT_ID })).map(({ event }) => event)).toEqual(events);
  });

  test("concurrent step outcomes have one durable winner and one live notification", async () => {
    const { store, events, publish } = await setup();
    await createJob(store, "race");
    const step = await createStep(store, "race", 0);
    const input = { stateStore: store, publish, step };
    const results = await Promise.all([
      settleWorkflowStep({ ...input, status: "succeeded", result: "ok" }),
      settleWorkflowStep({ ...input, status: "cancelled", error: "stop" }),
    ]);
    const winner = await store.getWorkflowStepByOrdinal("race", 0);
    const durable = await store.listEvents({ runId: ROOT_ID });
    expect(durable).toHaveLength(1);
    expect(durable[0]!.event).toMatchObject({ kind: "workflow_step_completed", status: winner!.status });
    expect(events).toEqual([durable[0]!.event]);
    expect(results).toEqual([winner, winner]);
    expect(winner!.result).toBe(winner!.status === "succeeded" ? "ok" : undefined);
    expect(winner!.error).toBe(winner!.status === "cancelled" ? "stop" : undefined);
  });

  test("a stale result cannot finish a replacement call at the same ordinal", async () => {
    const { store, publish } = await setup();
    await createJob(store, "replace");
    const step = await createStep(store, "replace", 0);
    const replacement = await createStep(store, "replace", 0, { callHash: "different" });
    expect(await settleWorkflowStep({
      stateStore: store, publish, step, status: "succeeded", result: "old",
    })).toBeNull();
    expect(await store.getWorkflowStepByOrdinal("replace", 0)).toEqual(replacement);
    expect(await store.listEvents({ runId: ROOT_ID })).toHaveLength(0);
  });

  test("a failed live notification cannot lose the durable event or duplicate it on retry", async () => {
    const { store } = await setup();
    await createJob(store, "interrupt");
    const step = await createStep(store, "interrupt", 0);
    const input = {
      stateStore: store,
      publish: async () => { throw new Error("listener disconnected"); },
      step,
      status: "succeeded" as const,
      result: "ok",
    };
    expect((await settleWorkflowStep(input))?.result).toBe("ok");
    expect((await settleWorkflowStep(input))?.result).toBe("ok");
    expect(await store.listEvents({ runId: ROOT_ID })).toHaveLength(1);
  });

  test("concurrent job cancellations commit step events in order before one job event", async () => {
    const { store, events, publish, cancelRun } = await setup();
    await createJob(store, "cancel");
    await createStep(store, "cancel", 1);
    await createStep(store, "cancel", 0);
    const job = (await store.getWorkflowJob("cancel"))!;
    const input = { stateStore: store, publish, cancelRun, job };
    await Promise.all([finalizeCancelledWorkflowJob(input), finalizeCancelledWorkflowJob(input)]);
    const durable = await store.listEvents({ runId: ROOT_ID });
    expect(durable.map(({ event }) => event.kind === "workflow_step_completed" ? event.ordinal : event.kind))
      .toEqual([0, 1, "workflow_job_completed"]);
    expect(events).toEqual(durable.map(({ event }) => event));
  });

  test("settles a step once, persists result/error/usage and never double-emits", async () => {
    const { store, events, publish } = await setup();
    const jobId = "wfj_settle01";
    await createJob(store, jobId);
    await createRun(store, "run-child-ok", { status: "succeeded", parentRunId: ROOT_ID });
    const running = await createStep(store, jobId, 0, { childRunId: "run-child-ok" });
    const usage = { inputTokens: 12, outputTokens: 8, costUsd: 0.03 };

    const succeeded = await settleWorkflowStep({
      stateStore: store,
      publish,
      step: running,
      status: "succeeded",
      result: { verdict: "approve" },
      error: null,
      usage,
    });
    expect(succeeded).toMatchObject({
      status: "succeeded",
      result: { verdict: "approve" },
      usage,
    });
    expect(succeeded?.error).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: "workflow_step_completed",
      jobId,
      stepId: running.id,
      ordinal: 0,
      worker: "reviewer",
      status: "succeeded",
      childRunId: "run-child-ok",
      usage,
    });

    // A later settlement of the same terminal step is a no-op: status/result stay and no second event.
    const duplicate = await settleWorkflowStep({
      stateStore: store,
      publish,
      step: succeeded!,
      status: "failed",
      error: "too late",
    });
    expect(duplicate?.status).toBe("succeeded");
    expect(duplicate?.result).toEqual({ verdict: "approve" });
    expect(events).toHaveLength(1);

    const runningFailure = await createStep(store, jobId, 1);
    const failed = await settleWorkflowStep({
      stateStore: store,
      publish,
      step: runningFailure,
      status: "failed",
      error: "child failed",
      usage,
    });
    expect(failed).toMatchObject({ status: "failed", error: "child failed", usage });
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      kind: "workflow_step_completed",
      jobId,
      stepId: runningFailure.id,
      ordinal: 1,
      worker: "reviewer",
      status: "failed",
      error: "child failed",
      usage,
    });
    // Failure settlement has no childRunId property when the step never got one.
    expect(events[1]).not.toHaveProperty("childRunId");
  });

  test("cancels pending and running steps with or without a child run, cascading only active children", async () => {
    const { store, events, publish, cancelCalls, cancelRun } = await setup();
    const jobId = "wfj_cancel_steps";
    await createJob(store, jobId);
    await createRun(store, "run-child-active", { status: "running", parentRunId: ROOT_ID });
    await createRun(store, "run-child-gated", { status: "paused_on_gate", parentRunId: ROOT_ID });
    await createRun(store, "run-child-done", { status: "succeeded", parentRunId: ROOT_ID });

    const done = await createStep(store, jobId, 0, { status: "succeeded", finishedAt: NOW });
    const pendingNoChild = await createStep(store, jobId, 1, {
      status: "pending",
      startedAt: undefined,
    });
    const activeChild = await createStep(store, jobId, 2, { childRunId: "run-child-active" });
    const gatedChild = await createStep(store, jobId, 3, { childRunId: "run-child-gated" });
    const finishedChild = await createStep(store, jobId, 4, { childRunId: "run-child-done" });

    const steps = await cancelWorkflowSteps({
      stateStore: store,
      publish,
      cancelRun,
      jobId,
      reason: "Cancelled by the foreman.",
      finishedAt: "2027-01-01T00:02:00.000Z",
    });
    expect(steps.map((step) => step.status)).toEqual([
      "succeeded",
      "cancelled",
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(steps[0]).toMatchObject({ id: done.id, status: "succeeded" });
    expect(steps[0]?.error).toBeUndefined();
    for (const step of steps.slice(1)) {
      expect(step.error).toBe("Cancelled by the foreman.");
      expect(step.finishedAt).toBe("2027-01-01T00:02:00.000Z");
    }

    // Only active children are cancelled; a finished child is left alone.
    expect(cancelCalls).toEqual(["run-child-active", "run-child-gated"]);
    const storedDone = await store.getWorkflowStepByOrdinal(jobId, 0);
    expect(storedDone).toMatchObject({ id: done.id, status: "succeeded" });
    expect(storedDone?.error).toBeUndefined();
    const storedPending = await store.getWorkflowStepByOrdinal(jobId, 1);
    expect(storedPending).toMatchObject({
      id: pendingNoChild.id,
      status: "cancelled",
      error: "Cancelled by the foreman.",
    });
    expect((await store.getRun("run-child-active"))?.status).toBe("cancelled");
    expect((await store.getRun("run-child-done"))?.status).toBe("succeeded");

    // One completion event per cancelled active step, none for the already-finished step.
    expect(events.map((event) => (event.kind === "workflow_step_completed" ? event.ordinal : -1))).toEqual([
      1, 2, 3, 4,
    ]);
    expect(events[0]).toMatchObject({
      kind: "workflow_step_completed",
      jobId,
      stepId: pendingNoChild.id,
      ordinal: 1,
      status: "cancelled",
      error: "Cancelled by the foreman.",
    });
    expect(events[0]).not.toHaveProperty("childRunId");
    expect(events[1]).toMatchObject({
      childRunId: "run-child-active",
      status: "cancelled",
    });
    expect(events[3]).toMatchObject({ childRunId: "run-child-done", status: "cancelled" });
    expect((await store.getWorkflowStepByOrdinal(jobId, 4))?.status).toBe("cancelled");

    // Retrying cancellation emits nothing new and does not cancel finished/active children again.
    await cancelWorkflowSteps({
      stateStore: store,
      publish,
      cancelRun,
      jobId,
      reason: "Cancelled again.",
    });
    expect(events).toHaveLength(4);
    expect(cancelCalls).toEqual(["run-child-active", "run-child-gated"]);
  });

  test("cancelChildRunIfActive only targets active children and swallows finish races", async () => {
    const { store, cancelCalls, cancelRun } = await setup();
    for (const status of ["queued", "running", "paused_on_gate", "succeeded", "failed", "cancelled"] as const) {
      await createRun(store, `run-${status}`, { status, parentRunId: ROOT_ID });
    }
    for (const status of ["queued", "running", "paused_on_gate"] as const) {
      expect(
        await cancelChildRunIfActive({
          stateStore: store,
          cancelRun,
          childRunId: `run-${status}`,
        }),
      ).toBe(true);
    }
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      expect(
        await cancelChildRunIfActive({
          stateStore: store,
          cancelRun,
          childRunId: `run-${status}`,
        }),
      ).toBe(false);
    }
    expect(
      await cancelChildRunIfActive({ stateStore: store, cancelRun, childRunId: "run-missing" }),
    ).toBe(false);
    expect(cancelCalls).toEqual(["run-queued", "run-running", "run-paused_on_gate"]);

    await createRun(store, "run-race", { status: "running", parentRunId: ROOT_ID });
    expect(
      await cancelChildRunIfActive({
        stateStore: store,
        cancelRun: async () => {
          throw new Error("already finished");
        },
        childRunId: "run-race",
      }),
    ).toBe(false);
  });

  test("finalizes a cancelled job once: updates job, cascades steps/children, emits job completion", async () => {
    const { store, events, publish, cancelCalls, cancelRun } = await setup();
    const jobId = "wfj_finalize01";
    await createJob(store, jobId);
    const job = (await store.getWorkflowJob(jobId))!;
    await createRun(store, "run-child-cascade", { status: "running", parentRunId: ROOT_ID });
    await createStep(store, jobId, 0, { status: "pending", startedAt: undefined });
    await createStep(store, jobId, 1, { childRunId: "run-child-cascade" });

    const finalizing = {
      stateStore: store,
      publish,
      cancelRun,
      job,
      reason: "Cancelled by the foreman.",
      finishedAt: "2027-01-01T00:03:00.000Z",
    };
    const updated = await finalizeCancelledWorkflowJob(finalizing);
    expect(updated).toMatchObject({
      id: jobId,
      status: "cancelled",
      finishedAt: "2027-01-01T00:03:00.000Z",
    });
    expect(updated?.leaseOwner).toBeUndefined();
    expect(updated?.leaseExpiresAt).toBeUndefined();
    expect((await store.getWorkflowStepByOrdinal(jobId, 0))?.status).toBe("cancelled");
    expect((await store.getWorkflowStepByOrdinal(jobId, 1))?.status).toBe("cancelled");
    expect(cancelCalls).toEqual(["run-child-cascade"]);
    expect(events.map((event) => event.kind)).toEqual([
      "workflow_step_completed",
      "workflow_step_completed",
      "workflow_job_completed",
    ]);
    expect(events[2]).toEqual({
      kind: "workflow_job_completed",
      jobId,
      status: "cancelled",
      error: "Cancelled by the foreman.",
    });

    // Retrying finalize neither re-emits events nor updates terminal steps/jobs again.
    const repeated = await finalizeCancelledWorkflowJob({ ...finalizing, job: updated! });
    expect(repeated?.status).toBe("cancelled");
    expect(events).toHaveLength(3);
    expect(cancelCalls).toEqual(["run-child-cascade"]);

    // A job the store already marked cancelled (root-run cancellation) still cascades and emits once.
    const rootJobId = "wfj_finalize_root";
    await createJob(store, rootJobId);
    await createStep(store, rootJobId, 0, { status: "pending", startedAt: undefined });
    const cancelledJobs = await store.cancelWorkflowJobsForRun(
      ROOT_ID,
      "2027-01-01T00:04:00.000Z",
    );
    const rootJob = cancelledJobs.find((entry) => entry.id === rootJobId)!;
    expect(rootJob.status).toBe("cancelled");
    const before = events.length;
    await finalizeCancelledWorkflowJob({
      stateStore: store,
      publish,
      cancelRun,
      job: rootJob,
      reason: "The root run was cancelled.",
      finishedAt: "2027-01-01T00:04:00.000Z",
    });
    expect((await store.getWorkflowStepByOrdinal(rootJobId, 0))?.status).toBe("cancelled");
    expect(events.slice(before).map((event) => event.kind)).toEqual([
      "workflow_step_completed",
      "workflow_job_completed",
    ]);
    await finalizeCancelledWorkflowJob({
      stateStore: store,
      publish,
      cancelRun,
      job: (await store.getWorkflowJob(rootJobId))!,
      reason: "The root run was cancelled.",
      finishedAt: "2027-01-01T00:04:00.000Z",
    });
    expect(events.slice(before)).toHaveLength(2);
  });
});
