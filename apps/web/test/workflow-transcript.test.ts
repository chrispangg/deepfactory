import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkflowTranscriptView } from "../src/features/chat/components/workflow-transcript";
import { getSampleRunDetail, getSampleRunEvents } from "../src/lib/sample-data";
import type { ChatApi } from "../src/features/chat/utils/chat-source";
import {
  buildWorkflowTranscriptData,
  isWorkflowTranscriptRunActive,
  loadWorkflowTranscript,
  resolveWorkflowTranscriptSelection,
  shouldReloadWorkflowTranscript,
} from "../src/features/chat/utils/workflow-transcript";
import type { EventRecord, RunDetailResponse, RunMessageRecord, RunRecord, WorkflowJobRecord } from "../src/types/api";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString();

function run(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    parentRunId: "run_root",
    scopePath: [],
    title: `Child ${id}`,
    workerName: "reviewer",
    harnessType: "mock",
    status: "succeeded",
    startedAt: at(0),
    finishedAt: at(10),
    updatedAt: at(10),
    ...patch,
  };
}

function message(runId: string, seq: number, content: string): RunMessageRecord {
  return {
    id: `${runId}-m${seq}`,
    runId,
    seq,
    role: "user",
    content,
    status: "completed",
    createdAt: at(0),
    startedAt: at(0),
  };
}

function event(seq: number, payload: EventRecord["event"]): EventRecord {
  return { seq, runId: "run_child", ts: at(seq), event: payload };
}

function detail(record: RunRecord, extra: Partial<RunDetailResponse> = {}): RunDetailResponse {
  return {
    run: record,
    messages: [message(record.id, 1, "Review auth.ts")],
    eventsCount: 2,
    ...extra,
  };
}

const childEvents: EventRecord[] = [
  event(1, {
    kind: "tool_use",
    callId: "c1",
    name: "Read",
    input: { path: "src/auth.ts" },
  }),
  event(2, { kind: "tool_result", callId: "c1", output: "export function auth() {}" }),
  event(3, { kind: "assistant_text", text: "Found one issue in **auth.ts**." }),
];

describe("workflow child transcript loading", () => {
  test("loads child run detail and events and builds the same chat turns as a run", async () => {
    const calls: string[] = [];
    const api: Pick<ChatApi, "getRunDetail" | "getRunEvents"> = {
      getRunDetail: async (id) => {
        calls.push(`detail:${id}`);
        return detail(run(id));
      },
      getRunEvents: async (id) => {
        calls.push(`events:${id}`);
        return { events: childEvents };
      },
    };
    const loaded = await loadWorkflowTranscript(api, "run_child");
    expect(calls).toEqual(["detail:run_child", "events:run_child"]);
    expect(loaded.run?.id).toBe("run_child");
    expect(loaded.chat.turns).toHaveLength(1);
    expect(loaded.chat.turns[0]?.lead).toMatchObject({ kind: "message", text: "Review auth.ts" });
    expect(loaded.chat.turns[0]?.activity.map((item) => item.kind)).toEqual(["tools", "text"]);
    expect(loaded.chat.parentRunId).toBe("run_root");
  });

  test("sample workflow child runs load real messages, tools, assistant text and structured output", () => {
    const sample = getSampleRunDetail("run_01j9wf_child_001");
    expect(sample).not.toBeNull();
    const data = buildWorkflowTranscriptData(sample!, getSampleRunEvents("run_01j9wf_child_001"));
    expect(data.chat.turns[0]?.activity.some((item) => item.kind === "text")).toBe(true);
    expect(data.run?.outputs?.structuredOutput).toMatchObject({ verdict: "approve_with_findings" });
  });

  test("caches settled children but reloads active ones for live workflow refreshes", () => {
    const settled = buildWorkflowTranscriptData(detail(run("run_child")), childEvents);
    expect(isWorkflowTranscriptRunActive(settled.run)).toBe(false);
    expect(shouldReloadWorkflowTranscript(settled)).toBe(false);

    const active = buildWorkflowTranscriptData(
      detail(run("run_child", { status: "running", finishedAt: undefined }), { eventsCount: 1 }),
      childEvents.slice(0, 1),
    );
    expect(isWorkflowTranscriptRunActive(active.run)).toBe(true);
    expect(shouldReloadWorkflowTranscript(active)).toBe(true);
    expect(shouldReloadWorkflowTranscript(undefined)).toBe(true);
  });

  test("renders loading, error, not-started, ready and structured final result states", () => {
    const resolved = resolveWorkflowTranscriptSelection(
      [
        {
          id: "wfj_1",
          planRevision: 1,
          status: "completed",
          workers: [],
          steps: [
            {
              id: "step-0",
              ordinal: 0,
              workerName: "reviewer",
              title: "Review auth",
              prompt: "Review auth",
              changes: "none",
              childRunId: "run_child",
              status: "succeeded",
              createdAt: at(0),
            },
          ],
          createdAt: at(0),
        } satisfies WorkflowJobRecord,
      ],
      { kind: "step", jobId: "wfj_1", stepId: "step-0" },
    );
    expect(resolved).toMatchObject({ kind: "step", label: "Review auth", childRunId: "run_child" });

    const loading = renderToStaticMarkup(
      createElement(WorkflowTranscriptView, {
        resolved,
        state: { status: "loading" },
        onRetry: () => {},
        isTimed: false,
      }),
    );
    expect(loading).toContain("Loading transcript");
    expect(loading).toContain('aria-label="Workflow transcript: Review auth"');
    expect(loading).toContain('href="/chat?id=run_child"');

    const failed = renderToStaticMarkup(
      createElement(WorkflowTranscriptView, {
        resolved,
        state: { status: "error", error: "boom" },
        onRetry: () => {},
        isTimed: false,
      }),
    );
    expect(failed).toContain("Couldn&#x27;t load this transcript. boom");
    expect(failed).toContain("Try again");

    const planned = renderToStaticMarkup(
      createElement(WorkflowTranscriptView, {
        resolved: {
          kind: "planned",
          label: "Apply fix",
          workerLabel: "fixer",
          jobId: "wfj_1",
          planRevision: 1,
          nodeId: "apply",
        },
        state: { status: "idle" },
        onRetry: () => {},
        isTimed: false,
      }),
    );
    expect(planned).toContain("This step hasn&#x27;t started yet.");

    const data = buildWorkflowTranscriptData(
      detail(
        run("run_child", {
          outputs: {
            summary: "Found one issue.",
            structuredOutput: { verdict: "approve_with_findings", findings: ["F-1"] },
          },
        }),
      ),
      childEvents,
    );
    const ready = renderToStaticMarkup(
      createElement(WorkflowTranscriptView, {
        resolved,
        state: { status: "ready", data },
        onRetry: () => {},
        isTimed: false,
      }),
    );
    expect(ready).toContain("Found one issue in");
    expect(ready).toContain("Read");
    expect(ready).toContain("Structured final result (JSON)");
    expect(ready).toContain("approve_with_findings");
    expect(ready).toContain("Read-only transcript");
  });
});
