import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowJobsPanel } from "../src/features/chat/components/workflow-jobs";
import { buildChat } from "../src/features/chat/utils/build-chat";
import type { ChatSource } from "../src/features/chat/utils/chat-source";
import { readStreamMessage } from "../src/features/chat/utils/live-chat";
import {
  buildWorkflowJobView,
  buildWorkflowJobViews,
  buildWorkflowResultView,
  formatWorkflowPromptExcerpt,
  sortWorkflowJobs,
  sortWorkflowSteps,
  WORKFLOW_PROMPT_EXCERPT_CHARS,
  WORKFLOW_RESULT_PREVIEW_CHARS,
  workflowTimelineForJob,
} from "../src/features/chat/utils/workflow-jobs";
import type {
  EventRecord,
  RunMessageRecord,
  RunRecord,
  WorkflowJobRecord,
  WorkflowStepRecord,
  WorkflowWorkerSpec,
} from "../src/types/api";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString();

const reviewer: WorkflowWorkerSpec = {
  name: "reviewer",
  description: "Reviews the diff and reports findings.",
  systemPrompt: "Review the diff carefully and return structured findings.",
  role: "review",
  harness: "pi",
  model: "deepseek/deepseek-flash",
  reasoningLevel: "medium",
  skills: ["deepfactory-conventions"],
  applyChanges: false,
};

const implementer: WorkflowWorkerSpec = {
  name: "implementer",
  systemPrompt: "Apply the confirmed fix only.",
  role: "implement",
  applyChanges: true,
};

function step(ordinal: number, patch: Partial<WorkflowStepRecord> = {}): WorkflowStepRecord {
  return {
    id: `step-${ordinal}`,
    ordinal,
    callHash: `hash-${ordinal}`,
    workerName: "reviewer",
    title: `Step ${ordinal}`,
    prompt: `Prompt for step ${ordinal}`,
    changes: "none",
    status: "succeeded",
    createdAt: at(ordinal),
    startedAt: at(ordinal),
    finishedAt: at(ordinal + 10),
    ...patch,
  };
}

function job(patch: Partial<WorkflowJobRecord> = {}): WorkflowJobRecord {
  return {
    id: "wfj_1",
    planRevision: 1,
    status: "completed",
    workers: [reviewer],
    steps: [step(0)],
    createdAt: at(0),
    startedAt: at(0),
    finishedAt: at(20),
    updatedAt: at(20),
    ...patch,
  };
}

function event(seq: number, payload: EventRecord["event"], runId = "run_1"): EventRecord {
  return { seq, runId, ts: at(seq), event: payload };
}

