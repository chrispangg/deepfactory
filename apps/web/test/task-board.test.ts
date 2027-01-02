import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceTasksPanel } from "../src/features/factory-manager/components/workspace-tasks-panel";
import type { TaskRecord } from "../src/types/api";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 10, minute)).toISOString();

const DESCRIPTION = "Ensure retried checkouts never charge twice and duplicate webhooks return 200.";
const NOTES = "Waiting on schema_signoff gate for 0014_idempotency_ledger.sql.";

function task(patch: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "ptask_test_1",
    factoryId: "ws-test",
    taskKey: "DF-1",
    title: "Add idempotency keys & webhook retry ledger migration",
    description: DESCRIPTION,
    status: "in_progress",
    priority: "high",
    tags: ["payments", "migration"],
    notes: NOTES,
    linkedRunIds: [],
    prRefs: [
      {
        url: "https://github.com/acme-eng/payments-api/pull/412",
        number: 412,
        repo: "acme-eng/payments-api",
        status: "open",
      },
    ],
    version: 2,
    createdAt: at(0),
    updatedAt: at(12),
    ...patch,
  };
}

function panel(viewMode: "list" | "kanban") {
  return createElement(WorkspaceTasksPanel, {
    asPage: false,
    tasks: [task()],
    workspaceRequests: [],
    runs: [],
    blueprintTasks: [],
    gates: [],
    inspectedId: null,
    canWrite: true,
    canApproveGate: true,
    canStopRuns: true,
    viewMode,
    onViewModeChange: () => {},
    onCreateTask: async () => ({ ok: true }),
    onUpdateTask: async () => ({ ok: true }),
    onDeleteTask: async () => ({ ok: true }),
    onLoadTaskRuns: async () => [],
    onInspect: () => {},
    onApproveGate: async () => true,
    onStopRun: async () => true,
    onStopTask: async () => true,
  });
}

describe("Task Board list/board description handling", () => {
  test("List view renders task metadata and chips without the description or notes", () => {
    const html = renderToStaticMarkup(panel("list"));
    expect(html).toContain("DF-1");
    expect(html).toContain("Add idempotency keys &amp; webhook retry ledger migration");
    expect(html).toContain("High");
    expect(html).toContain("In Progress");
    expect(html).toContain("#payments");
    expect(html).toContain("#migration");
    expect(html).toContain("PR #412");
    expect(html).not.toContain(DESCRIPTION);
    expect(html).not.toContain("Ensure retried checkouts");
    expect(html).not.toContain(NOTES);
    expect(html).not.toContain("Waiting on schema_signoff gate");
    // Neither visible text nor an accessible label/tooltip carries the description.
    expect(html).not.toMatch(/(?:title|aria-label)="[^"]*Ensure retried checkouts/);
    expect(html).not.toMatch(/(?:title|aria-label)="[^"]*Waiting on schema_signoff gate/);
  });

  test("Kanban rows render without the description or notes", () => {
    const html = renderToStaticMarkup(panel("kanban"));
    expect(html).toContain("DF-1");
    expect(html).toContain("Add idempotency keys &amp; webhook retry ledger migration");
    expect(html).not.toContain(DESCRIPTION);
    expect(html).not.toContain("Ensure retried checkouts");
    expect(html).not.toContain(NOTES);
    expect(html).not.toContain("Waiting on schema_signoff gate");
  });
});
