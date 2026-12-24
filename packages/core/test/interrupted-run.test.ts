import { describe, expect, test } from "bun:test";
import type { RunMessageRecord, RunRecord } from "@specfoundry/protocol";
import { planInterruptedRun, SERVER_STOPPED } from "../src/interrupted-run.ts";

const STARTED_AT = "2026-12-24T00:00:00.000Z";

function createRun(patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    taskId: "task-1",
    scopePath: ["build"],
    stageName: "code",
    workerName: "builder",
    harnessType: "mock",
    status: "running",
    startedAt: STARTED_AT,
    ...patch,
  };
}

function createMessage(status: RunMessageRecord["status"], content = "Do it."): RunMessageRecord {
  return { id: "msg-1", runId: "run-1", seq: 1, role: "user", content, status, createdAt: STARTED_AT };
}

function plan(options: {
  run?: RunRecord;
  earlierRuns?: RunRecord[];
  childRuns?: RunRecord[];
  messages?: RunMessageRecord[];
  maxRestarts?: number;
}) {
  const run = options.run ?? createRun();
  return planInterruptedRun({
    run,
    messages: options.messages ?? [createMessage("running")],
    taskRuns: [...(options.earlierRuns ?? []), run],
    childRuns: options.childRuns ?? [],
    maxRestarts: options.maxRestarts ?? 1,
  });
}

const interrupted = createRun({ id: "run-0", status: "failed", errorCode: SERVER_STOPPED });

describe("planInterruptedRun", () => {
  test("starts an interrupted stage again once", () => {
    expect(plan({})).toMatchObject({ action: "restart", prompt: expect.stringContaining("Do it.") });
    expect(plan({ earlierRuns: [interrupted] })).toMatchObject({ action: "end", status: "failed" });
  });

  test("doesn't start it again when restarts are turned off", () => {
    expect(plan({ maxRestarts: 0 })).toMatchObject({
      action: "end",
      status: "failed",
      error: { message: expect.stringContaining("didn't start again") },
    });
  });

  test("counts each visit to a stage by itself", () => {
    const finished = createRun({ id: "run-00", status: "succeeded" });
    expect(plan({ earlierRuns: [interrupted, finished] })).toMatchObject({ action: "restart" });
    const elsewhere = { ...interrupted, scopePath: ["other"] };
    expect(plan({ earlierRuns: [elsewhere] })).toMatchObject({ action: "restart" });
  });

  test("still starts it again if the server stopped before the second attempt was created", () => {
    expect(plan({ run: interrupted, messages: [createMessage("failed")] })).toMatchObject({
      action: "restart",
      prompt: expect.stringContaining("Do it."),
    });
  });

  test("starts a stage whose agent never got its prompt", () => {
    const run = createRun({ inputs: { prompt: "Do it." } });
    expect(plan({ run, messages: [] })).toMatchObject({
      action: "restart",
      prompt: expect.stringContaining("Do it."),
    });
  });

  test("only repeats the messages the agent hadn't finished", () => {
    const messages = [createMessage("completed", "First."), createMessage("running", "Second.")];
    const result = plan({ messages });
    expect(result).toMatchObject({ action: "restart", prompt: expect.stringContaining("Second.") });
    expect(result).not.toMatchObject({ prompt: expect.stringContaining("First.") });
  });

  test("doesn't repeat a stage whose child run opens its own pull request", () => {
    const repoSpec = { cloneUrl: "https://example.com/app.git", autoCreatePr: true };
    expect(plan({ childRuns: [createRun({ id: "child", repoSpec })] })).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("pull request") },
    });
    expect(
      plan({ childRuns: [createRun({ id: "child", repoSpec: { ...repoSpec, autoCreatePr: false } })] }),
    ).toMatchObject({ action: "restart" });
  });

  test("leaves runs that ended by themselves alone", () => {
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      expect(plan({ run: createRun({ status }) })).toBeNull();
    }
  });

  test("fails a stage whose agent had failed", () => {
    expect(plan({ messages: [createMessage("failed")] })).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("agent failed") },
    });
  });
});
