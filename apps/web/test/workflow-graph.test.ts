import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { layoutPlanGraph } from "../src/lib/plan-graph-layout";
import { SessionList } from "../src/features/chat/components/session-list";
import { WorkflowMap } from "../src/features/chat/components/workflow-graph";
import {
  buildWorkflowGraphModel,
  WORKFLOW_GRAPH_ROOT_ID,
} from "../src/features/chat/utils/workflow-graph";
import {
  buildWorkflowJobView,
  workflowAgentLabel,
} from "../src/features/chat/utils/workflow-jobs";
import {
  buildSessionNavigation,
  selectedMapNodeSession,
  selectedSession,
  type ChatSession,
} from "../src/features/chat/utils/session-navigation";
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

function navigation(...jobs: WorkflowJobRecord[]) {
  return buildSessionNavigation({
    kind: "run",
    detail: {
      run: {
        id: "run_root",
        status: "succeeded",
        startedAt: at(0),
        workerName: "foreman",
        scopePath: [],
        harnessType: "mock",
      },
      messages: [],
      eventsCount: 0,
      workflowJobs: jobs,
    },
    events: [],
  })!;
}

describe("workflow sessions and transcript selection", () => {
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

  test("lists Main chat with Default, latest revision first, keeping every step and planned node", () => {
    const nav = navigation(
      job({ id: "wfj_1", graph: undefined, steps: [step(0, { title: "First plan step" })] }),
      job({
        id: "wfj_2",
        planRevision: 2,
        steps: [
          step(0, { title: "Review auth", childRunId: "run_child_0", nodeId: "review-a" }),
          step(1, { title: "Review tokens", childRunId: "run_child_1", nodeId: "review-b" }),
        ],
      }),
    );
    expect(nav.items.map((item) => item.label)).toEqual([
      "Main chat",
      "Review auth",
      "Review tokens",
      "Verify finding",
      "Apply fix",
      "First plan step",
    ]);
    expect(nav.root).toMatchObject({ href: "/chat?id=run_root", subtitle: "Default" });
    expect(nav.items[1]).toMatchObject({
      href: "/chat?id=run_root&job=wfj_2&step=step-0",
      group: "Plan revision 2 · Fan-out review",
      transcript: { stepId: "step-0", childRunId: "run_child_0", ordinal: 0, planRevision: 2 },
    });
    const resolve = (query: string) => selectedSession(nav, new URLSearchParams(query));
    expect(resolve("job=wfj_1&step=step-0").label).toBe("First plan step");
    expect(resolve("job=wfj_2&node=review-a")).toBe(nav.items[1]!);
    expect(resolve("job=wfj_2&node=apply").transcript).toMatchObject({
      kind: "planned",
      label: "Apply fix",
      workerLabel: "fixer",
      nodeId: "apply",
    });
    expect(resolve("job=wfj_2&node=__root__")).toBe(nav.root);
    expect(resolve("job=stale&step=step-0")).toBe(nav.root);
    expect(resolve("job=wfj_1&step=missing")).toBe(nav.root);
  });

  test("links each handoff to the most recent preceding visit, with no handoffs inferred from timing", () => {
    const steps = [
      step(0, { nodeId: "review-a", result: { verdict: "request_changes" } }),
      step(1, { nodeId: "review-b" }),
      step(2, { nodeId: "verify", workerName: "verifier" }),
      step(3, { nodeId: "apply", workerName: "fixer" }),
      step(4, { nodeId: "verify", workerName: "verifier" }),
      step(5, { nodeId: "apply", workerName: "fixer", status: "failed", error: "Apply conflict" }),
    ];
    const nav = navigation(job({ steps }));
    const [review, tokens, first, apply, again, retry] = nav.items.slice(1);
    expect(first?.inputs).toEqual([review!.href, tokens!.href]);
    expect(apply?.inputs).toEqual([first!.href]);
    expect(again?.inputs).toContain(apply!.href);
    expect(retry?.inputs).toEqual([again!.href]);
    expect(retry?.transcript?.error).toBe("Apply conflict");
    expect(review?.summary).toBe("request changes");
    expect(selectedSession(nav, new URLSearchParams("job=wfj_graph&node=verify"))).toBe(again!);
    expect(selectedSession(nav, new URLSearchParams("job=wfj_graph&step=step-2"))).toBe(first!);
    const fallback = navigation(job({ steps, graph: undefined }));
    expect(fallback.maps[0]?.source).toBe("timing");
    expect(fallback.items.every((item) => !item.inputs.length)).toBe(true);
  });

  test("timeline summaries preserve code identifiers and tolerate incomplete results", () => {
    const steps = [
      step(0, { result: { summary: "Keep retry_ledger and customer_id." } }),
      step(1, { result: JSON.stringify({ note: "Read orders_v2.sql" }) }),
      step(2, { result: { message: "a".repeat(2_000) } }),
      step(3, { result: { verdict: "request_changes" } }),
    ];
    const nav = navigation(job({ steps, graph: undefined }));
    expect(nav.items.slice(1).map((item) => item.summary)).toEqual([
      "Keep retry_ledger and customer_id.",
      "Read orders_v2.sql",
      "Structured result available",
      "request changes",
    ]);
  });

  test("keeps aggregate node activity visible while selection stays on a visit", () => {
    const oneNodeGraph: WorkflowPlanGraph = {
      nodes: [{ id: "review-a", worker: "reviewer", title: "Review auth", kind: "agent" }],
      edges: [],
    };
    const steps = [
      step(0, {
        title: "Review auth",
        workerName: "reviewer",
        nodeId: "review-a",
        status: "running",
        finishedAt: undefined,
      }),
      step(1, {
        title: "Review auth",
        workerName: "reviewer",
        nodeId: "review-a",
        status: "succeeded",
      }),
    ];
    const nav = navigation(job({ status: "running", graph: oneNodeGraph, steps }));
    const visitOne = nav.items.find((item) => item.transcript?.stepId === "step-0")!;
    const visitTwo = nav.items.find((item) => item.transcript?.stepId === "step-1")!;
    const mapNode = nav.maps[0]!.nodes.find((node) => node.id === "review-a")!;
    expect(mapNode.visits?.map((visit) => visit.href)).toEqual([visitOne.href, visitTwo.href]);
    // Aggregate activity is owned by the workflow graph model and stays visible on every view.
    expect(mapNode.status).toBe("running");
    const button = (current: ChatSession) => {
      const markup = renderToStaticMarkup(
        createElement(WorkflowMap, { maps: nav.maps, current, onSelect: () => {} }),
      );
      return (
        markup.match(/<button[^>]*data-testid="workflow-graph-node-review-a"[\s\S]*?<\/button>/)?.[0] ??
        ""
      );
    };
    for (const current of [nav.root, visitOne, visitTwo]) {
      const rendered = button(current);
      expect(rendered).toContain('data-status="running"');
      expect(rendered).toContain("Running");
      expect(rendered).not.toContain("Succeeded");
    }
    expect(button(nav.root)).toContain('aria-pressed="false"');
    expect(button(visitOne)).toContain('aria-pressed="true"');
    expect(button(visitTwo)).toContain('aria-pressed="true"');
    // Click targets still follow the selection, defaulting to the latest visit.
    expect(selectedMapNodeSession(mapNode, nav.root)).toBe(visitTwo);
    expect(selectedMapNodeSession(mapNode, visitOne)).toBe(visitOne);
    expect(selectedMapNodeSession(mapNode, visitTwo)).toBe(visitTwo);
    expect(selectedSession(nav, new URLSearchParams("job=wfj_graph&step=step-0"))).toBe(visitOne);
    expect(selectedSession(nav, new URLSearchParams("job=wfj_graph&step=step-1"))).toBe(visitTwo);
  });

  test("renders accessible step buttons in the map and links to the same session in the list", () => {
    const nav = navigation(job({ steps: [step(0, { title: "Review auth", nodeId: "review-a" })] }));
    const current = nav.items[1]!;
    const map = renderToStaticMarkup(
      createElement(WorkflowMap, {
        maps: nav.maps,
        current,
        onSelect: () => {},
      }),
    );
    expect(map).toContain("Review auth");
    expect(map).toContain("Default");
    expect(map).toContain('aria-pressed="true"');
    const list = renderToStaticMarkup(
      createElement(SessionList, {
        navigation: nav,
        current,
        mode: "sessions",
        isTimed: false,
        onMode: () => {},
        onNavigate: () => {},
      }),
    );
    expect(list).toContain('aria-label="Workflow sessions"');
    expect(list).toContain("Default");
    expect(list).toContain("Review auth");
    expect(list).toContain('aria-current="page"');
    expect(list).toContain('href="/chat?id=run_root&amp;job=wfj_graph&amp;step=step-0"');
  });
});
