import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import { connectPgStateStore, SqliteStateStore } from "../src/index.ts";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(database: (typeof DATABASES)[number]): Promise<{
  store: StateStore;
  exec: (query: string) => Promise<void>;
}> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-workflow-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "state.db");
    const store = new SqliteStateStore(path);
    cleanups.push(() => store.close());
    return { store, exec: async (query: string) => {
      using db = new Database(path);
      db.exec(query);
    } };
  }
  const dbName = `workflows_${randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(POSTGRES_URL!);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);
  const url = new URL(POSTGRES_URL!);
  url.pathname = `/${dbName}`;
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.close();
  });
  const store = await connectPgStateStore(url.toString(), { notifyChannel: "workflow_events" });
  cleanups.push(() => store.close());
  return { store, exec: async (query: string) => {
    const db = new SQL(url.toString());
    try {
      await db.unsafe(query);
    } finally {
      await db.close();
    }
  } };
}

const at = "2026-01-01T00:00:00.000Z";
async function runningJob(store: StateStore, jobId: string) {
  await store.createWorkflowJob({
    id: jobId, parentRunId: "root", planRevision: 1, script: "return 1;", createdAt: at,
  });
  await store.claimNextWorkflowJob("executor", 60_000);
  return store.upsertWorkflowStep({
    id: `step-${jobId}`, jobId, ordinal: 0, callHash: "A", parentRunId: "root", workerName: "reviewer",
    prompt: "Review", changes: "none", status: "running", createdAt: at,
  });
}

describe.each(DATABASES)("workflow storage (%s)", (database) => {
  test("one active call wins, including across replacement, cancellation and lease loss", async () => {
    const { store } = await openStore(database);
    const step = await runningJob(store, "race");
    const input = { step, leaseOwner: "executor", finishedAt: at, status: "succeeded" as const, result: "ok" };
    expect(await store.commitWorkflowStep({ ...input, leaseOwner: "old" })).toBeNull();
    expect(await store.upsertWorkflowStep({ ...step, callHash: "B" }, "old")).toBeNull();
    const replacement = (await store.upsertWorkflowStep({ ...step, callHash: "B" }, "executor"))!;
    expect(await store.commitWorkflowStep(input)).toBeNull();
    const guard = { callHash: replacement.callHash, leaseOwner: "executor" };
    const attach = (childRunId: string, expected = guard) =>
      store.updateWorkflowStep(step.id, { childRunId, status: "running" }, expected);
    expect(await attach("stale", { ...guard, callHash: step.callHash })).toBeNull();
    expect(await attach("stale", { ...guard, leaseOwner: "old" })).toBeNull();
    expect(await store.getWorkflowStepByOrdinal(step.jobId, 0)).toEqual(replacement);
    expect((await attach("active"))?.childRunId).toBe("active");
    expect(await attach("duplicate")).toBeNull();
    const results = await Promise.all([
      store.commitWorkflowStep({ ...input, step: replacement }),
      store.commitWorkflowStep({ step: replacement, status: "cancelled", error: "stop", finishedAt: at }),
    ]);
    const winner = (await store.getWorkflowStepByOrdinal(step.jobId, 0))!;
    expect(results.map((result) => result?.step)).toEqual([winner, winner]);
    expect(results.filter((result) => result?.event)).toHaveLength(1);
    expect(await attach("active")).toBeNull();
    expect(await store.upsertWorkflowStep(replacement, "executor")).toBeNull();
    expect(winner.result).toBe(winner.status === "succeeded" ? "ok" : undefined);
    expect(winner.error).toBe(winner.status === "cancelled" ? "stop" : undefined);
    const events = await store.listEvents({ runId: "root" });
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      kind: "workflow_step_completed", status: winner.status, childRunId: "active",
    });
  }, 30_000);

  test("failed event insert rolls back the step, job and earlier events in the transaction", async () => {
    const { store, exec } = await openStore(database);
    const step = await runningJob(store, "rollback");
    // Reject a second event on the root. A job cancellation writes the step first.
    await exec("CREATE UNIQUE INDEX one_event ON events(run_id)");
    const cancel = { jobId: step.jobId, status: "cancelled" as const, error: "stop", finishedAt: at };
    await expect(store.commitWorkflowJob(cancel)).rejects.toThrow();
    expect((await store.getWorkflowJob(step.jobId))?.status).toBe("running");
    expect(await store.getWorkflowStepByOrdinal(step.jobId, 0)).toEqual(step);
    expect(await store.listEvents({ runId: "root" })).toHaveLength(0);
    await store.appendEvent({ runId: "root", event: { kind: "assistant_text", text: "start" }, ts: at });
    const success = { step, status: "succeeded" as const, finishedAt: at, result: "ok" };
    await expect(store.commitWorkflowStep(success)).rejects.toThrow();
    expect(await store.getWorkflowStepByOrdinal(step.jobId, 0)).toEqual(step);
    await exec("DROP INDEX one_event");
    const commits = await Promise.all([store.commitWorkflowJob(cancel), store.commitWorkflowJob(cancel)]);
    expect(commits.flatMap((commit) => commit!.events).map((event) => event.seq)).toEqual([2, 3]);
    expect((await store.commitWorkflowStep(success))?.step.status).toBe("cancelled");
    expect(await store.upsertWorkflowStep({ ...step, id: "late", ordinal: 1 }, "executor")).toBeNull();
    expect((await store.listEvents({ runId: "root" })).map(({ event }) => event.kind))
      .toEqual(["assistant_text", "workflow_step_completed", "workflow_job_completed"]);
  }, 30_000);

  test("job completion honors the lease and can resume a previous root cancellation once", async () => {
    const { store, exec } = await openStore(database);
    const step = await runningJob(store, "finish");
    const done = { jobId: step.jobId, status: "completed" as const, finishedAt: at, result: "ok" };
    expect((await store.commitWorkflowJob({ ...done, leaseOwner: "old" }))?.events).toEqual([]);
    await store.commitWorkflowStep({ step, status: "succeeded", finishedAt: at });
    const job = await store.commitWorkflowJob({ ...done, leaseOwner: "executor" });
    expect(job?.job).toMatchObject({ status: "completed", result: "ok" });
    expect(job?.events).toHaveLength(1);
    const cancel = { jobId: step.jobId, status: "cancelled" as const, finishedAt: at };
    expect((await store.commitWorkflowJob(cancel))?.job).toEqual(job!.job);
    await runningJob(store, "resume");
    await store.cancelWorkflowJobsForRun("root", at);
    const resume = { ...cancel, jobId: "resume" };
    const commits = await Promise.all([store.commitWorkflowJob(resume), store.commitWorkflowJob(resume)]);
    expect(commits.flatMap((commit) => commit!.events).map(({ event }) => event.kind))
      .toEqual(["workflow_step_completed", "workflow_job_completed"]);
    if (database === "postgres") {
      await exec("UPDATE events SET payload = to_jsonb(payload::text) WHERE kind = 'workflow_job_completed'");
      expect((await store.commitWorkflowJob(resume))?.events).toEqual([]);
    }
    expect(await store.listEvents({ runId: "root" })).toHaveLength(4);
  }, 30_000);

  test("parallel completions share a replay cursor with ordinary run output", async () => {
    const { store } = await openStore(database);
    const first = await runningJob(store, "parallel");
    const second = await store.upsertWorkflowStep({ ...first, ordinal: 1, id: "other" });
    const results = await Promise.all([
      ...[first, second].map(async (step) => (await store.commitWorkflowStep({
        step, status: "succeeded", leaseOwner: "executor", finishedAt: at,
      }))!.event!),
      store.appendEvent({ runId: "root", event: { kind: "assistant_text", text: "log" }, ts: at }),
    ]);
    expect(results.map((event) => event.seq).sort()).toEqual([1, 2, 3]);
    expect((await store.listEvents({ runId: "root", afterSeq: 1 })).map(({ seq }) => seq)).toEqual([2, 3]);
  }, 30_000);

  test("creates, lists, updates jobs and workers idempotently", async () => {
    const { store } = await openStore(database);
    const graph = {
      phases: [{ id: "review", title: "Fan-out review" }],
      nodes: [{ id: "review", worker: "reviewer", title: "Review", phase: "review" }],
      edges: [],
    };
    const created = await store.createWorkflowJob({
      id: "wfj_10000001",
      parentRunId: "run-root",
      factoryId: "fac-1",
      planRevision: 1,
      script: "return 1;",
      args: { n: 1 },
      limits: { maxAgents: 3, maxParallel: 2 },
      graph,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(created).toMatchObject({
      id: "wfj_10000001",
      parentRunId: "run-root",
      factoryId: "fac-1",
      planRevision: 1,
      status: "queued",
      script: "return 1;",
      args: { n: 1 },
      limits: { maxAgents: 3, maxParallel: 2 },
      graph,
    });
    expect(await store.getWorkflowJob("wfj_10000001")).toMatchObject({ id: "wfj_10000001", graph });

    await store.createWorkflowJob({
      id: "wfj_10000002",
      parentRunId: "run-root",
      planRevision: 2,
      script: "return 2;",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    const jobs = await store.listWorkflowJobsForRun("run-root");
    expect(jobs.map((job) => job.id)).toEqual(["wfj_10000001", "wfj_10000002"]);

    const workers = [
      {
        id: "wfw_1",
        jobId: "wfj_10000001",
        parentRunId: "run-root",
        name: "reviewer",
        spec: { name: "reviewer", systemPrompt: "Review", role: "review" },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "wfw_2",
        jobId: "wfj_10000001",
        parentRunId: "run-root",
        name: "implementer",
        spec: { name: "implementer", systemPrompt: "Build", role: "implement" },
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    ];
    await store.addWorkflowWorkers(workers);
    // Re-adding is idempotent (unique job_id, name keeps the original row).
    await store.addWorkflowWorkers([
      { ...workers[0]!, id: "wfw_dup", spec: { name: "reviewer", systemPrompt: "Changed" } },
    ]);
    const listed = await store.listWorkflowWorkers("wfj_10000001");
    expect(listed.map((worker) => worker.name)).toEqual(["reviewer", "implementer"]);
    expect(listed[0]!.id).toBe("wfw_1");
    expect(listed[0]!.spec).toMatchObject({ systemPrompt: "Review" });

    const updated = await store.updateWorkflowJob("wfj_10000001", {
      status: "completed",
      result: { ok: true },
      error: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      finishedAt: "2026-01-01T00:02:00.000Z",
      updatedAt: "2026-01-01T00:02:00.000Z",
    });
    expect(updated).toMatchObject({
      status: "completed",
      result: { ok: true },
      finishedAt: "2026-01-01T00:02:00.000Z",
    });
    expect(updated?.error).toBeUndefined();
    expect(await store.updateWorkflowJob("missing", { status: "failed" })).toBeNull();
  });

  test("upserts steps by ordinal, updates them and invalidates later cached ordinals", async () => {
    const { store } = await openStore(database);
    await store.createWorkflowJob({
      id: "wfj_steps",
      parentRunId: "run-root",
      planRevision: 1,
      script: "return 1;",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const base = {
      jobId: "wfj_steps",
      parentRunId: "run-root",
      workerName: "reviewer",
      prompt: "Review the diff",
      schema: { type: "object", required: ["verdict"] },
      changes: "none" as const,
      status: "running" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:01.000Z",
    };
    const step0 = await store.upsertWorkflowStep({
      ...base,
      id: "wfs_0",
      ordinal: 0,
      callHash: "hash-0",
      title: "Review auth.ts",
      nodeId: "review",
    });
    expect(step0).toMatchObject({
      id: "wfs_0",
      ordinal: 0,
      callHash: "hash-0",
      nodeId: "review",
      schema: { type: "object", required: ["verdict"] },
      changes: "none",
      status: "running",
    });
    const updatedNode = await store.updateWorkflowStep("wfs_0", { nodeId: "review-2" });
    expect(updatedNode?.nodeId).toBe("review-2");
    const step1 = await store.upsertWorkflowStep({
      ...base,
      id: "wfs_1",
      ordinal: 1,
      callHash: "hash-1",
    });
    expect((await store.listWorkflowSteps("wfj_steps")).map((step) => step.ordinal)).toEqual([0, 1]);
    expect((await store.getWorkflowStepByOrdinal("wfj_steps", 1))?.id).toBe("wfs_1");

    const done = await store.updateWorkflowStep(step0.id, {
      status: "succeeded",
      result: { verdict: "approve" },
      usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.01 },
      childRunId: "run-child-0",
      finishedAt: "2026-01-01T00:00:10.000Z",
    });
    expect(done).toMatchObject({
      status: "succeeded",
      result: { verdict: "approve" },
      usage: { inputTokens: 10, outputTokens: 4, costUsd: 0.01 },
      childRunId: "run-child-0",
      finishedAt: "2026-01-01T00:00:10.000Z",
    });
    // Upserting the same ordinal swaps the call hash and clears old result (invalidated cache).
    const replaced = await store.upsertWorkflowStep({
      ...base,
      id: "wfs_0",
      ordinal: 0,
      callHash: "hash-0-changed",
      status: "running",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    expect(replaced.callHash).toBe("hash-0-changed");
    expect(replaced.result).toBeUndefined();
    expect(replaced.childRunId).toBeUndefined();
    expect(await store.deleteWorkflowStepsAfterOrdinal("wfj_steps", 0)).toBe(1);
    expect((await store.listWorkflowSteps("wfj_steps")).map((step) => step.ordinal)).toEqual([0]);
    expect(await store.updateWorkflowStep("missing", { status: "failed" })).toBeNull();
  });

  test("claims queued jobs, renews leases, reclaims expired leases and cancels for a run", async () => {
    const { store } = await openStore(database);
    await store.createWorkflowJob({
      id: "wfj_claim",
      parentRunId: "run-root",
      planRevision: 1,
      script: "return 1;",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const claimed = await store.claimNextWorkflowJob("worker-a", 60_000);
    expect(claimed?.id).toBe("wfj_claim");
    expect(claimed?.status).toBe("running");
    expect(claimed?.leaseOwner).toBe("worker-a");
    expect(claimed?.startedAt).toBeDefined();
    // Not claimable while its lease is live.
    expect(await store.claimNextWorkflowJob("worker-b", 60_000)).toBeNull();
    expect(await store.renewWorkflowJobLease("wfj_claim", "worker-b", 60_000)).toBe(false);
    expect(await store.renewWorkflowJobLease("wfj_claim", "worker-a", 60_000)).toBe(true);
    // Expire the lease; another worker claims the same running job.
    await store.updateWorkflowJob("wfj_claim", {
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
      updatedAt: "2000-01-01T00:00:00.000Z",
    });
    const reclaimed = await store.claimNextWorkflowJob("worker-b", 60_000);
    expect(reclaimed?.id).toBe("wfj_claim");
    expect(reclaimed?.leaseOwner).toBe("worker-b");
    expect(reclaimed?.startedAt).toBe(claimed?.startedAt);

    // A second queued job on the same root run is cancelled with it.
    await store.createWorkflowJob({
      id: "wfj_queued",
      parentRunId: "run-root",
      planRevision: 2,
      script: "return 2;",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await store.createWorkflowJob({
      id: "wfj_other",
      parentRunId: "run-other",
      planRevision: 1,
      script: "return 3;",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    const cancelled = await store.cancelWorkflowJobsForRun("run-root", "2026-01-01T00:05:00.000Z");
    expect(cancelled.map((job) => job.id).sort()).toEqual(["wfj_claim", "wfj_queued"]);
    expect(await store.getWorkflowJob("wfj_queued")).toMatchObject({
      status: "cancelled",
      finishedAt: "2026-01-01T00:05:00.000Z",
    });
    expect((await store.getWorkflowJob("wfj_claim"))?.leaseOwner).toBeUndefined();
    expect((await store.getWorkflowJob("wfj_other"))?.status).toBe("queued");
    // Cancelled jobs are never claimed again.
    expect((await store.claimNextWorkflowJob("worker-c", 60_000))?.id).toBe("wfj_other");
  });
});
