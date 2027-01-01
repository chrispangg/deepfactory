import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import { connectPgStateStore, SqliteStateStore } from "../src/index.ts";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const DATABASES = POSTGRES_URL ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function openStore(database: (typeof DATABASES)[number]): Promise<StateStore> {
  if (database === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-workflow-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    return store;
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
  const store = await connectPgStateStore(url.toString());
  cleanups.push(() => store.close());
  return store;
}

describe.each(DATABASES)("workflow storage (%s)", (database) => {
  test("creates, lists, updates jobs and workers idempotently", async () => {
    const store = await openStore(database);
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
    const store = await openStore(database);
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
    const store = await openStore(database);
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