describe("workflow job view models", () => {
  test("describes running, completed, failed and cancelled jobs with timestamps", () => {
    const running = buildWorkflowJobView(
      job({ status: "running", finishedAt: undefined, startedAt: at(5) }),
      [],
      { nowMs: Date.parse(at(35)) },
    );
    expect(running).toMatchObject({
      status: "running",
      statusLabel: "Running",
      isActive: true,
      isTerminal: false,
      durationMs: 30_000,
    });

    const completed = buildWorkflowJobView(job());
    expect(completed).toMatchObject({
      status: "completed",
      statusLabel: "Completed",
      isActive: false,
      isTerminal: true,
      durationMs: 20_000,
      startedAt: at(0),
      finishedAt: at(20),
    });

    const failed = buildWorkflowJobView(job({ status: "failed", error: "Job failed: budget reached" }));
    expect(failed.statusLabel).toBe("Failed");
    expect(failed.error).toBe("Job failed: budget reached");

    const cancelled = buildWorkflowJobView(job({ status: "cancelled" }));
    expect(cancelled.statusLabel).toBe("Cancelled");
    expect(cancelled.isTerminal).toBe(true);

    const queued = buildWorkflowJobView(job({ status: "queued", startedAt: undefined }));
    expect(queued).toMatchObject({ statusLabel: "Queued", isActive: true });
    expect(queued.durationMs).toBeUndefined();
  });

  test("orders jobs newest plan revision first and steps by ordinal", () => {
    const jobs = [
      job({ id: "a", planRevision: 1, createdAt: at(0) }),
      job({ id: "c", planRevision: 3, createdAt: at(4) }),
      job({ id: "b", planRevision: 2, createdAt: at(2) }),
    ];
    expect(sortWorkflowJobs(jobs).map(({ id }) => id)).toEqual(["c", "b", "a"]);
    expect(buildWorkflowJobViews(jobs).map(({ id }) => id)).toEqual(["c", "b", "a"]);

    const steps = [step(2), step(0), step(1)];
    expect(sortWorkflowSteps(steps).map(({ ordinal }) => ordinal)).toEqual([0, 1, 2]);
    const view = buildWorkflowJobView(job({ steps }));
    expect(view.steps.map(({ ordinal, stepNumber }) => [ordinal, stepNumber])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
  });

  test("maps workers with role labels, inherited model/harness and apply mode", () => {
    const view = buildWorkflowJobView(job({ workers: [reviewer, implementer] }));
    expect(view.workers).toEqual([
      {
        name: "reviewer",
        description: "Reviews the diff and reports findings.",
        role: "review",
        roleLabel: "Reviewer",
        modelLabel: "deepseek/deepseek-flash",
        harnessLabel: "pi",
        reasoningLevel: "medium",
        skills: ["deepfactory-conventions"],
        applyChanges: false,
        systemPrompt: "Review the diff carefully and return structured findings.",
      },
      {
        name: "implementer",
        role: "implement",
        roleLabel: "Implementer",
        modelLabel: "Inherits root model",
        harnessLabel: "Inherits root harness",
        skills: [],
        applyChanges: true,
        systemPrompt: "Apply the confirmed fix only.",
      },
    ]);
    expect(view.workers[0]?.roleLabel).toBe("Reviewer");
    expect(view.workers[1]?.roleLabel).toBe("Implementer");
  });

  test("maps step statuses, links, prompts, structured results, usage and errors", () => {
    const view = buildWorkflowJobView(
      job({
        workers: [reviewer, implementer],
        steps: [
          step(0, {
            workerName: "reviewer",
            title: "Review auth.ts",
            prompt: "Review auth.ts please. ".repeat(30),
            childRunId: "run_child_0",
            status: "succeeded",
            result: {
              verdict: "approve",
              findings: [{ id: "F-1", severity: "medium" }],
            },
            usage: { inputTokens: 1240, outputTokens: 180, costUsd: 0.004 },
          }),
          step(1, {
            workerName: "implementer",
            title: "Apply fix",
            changes: "apply",
            status: "failed",
            error: "Apply conflict: src/auth.ts (1 conflict).",
            result: '{"applied": false}',
            childRunId: "run_child_1",
            usage: { inputTokens: 1800, outputTokens: 300, costUsd: 0.0123 },
          }),
          step(2, {
            status: "running",
            title: "Verify",
            finishedAt: undefined,
            startedAt: at(20),
          }),
        ],
      }),
      [],
      { nowMs: Date.parse(at(30)) },
    );

    const [first, second, third] = view.steps;
    expect(first).toMatchObject({
      ordinal: 0,
      stepNumber: 1,
      workerName: "reviewer",
      workerRoleLabel: "Reviewer",
      title: "Review auth.ts",
      status: "succeeded",
      statusLabel: "Succeeded",
      changes: "none",
      childRunId: "run_child_0",
      childRunPath: "/chat?id=run_child_0",
      usage: { tokens: "1,240 in, 180 out", cost: "$0.0040" },
      durationMs: 10_000,
    });
    expect(first?.promptExcerpt.length).toBe(WORKFLOW_PROMPT_EXCERPT_CHARS);
    expect(first?.promptExcerpt.endsWith("…")).toBe(true);
    expect(first?.result).toMatchObject({
      kind: "json",
      structured: true,
      truncated: false,
    });
    expect(JSON.parse(first!.result!.text)).toEqual({
      verdict: "approve",
      findings: [{ id: "F-1", severity: "medium" }],
    });

    expect(second).toMatchObject({
      workerRoleLabel: "Implementer",
      changes: "apply",
      changesLabel: "Applies changes to the root workspace",
      status: "failed",
      statusLabel: "Failed",
      error: "Apply conflict: src/auth.ts (1 conflict).",
      childRunPath: "/chat?id=run_child_1",
    });
    expect(second?.result).toMatchObject({ kind: "json", structured: true });

    expect(third).toMatchObject({
      status: "running",
      statusLabel: "Running",
      changesLabel: "Read-only, leaves the workspace unchanged",
      durationMs: 10_000,
    });
  });

  test("bounds result previews and distinguishes text from structured JSON", () => {
    expect(buildWorkflowResultView(undefined)).toBeUndefined();
    expect(buildWorkflowResultView(null)).toBeUndefined();
    expect(buildWorkflowResultView("   ")).toBeUndefined();
    expect(buildWorkflowResultView("Looks good")).toEqual({
      kind: "text",
      structured: false,
      text: "Looks good",
      truncated: false,
    });
    expect(buildWorkflowResultView('["one","two"]')).toEqual({
      kind: "json",
      structured: true,
      text: JSON.stringify(["one", "two"], null, 2),
      truncated: false,
    });
    expect(buildWorkflowResultView({ ok: true })).toMatchObject({
      kind: "json",
      structured: true,
    });
    const huge = buildWorkflowResultView("x".repeat(WORKFLOW_RESULT_PREVIEW_CHARS + 50));
    expect(huge?.truncated).toBe(true);
    expect(huge?.text.length).toBe(WORKFLOW_RESULT_PREVIEW_CHARS);
    expect(formatWorkflowPromptExcerpt("  hello\nworld  ")).toBe("hello\nworld");
  });

  test("extracts phases and logs for one job and ignores unknown events", () => {
    const events = [
      event(1, { kind: "workflow_job_started", jobId: "wfj_1", planRevision: 1, workers: ["reviewer"] }),
      event(2, { kind: "workflow_phase", jobId: "wfj_1", title: "Fan-out review", atOrdinal: 0 }),
      event(3, { kind: "workflow_log", jobId: "wfj_1", message: "Dispatching two reviewers." }),
      event(4, { kind: "workflow_phase", jobId: "wfj_2", title: "Other job" }),
      event(5, { kind: "workflow_log", jobId: "wfj_1", message: "   " }),
      event(6, { kind: "workflow_phase", jobId: "wfj_1", title: "Apply fix", atOrdinal: 2 }),
      event(7, { kind: "some_future_event", jobId: "wfj_1", detail: "ignored" }),
      event(8, { kind: "workflow_step_completed", jobId: "wfj_1", stepId: "s1", ordinal: 0, worker: "reviewer", status: "succeeded" }),
    ];
    expect(workflowTimelineForJob(events, "wfj_1")).toEqual([
      {
        kind: "phase",
        id: "2:1:phase",
        seq: 2,
        ts: at(2),
        title: "Fan-out review",
        atOrdinal: 0,
      },
      {
        kind: "log",
        id: "3:2:log",
        seq: 3,
        ts: at(3),
        message: "Dispatching two reviewers.",
      },
      {
        kind: "phase",
        id: "6:5:phase",
        seq: 6,
        ts: at(6),
        title: "Apply fix",
        atOrdinal: 2,
      },
    ]);
    expect(workflowTimelineForJob(events, "wfj_missing")).toEqual([]);
  });
});

describe("workflow live updates and chat transcript", () => {
  const message: RunMessageRecord = {
    id: "m1",
    runId: "run_1",
    seq: 1,
    role: "user",
    content: "Run a fan-out review",
    status: "completed",
    createdAt: at(0),
  };
  const run: RunRecord = {
    id: "run_1",
    scopePath: [],
    title: "Fan-out review",
    workerName: "foreman",
    harnessType: "mock",
    status: "running",
    startedAt: at(0),
  };
  const source: ChatSource = {
    kind: "run",
    detail: { run, messages: [message], eventsCount: 0, workflowJobs: [job({ status: "running" })] },
    events: [],
  };

  test.each([
    ["workflow_job_started", { jobId: "wfj_1", planRevision: 1, workers: ["reviewer"] }],
    ["workflow_phase", { jobId: "wfj_1", title: "Review" }],
    ["workflow_log", { jobId: "wfj_1", message: "Working" }],
    ["workflow_step_started", { jobId: "wfj_1", stepId: "s1", ordinal: 0, worker: "reviewer" }],
    ["workflow_step_completed", { jobId: "wfj_1", stepId: "s1", ordinal: 0, worker: "reviewer", status: "succeeded" }],
    ["workflow_job_completed", { jobId: "wfj_1", status: "completed" }],
  ])("asks the chat to reload on %s", (kind, payload) => {
    expect(
      readStreamMessage(source, "event", {
        runId: "run_1",
        seq: 5,
        ts: at(5),
        payload: { event: { kind, ...payload } },
      }),
    ).toEqual({ kind: "reload" });
  });

  test("old and unknown event kinds stay harmless in the chat transcript", () => {
    const chat = buildChat({
      ...source,
      detail: { ...source.detail, eventsCount: 4 },
      events: [
        event(1, { kind: "workflow_job_started", jobId: "wfj_1", planRevision: 1, workers: ["reviewer"] }),
        event(2, { kind: "workflow_phase", jobId: "wfj_1", title: "Review" }),
        event(3, { kind: "workflow_log", jobId: "wfj_1", message: "Reading files" }),
        event(4, { kind: "some_future_event", jobId: "wfj_1" }),
      ],
    });
    expect(chat.turns).toHaveLength(1);
    expect(chat.turns[0]?.activity).toEqual([]);
    expect(
      readStreamMessage(source, "event", {
        runId: "run_1",
        seq: 9,
        ts: at(9),
        payload: { event: { kind: "some_future_event" } },
      }),
    ).toMatchObject({ kind: "add", record: { seq: 9 } });
  });
});

describe("workflow panel rendering", () => {
  test("renders workers, phases, steps, results, errors and child links", () => {
    const jobs = [
      job({
        workers: [reviewer, implementer],
        result: { approved: true },
        steps: [
          step(0, {
            title: "Review auth.ts",
            prompt: "Review auth.ts for missing checks.",
            childRunId: "run_child_0",
            result: { verdict: "approve", findings: ["F-1"] },
            usage: { inputTokens: 1240, outputTokens: 180, costUsd: 0.004 },
          }),
          step(1, {
            workerName: "implementer",
            title: "Apply fix",
            changes: "apply",
            status: "failed",
            childRunId: "run_child_1",
            error: "Apply conflict: src/auth.ts",
          }),
        ],
      }),
    ];
    const events = [
      event(1, { kind: "workflow_phase", jobId: "wfj_1", title: "Fan-out review", atOrdinal: 0 }),
      event(2, { kind: "workflow_log", jobId: "wfj_1", message: "Dispatching 2 reviewers." }),
    ];
    const html = renderToStaticMarkup(
      createElement(WorkflowJobsPanel, { jobs, events, isSampleMode: true }),
    );
    expect(html).toContain('aria-label="Dynamic workflow"');
    expect(html).toContain("Plan revision 1");
    expect(html).toContain("Completed");
    expect(html).toContain("Reviewer");
    expect(html).toContain("Implementer");
    expect(html).toContain("Review the diff carefully and return structured findings.");
    expect(html).toContain("System prompt");
    expect(html).toContain("Fan-out review");
    expect(html).toContain("Dispatching 2 reviewers.");
    expect(html).toContain("Review auth.ts");
    expect(html).toContain('href="/chat?id=run_child_0"');
    expect(html).toContain('href="/chat?id=run_child_1"');
    expect(html).toContain("Structured result (JSON)");
    expect(html).toContain("Apply conflict: src/auth.ts");
    expect(html).toContain("1,240 in, 180 out");
    expect(html).toContain("&quot;verdict&quot;: &quot;approve&quot;");
  });

  test("renders nothing when a run has no workflow jobs", () => {
    const html = renderToStaticMarkup(
      createElement(WorkflowJobsPanel, { jobs: [], events: [], isSampleMode: true }),
    );
    expect(html).toBe("");
  });
});
