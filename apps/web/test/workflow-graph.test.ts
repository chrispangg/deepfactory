import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { layoutPlanGraph } from "../src/lib/plan-graph-layout";
import { WorkflowDag } from "../src/features/chat/components/workflow-graph";
import {
  WorkflowSessionStrip,
} from "../src/features/chat/components/workflow-jobs";
import {
  buildWorkflowGraphModel,
  WORKFLOW_GRAPH_ROOT_ID,
} from "../src/features/chat/utils/workflow-graph";
import {
  buildWorkflowJobView,
  workflowAgentLabel,
} from "../src/features/chat/utils/workflow-jobs";
import {
  buildWorkflowSessionTabs,
  resolveWorkflowTranscriptSelection,
} from "../src/features/chat/utils/workflow-transcript";
import type {
  WorkflowJobRecord,
  WorkflowPlanGraph,
  WorkflowStepRecord,
  WorkflowWorkerSpec,
} from "../src/types/api";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, second)).toISOString();

const reviewer: WorkflowWorkerSpec = {
  name: "reviewer",
  systemPrompt: "Review the diff and return structured findings.",
  role: "review",
  applyChanges: false,
};
const verifier: WorkflowWorkerSpec = {
  name: "verifier",
  systemPrompt: "Verify findings independently.",
  role: "verify",
  applyChanges: false,
};
const fixer: WorkflowWorkerSpec = {
  name: "fixer",
  systemPrompt: "Apply the confirmed fix.",
  role: "implement",
  applyChanges: true,
};

const graph: WorkflowPlanGraph = {
  phases: [
    { id: "review", title: "Fan-out review" },
    { id: "apply", title: "Apply fix" },
  ],
  nodes: [
    { id: "review-a", worker: "reviewer", title: "Review auth", phase: "review", kind: "agent" },
    { id: "review-b", worker: "reviewer", title: "Review tokens", phase: "review", kind: "agent" },
    { id: "verify", worker: "verifier", title: "Verify finding", phase: "review", kind: "verify" },
    { id: "apply", worker: "fixer", title: "Apply fix", phase: "apply", kind: "revise", notes: "Only after confirmation" },
  ],
  edges: [
    { id: "a-verify", from: "review-a", to: "verify", kind: "next" },
    { id: "b-verify", from: "review-b", to: "verify", kind: "branch" },
    { id: "verify-apply", from: "verify", to: "apply", kind: "next" },
    { id: "apply-loop", from: "apply", to: "verify", kind: "loop", label: "re-check" },
  ],
};

function step(ordinal: number, patch: Partial<WorkflowStepRecord> = {}): WorkflowStepRecord {
  return {
    id: `step-${ordinal}`,
    ordinal,
    callHash: `hash-${ordinal}`,
    workerName: "reviewer",
    title: `Step ${ordinal}`,
    prompt: `Prompt ${ordinal}`,
    changes: "none",
    status: "succeeded",
    createdAt: at(ordinal),
    startedAt: at(ordinal),
    finishedAt: at(ordinal + 5),
    ...patch,
  };
}

function job(patch: Partial<WorkflowJobRecord> = {}): WorkflowJobRecord {
  return {
    id: "wfj_graph",
    planRevision: 1,
    status: "completed",
    workers: [reviewer, verifier, fixer],
    steps: [],
    graph,
    createdAt: at(0),
    startedAt: at(0),
    finishedAt: at(40),
    updatedAt: at(40),
    ...patch,
  };
}

