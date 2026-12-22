import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertArtifactStoreConformance } from "@specfoundry/protocol";
import { compileFactory } from "@specfoundry/spec";
import { LocalFsArtifactStore, SqliteStateStore } from "../src/index.ts";

const SAMPLE_FACTORY = join(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("packages/adapter-store-drizzle", () => {
  test("LocalFsArtifactStore passes ArtifactStore conformance suite and blocks traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specfoundry-artifacts-"));
    tempDirs.push(dir);
    const store = new LocalFsArtifactStore(dir);
    await assertArtifactStoreConformance(store);

    await expect(store.put("../escape.bin", new Uint8Array([1]))).rejects.toThrow("escapes artifact root");
  });

  test("SqliteStateStore persists snapshots, tasks, leases, runs, gates, events, and scores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specfoundry-sqlite-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.db");

    const compiled = compileFactory(SAMPLE_FACTORY);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const store = new SqliteStateStore(dbPath);
    try {
      const now = new Date().toISOString();
      await store.saveSnapshot({
        id: "snap-1",
        factoryName: compiled.factory.name,
        compiledIr: compiled.factory,
        createdAt: now,
      });

      await store.createTask({
        id: "task-1",
        snapshotId: "snap-1",
        triggerSource: "cli",
        prompt: "Test task",
        status: "queued",
        scopeStack: [{ scopePath: [], currentStage: "triage", scopeWorker: "foreman" }],
        createdAt: now,
        updatedAt: now,
      });

      // Lease claim succeeds once and prevents a second worker from double-claiming
      const claimed = await store.claimNextRunnableTask("worker-a", 30_000);
      expect(claimed?.id).toBe("task-1");
      expect(claimed?.status).toBe("running");

      const secondClaim = await store.claimNextRunnableTask("worker-b", 30_000);
      expect(secondClaim).toBeNull();

      await store.createRun({
        id: "run-1",
        taskId: "task-1",
        scopePath: [],
        stageName: "spec",
        workerName: "task-worker",
        harnessType: "mock",
        status: "paused_on_gate",
        startedAt: now,
      });

      await store.createGate({
        id: "gate-1",
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        gateName: "schema_signoff",
        prompt: "Approve schema?",
        expectedOutputs: "approved or revise",
        status: "open",
        checkpointKey: "checkpoints/task-1/run-1.json",
        createdAt: now,
      });

      expect((await store.listOpenGates()).length).toBe(1);
      await store.answerGate("gate-1", {
        responseAnswer: "approved",
        responseNote: "LGTM",
        answeredBy: "alice",
        answeredAt: now,
      });
      expect((await store.listOpenGates()).length).toBe(0);

      const ev1 = await store.appendEvent({
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        event: { kind: "assistant_text", text: "Drafted spec" },
        ts: now,
      });
      expect(ev1.seq).toBe(1);
      expect((await store.listEvents({ taskId: "task-1", stageName: "spec" })).length).toBe(1);

      await store.saveScore({
        id: "score-1",
        taskId: "task-1",
        runId: "run-1",
        stageName: "spec",
        scorerName: "Implementation Code Quality",
        label: "approve",
        score: 1.0,
        passed: true,
        rationale: "Clean diff and passing tests.",
        createdAt: now,
      });
      expect((await store.listScoresForTask("task-1"))[0]?.passed).toBe(true);
    } finally {
      store.close();
    }

    // Re-open SQLite file to verify persistence across process restarts
    const reopened = new SqliteStateStore(dbPath);
    try {
      const task = await reopened.getTask("task-1");
      expect(task?.id).toBe("task-1");
      const gate = await reopened.getGate("gate-1");
      expect(gate?.responseAnswer).toBe("approved");
    } finally {
      reopened.close();
    }
  });
});