describe("workflow DAG view model", () => {
  test("maps plan nodes to steps by nodeId, title and worker, and appends unmatched steps", () => {
    const steps = [
      step(0, { workerName: "reviewer", title: "Review auth", nodeId: "review-a" }),
      step(1, { workerName: "reviewer", title: "Review tokens" }),
      step(2, { workerName: "verifier", title: "Verify finding" }),
      step(3, { workerName: "fixer", title: "Apply fix", changes: "apply" }),
      step(4, { workerName: "reviewer", title: "Extra live check" }),
    ];
    const model = buildWorkflowGraphModel(buildWorkflowJobView(job({ steps })));
    expect(model.hasMetadata).toBe(true);
    expect(model.nodes[0]).toMatchObject({
      id: WORKFLOW_GRAPH_ROOT_ID,
      label: "Default",
      kind: "root",
      status: "succeeded",
      isRoot: true,
    });
    expect(model.nodes.find((node) => node.id === "review-a")).toMatchObject({
      label: "Review auth",
      stepIds: ["step-0"],
      latestStepId: "step-0",
      status: "succeeded",
    });
    expect(model.nodes.find((node) => node.id === "review-b")?.stepIds).toEqual(["step-1"]);
    expect(model.nodes.find((node) => node.id === "verify")?.stepIds).toEqual(["step-2"]);
    expect(model.nodes.find((node) => node.id === "apply")).toMatchObject({
      kind: "revise",
      note: "Only after confirmation",
      stepIds: ["step-3"],
    });
    // Unmatched live steps are appended rather than hidden.
    expect(model.nodes.map((node) => node.id)).toContain("__step_4");
    expect(model.nodes.at(-1)).toMatchObject({
      label: "Extra live check",
      stepIds: ["step-4"],
    });
    expect(model.edges.find((edge) => edge.id === "a-verify")).toMatchObject({
      source: "review-a",
      target: "verify",
      kind: "next",
      style: "used",
    });
    expect(model.edges.find((edge) => edge.id === "b-verify")?.style).toBe("used");
    expect(model.edges.find((edge) => edge.id === "apply-loop")).toMatchObject({
      kind: "loop",
      style: "loop",
      label: "re-check",
    });
    expect(model.edges.find((edge) => edge.id === "root-review-a")).toMatchObject({
      source: WORKFLOW_GRAPH_ROOT_ID,
      style: "used",
    });
    expect(model.phases.map((phase) => phase.title)).toEqual(["Fan-out review", "Apply fix"]);
  });

  test("shows planned nodes and edges before any step starts, and aggregates running loops", () => {
    const planned = buildWorkflowGraphModel(buildWorkflowJobView(job({ status: "running", steps: [] })));
    expect(planned.nodes.find((node) => node.id === "review-a")).toMatchObject({
      status: "pending",
      isPlanned: true,
    });
    expect(planned.edges.every((edge) => edge.style !== "used")).toBe(true);
    expect(planned.edges.find((edge) => edge.id === "root-review-a")?.style).toBe("planned");

    const looped = buildWorkflowGraphModel(
      buildWorkflowJobView(
        job({
          status: "running",
          steps: [
            step(0, { workerName: "reviewer", title: "Review auth", status: "running" }),
            step(1, { workerName: "fixer", title: "Apply fix", status: "succeeded" }),
            step(2, { workerName: "verifier", title: "Verify finding", status: "succeeded" }),
          ],
        }),
      ),
    );
    expect(looped.nodes.find((node) => node.id === "verify")).toMatchObject({
      stepIds: ["step-2"],
      status: "succeeded",
    });
    expect(looped.edges.find((edge) => edge.id === "apply-loop")?.style).toBe("loop");
  });

  test("falls back to a live DAG from phases, steps and timing without graph metadata", () => {
    const events = [
      {
        seq: 1,
        runId: "run_root",
        ts: at(0),
        event: { kind: "workflow_phase" as const, jobId: "wfj_graph", title: "Fan-out", atOrdinal: 0 },
      },
      {
        seq: 2,
        runId: "run_root",
        ts: at(10),
        event: { kind: "workflow_phase" as const, jobId: "wfj_graph", title: "Apply", atOrdinal: 2 },
      },
    ];
    const steps = [
      step(0, { title: "Review A", startedAt: at(0), finishedAt: at(8) }),
      step(1, { title: "Review B", startedAt: at(0), finishedAt: at(9) }),
      step(2, { title: "Apply", workerName: "fixer", changes: "apply", startedAt: at(12), finishedAt: at(20) }),
    ];
    const view = buildWorkflowJobView(job({ graph: undefined, steps }), events);
    const model = buildWorkflowGraphModel(view);
    expect(model.hasMetadata).toBe(false);
    expect(model.nodes.map((node) => node.id)).toEqual([
      WORKFLOW_GRAPH_ROOT_ID,
      "step-0",
      "step-1",
      "step-2",
    ]);
    expect(model.nodes[0]?.label).toBe("Default");
    // Steps 0 and 1 overlap in time, so they share the parallel phase and both connect to step 2.
    expect(model.edges.some((edge) => edge.source === "step-0" && edge.target === "step-2")).toBe(true);
    expect(model.edges.some((edge) => edge.source === "step-1" && edge.target === "step-2")).toBe(true);
    expect(model.phases.map((phase) => phase.title)).toEqual(["Fan-out", "Apply"]);
  });
});

describe("plan graph layout", () => {
  test("places phases as columns, parallel nodes as stacked lanes, and routes loop edges", () => {
    const layout = layoutPlanGraph({
      phases: [
        { id: "review", title: "Fan-out review" },
        { id: "apply", title: "Apply fix" },
      ],
      nodes: [
        { id: "root", label: "Default", phase: "review", status: "succeeded" },
        { id: "a", label: "Review A", phase: "review" },
        { id: "b", label: "Review B", phase: "review" },
        { id: "apply", label: "Apply", phase: "apply" },
      ],
      edges: [
        { id: "e1", source: "a", target: "apply", style: "used" },
        { id: "e2", source: "b", target: "apply", style: "used" },
        { id: "e3", source: "apply", target: "a", kind: "loop", style: "loop" },
      ],
    });
    expect(layout.groups.map((group) => group.title)).toEqual(["Fan-out review", "Apply fix"]);
    const byId = new Map(layout.nodes.map((node) => [node.id, node]));
    // Same phase nodes stack vertically; the apply phase sits to the right.
    expect(byId.get("root")!.x).toBe(byId.get("a")!.x);
    expect(byId.get("a")!.y).toBeGreaterThan(byId.get("root")!.y);
    expect(byId.get("apply")!.x).toBeGreaterThan(byId.get("a")!.x);
    const loop = layout.links.find((link) => link.id === "e3")!;
    expect(loop.style).toBe("loop");
    expect(loop.points.length).toBeGreaterThanOrEqual(4);
    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);
  });
});

describe("workflow sessions and transcript selection", () => {
  test("lists Default first, then each step's child run with friendly labels", () => {
    const tabs = buildWorkflowSessionTabs([
      job({
        steps: [
          step(0, { title: "Review auth", childRunId: "run_child_0", status: "succeeded" }),
          step(1, { title: "Apply fix", workerName: "fixer", childRunId: "run_child_1", status: "failed" }),
        ],
      }),
    ]);
    expect(tabs.map((tab) => tab.label)).toEqual(["Default", "Review auth", "Apply fix"]);
    expect(tabs[0]).toMatchObject({ kind: "root", workerLabel: "Default" });
    expect(tabs[1]).toMatchObject({ kind: "step", stepId: "step-0", childRunId: "run_child_0" });
    expect(tabs[2]).toMatchObject({ kind: "step", stepId: "step-1", childRunId: "run_child_1" });
  });

  test("labels the standalone workflow foreman Default while keeping the internal worker name", () => {
    expect(workflowAgentLabel("foreman")).toBe("Default");
    expect(workflowAgentLabel(undefined)).toBe("Default");
    expect(workflowAgentLabel("reviewer")).toBe("reviewer");
    // The underlying job/step records keep the canonical worker name `foreman`.
    const view = buildWorkflowJobView(
      job({ steps: [step(0, { workerName: "foreman", title: "Coordinate" })] }),
    );
    expect(view.steps[0]?.workerName).toBe("foreman");
    expect(workflowAgentLabel(view.steps[0]?.workerName)).toBe("Default");
  });

  test("lists every plan revision's steps newest first after the Default root tab", () => {
    const tabs = buildWorkflowSessionTabs([
      job({
        id: "wfj_1",
        planRevision: 1,
        steps: [step(0, { title: "First plan step", childRunId: "run_child_1" })],
      }),
      job({
        id: "wfj_2",
        planRevision: 2,
        createdAt: at(20),
        updatedAt: at(40),
        steps: [step(0, { title: "Second plan step", childRunId: "run_child_2" })],
      }),
    ]);
    expect(tabs.map((tab) => tab.label)).toEqual(["Default", "Second plan step", "First plan step"]);
    expect(tabs[1]).toMatchObject({ jobId: "wfj_2", planRevision: 2, childRunId: "run_child_2" });
  });

  test("resolves node clicks to that node's latest step or a planned node", () => {
    const jobs = [
      job({
        steps: [step(0, { title: "Review auth", childRunId: "run_child_0" })],
      }),
    ];
    expect(resolveWorkflowTranscriptSelection(jobs, { kind: "root" })).toMatchObject({
      kind: "root",
      label: "Default",
    });
    expect(
      resolveWorkflowTranscriptSelection(jobs, { kind: "step", jobId: "wfj_graph", stepId: "step-0" }),
    ).toMatchObject({
      kind: "step",
      label: "Review auth",
      workerLabel: "reviewer",
      childRunId: "run_child_0",
      ordinal: 0,
      planRevision: 1,
    });
    expect(
      resolveWorkflowTranscriptSelection(jobs, { kind: "node", jobId: "wfj_graph", nodeId: "review-a" }),
    ).toMatchObject({ kind: "step", stepId: "step-0", childRunId: "run_child_0" });
    expect(
      resolveWorkflowTranscriptSelection(jobs, { kind: "node", jobId: "wfj_graph", nodeId: "apply" }),
    ).toMatchObject({ kind: "planned", label: "Apply fix", workerLabel: "fixer", nodeId: "apply" });
    expect(
      resolveWorkflowTranscriptSelection(jobs, { kind: "node", jobId: "wfj_graph", nodeId: WORKFLOW_GRAPH_ROOT_ID }),
    ).toMatchObject({ kind: "root", label: "Default" });
  });

  test("renders DAG nodes as accessible buttons and the session strip with Default first", () => {
    const view = buildWorkflowJobView(
      job({ steps: [step(0, { title: "Review auth", nodeId: "review-a", childRunId: "run_child_0" })] }),
    );
    const html = renderToStaticMarkup(
      createElement(WorkflowDag, {
        job: view,
        selection: { kind: "step", jobId: "wfj_graph", stepId: "step-0" },
        onSelect: () => {},
      }),
    );
    expect(html).toContain('aria-label="Workflow plan graph, plan revision 1"');
    expect(html).toContain("Review auth");
    expect(html).toContain("Default");
    expect(html).toContain('aria-pressed="true"');

    const tabs = buildWorkflowSessionTabs([job({ steps: [step(0, { title: "Review auth", childRunId: "run_child_0" })] })]);
    const strip = renderToStaticMarkup(
      createElement(WorkflowSessionStrip, {
        tabs,
        selection: { kind: "root" },
        onSelect: () => {},
      }),
    );
    expect(strip).toContain('aria-label="Workflow sessions"');
    expect(strip).toContain("Default");
    expect(strip).toContain("Review auth");
    expect(strip).toContain('aria-current="page"');
  });
});
