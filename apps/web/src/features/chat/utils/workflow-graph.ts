import type { PlanGraphLinkStyle, PlanGraphStatus } from "../../../lib/plan-graph-layout";
import type {
  WorkflowJobStatus,
  WorkflowPlanGraphEdgeKind,
  WorkflowPlanGraphNodeKind,
  WorkflowStepStatus,
} from "../../../types/api";
import type {
  WorkflowJobView,
  WorkflowStepView,
  WorkflowTimelineItem,
} from "./workflow-jobs";
import { WORKFLOW_DEFAULT_AGENT_LABEL, workflowAgentLabel } from "./workflow-jobs";

export const WORKFLOW_GRAPH_ROOT_ID = "__root__";

export interface WorkflowGraphNodeModel {
  id: string;
  label: string;
  sublabel?: string;
  note?: string;
  phase?: string;
  kind?: WorkflowPlanGraphNodeKind | "root" | "agent";
  status: PlanGraphStatus;
  /** Steps mapped to this node, in ordinal order. */
  stepIds: string[];
  latestStepId?: string;
  workerName?: string;
  isRoot?: boolean;
  isPlanned?: boolean;
}

export interface WorkflowGraphEdgeModel {
  id: string;
  source: string;
  target: string;
  kind: WorkflowPlanGraphEdgeKind;
  style: PlanGraphLinkStyle;
  label?: string;
}

export interface WorkflowGraphPhaseModel {
  id: string;
  title: string;
}

export interface WorkflowGraphModel {
  nodes: WorkflowGraphNodeModel[];
  edges: WorkflowGraphEdgeModel[];
  phases: WorkflowGraphPhaseModel[];
  hasMetadata: boolean;
}

function stepStatus(status: WorkflowStepStatus): PlanGraphStatus {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "running":
      return "running";
    default:
      return "pending";
  }
}

function jobStatus(status: WorkflowJobStatus): PlanGraphStatus {
  switch (status) {
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "running":
      return "running";
    default:
      return "pending";
  }
}

function normalizeTitle(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** Aggregate matched live steps into one node status: running wins, then the latest step. */
function aggregateStatus(steps: WorkflowStepView[]): PlanGraphStatus {
  if (steps.length === 0) return "pending";
  if (steps.some((step) => step.status === "running")) return "running";
  if (steps.some((step) => step.status === "pending")) return "pending";
  return stepStatus(steps.at(-1)!.status);
}

/** Timeline phases become stable phase ids used by the fallback graph. */
function fallbackPhases(timeline: WorkflowTimelineItem[]): WorkflowGraphPhaseModel[] {
  const phases: WorkflowGraphPhaseModel[] = [];
  for (const item of timeline) {
    if (item.kind !== "phase") continue;
    phases.push({ id: `phase-${item.seq}-${item.id}`, title: item.title });
  }
  return phases;
}

/** A live graph from phases + steps + timing when a job carries no declarative graph metadata. */
function buildFallbackGraph(job: WorkflowJobView): WorkflowGraphModel {
  const steps = job.steps;
  const timelinePhases = fallbackPhases(job.timeline);
  const phaseForStep = (ordinal: number): string | undefined => {
    let current: string | undefined;
    for (let index = 0; index < job.timeline.length; index += 1) {
      const item = job.timeline[index]!;
      if (item.kind !== "phase") continue;
      if (item.atOrdinal !== undefined && item.atOrdinal <= ordinal) {
        const phase = timelinePhases.find((entry) => entry.id === `phase-${item.seq}-${item.id}`);
        if (phase) current = phase.id;
      }
    }
    return current ?? timelinePhases[0]?.id;
  };
  const nodes: WorkflowGraphNodeModel[] = [
    {
      id: WORKFLOW_GRAPH_ROOT_ID,
      label: WORKFLOW_DEFAULT_AGENT_LABEL,
      sublabel: "Standalone foreman",
      kind: "root",
      status: jobStatus(job.status),
      stepIds: [],
      isRoot: true,
    },
  ];
  for (const step of steps) {
    const id = `step-${step.ordinal}`;
    const node: WorkflowGraphNodeModel = {
      id,
      label: step.title ?? step.workerName,
      sublabel: workflowAgentLabel(step.workerName),
      ...(phaseForStep(step.ordinal) ? { phase: phaseForStep(step.ordinal) } : {}),
      kind: "agent",
      status: stepStatus(step.status),
      stepIds: [step.id],
      latestStepId: step.id,
      workerName: step.workerName,
    };
    nodes.push(node);
  }

  // Group steps that overlapped in time into waves so fan-out renders in parallel lanes.
  const waves: WorkflowStepView[][] = [];
  let waveEnd: number | undefined;
  for (const step of steps) {
    const started = step.startedAt ? Date.parse(step.startedAt) : Number.NaN;
    const finished = step.finishedAt ? Date.parse(step.finishedAt) : started + 1;
    const overlaps =
      waves.length > 0 &&
      Number.isFinite(started) &&
      waveEnd !== undefined &&
      started < waveEnd;
    if (!overlaps) {
      waves.push([step]);
      waveEnd = Number.isFinite(finished) ? finished : undefined;
    } else {
      waves.at(-1)!.push(step);
      if (Number.isFinite(finished) && (waveEnd === undefined || finished > waveEnd)) {
        waveEnd = finished;
      }
    }
  }

  const edges: WorkflowGraphEdgeModel[] = [];
  const entrySteps = waves[0] ?? [];
  for (const step of entrySteps) {
    edges.push({
      id: `root-${step.ordinal}`,
      source: WORKFLOW_GRAPH_ROOT_ID,
      target: `step-${step.ordinal}`,
      kind: "next",
      style: "used",
    });
  }
  for (let waveIndex = 1; waveIndex < waves.length; waveIndex += 1) {
    const previous = waves[waveIndex - 1]!;
    const current = waves[waveIndex]!;
    for (const from of previous) {
      for (const to of current) {
        const used = ["succeeded", "running", "failed", "cancelled"].includes(to.status);
        edges.push({
          id: `${from.ordinal}-${to.ordinal}`,
          source: `step-${from.ordinal}`,
          target: `step-${to.ordinal}`,
          kind: "next",
          style: used ? "used" : "planned",
        });
      }
    }
  }
  // Repeated worker + title indicates a bounded loop; draw a return edge to the first run.
  const seen = new Map<string, WorkflowStepView>();
  for (const step of steps) {
    const key = `${step.workerName}:${normalizeTitle(step.title ?? step.promptExcerpt)}`;
    const earlier = seen.get(key);
    if (earlier && earlier.ordinal !== step.ordinal) {
      edges.push({
        id: `loop-${step.ordinal}-${earlier.ordinal}`,
        source: `step-${step.ordinal}`,
        target: `step-${earlier.ordinal}`,
        kind: "loop",
        style: "loop",
      });
    } else if (!earlier) {
      seen.set(key, step);
    }
  }
  return { nodes, edges, phases: timelinePhases, hasMetadata: false };
}

/** Builds the workflow DAG view model from plan graph metadata, falling back to live steps. */
export function buildWorkflowGraphModel(job: WorkflowJobView): WorkflowGraphModel {
  if (!job.graph || job.graph.nodes.length === 0) return buildFallbackGraph(job);
  const graph = job.graph;
  const steps = job.steps;
  const assigned = new Map<string, WorkflowStepView[]>();
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const byWorker = new Map<string, string[]>();
  for (const node of graph.nodes) {
    assigned.set(node.id, []);
    byWorker.set(node.worker, [...(byWorker.get(node.worker) ?? []), node.id]);
  }
  const unmatched: WorkflowStepView[] = [];
  for (const step of steps) {
    let targetId: string | undefined;
    if (step.nodeId && nodeIds.has(step.nodeId)) {
      targetId = step.nodeId;
    } else {
      const titleMatch = graph.nodes.find(
        (node) =>
          node.worker === step.workerName &&
          normalizeTitle(node.title) === normalizeTitle(step.title),
      );
      if (titleMatch) {
        targetId = titleMatch.id;
      } else {
        const candidates = byWorker.get(step.workerName) ?? [];
        targetId =
          candidates.find((id) => (assigned.get(id)?.length ?? 0) === 0) ??
          candidates.find((id) => {
            const kind = graph.nodes.find((node) => node.id === id)?.kind;
            return kind === "loop" || kind === "revise";
          });
      }
    }
    if (targetId) assigned.get(targetId)!.push(step);
    else unmatched.push(step);
  }

  const phases: WorkflowGraphPhaseModel[] = (graph.phases ?? []).map((phase) => ({
    id: phase.id,
    title: phase.title,
  }));
  const nodes: WorkflowGraphNodeModel[] = [
    {
      id: WORKFLOW_GRAPH_ROOT_ID,
      label: WORKFLOW_DEFAULT_AGENT_LABEL,
      sublabel: "Standalone foreman",
      kind: "root",
      status: jobStatus(job.status),
      stepIds: [],
      isRoot: true,
    },
  ];
  for (const node of graph.nodes) {
    const matched = assigned.get(node.id) ?? [];
    const latest = matched.at(-1);
    nodes.push({
      id: node.id,
      label: node.title,
      sublabel: workflowAgentLabel(node.worker),
      ...(node.notes ? { note: node.notes } : {}),
      ...(node.phase ? { phase: node.phase } : {}),
      kind: node.kind ?? "agent",
      status: aggregateStatus(matched),
      stepIds: matched.map((step) => step.id),
      ...(latest ? { latestStepId: latest.id } : {}),
      workerName: node.worker,
      isPlanned: matched.length === 0,
    });
  }
  const lastPhase = graph.phases?.at(-1)?.id;
  for (const step of unmatched) {
    nodes.push({
      id: `__step_${step.ordinal}`,
      label: step.title ?? step.workerName,
      sublabel: workflowAgentLabel(step.workerName),
      ...(lastPhase ? { phase: lastPhase } : {}),
      kind: "agent",
      status: stepStatus(step.status),
      stepIds: [step.id],
      latestStepId: step.id,
      workerName: step.workerName,
    });
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const stepsById = new Map(steps.map((step) => [step.id, step]));
  const nodeSteps = (id: string): WorkflowStepView[] =>
    (nodeById.get(id)?.stepIds ?? [])
      .map((stepId) => stepsById.get(stepId))
      .filter((step): step is WorkflowStepView => step !== undefined);
  const edges: WorkflowGraphEdgeModel[] = [];
  const metadataEdges = graph.edges ?? [];
  const hasIncoming = new Set(
    metadataEdges.filter((edge) => edge.kind !== "loop" && edge.kind !== "revise").map((edge) => edge.to),
  );
  const entryNodes = [
    ...graph.nodes.filter((node) => !hasIncoming.has(node.id)),
    ...unmatched.map((step) => ({ id: `__step_${step.ordinal}` })),
  ];
  for (const node of entryNodes) {
    const target = nodeById.get(node.id);
    edges.push({
      id: `root-${node.id}`,
      source: WORKFLOW_GRAPH_ROOT_ID,
      target: node.id,
      kind: "next",
      style: target && target.stepIds.length > 0 ? "used" : "planned",
    });
  }
  for (const edge of metadataEdges) {
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to)) continue;
    const kind = edge.kind ?? "next";
    const sourceSteps = nodeSteps(edge.from);
    const targetSteps = nodeSteps(edge.to);
    const sourceOrdinals = sourceSteps.map((step) => step.ordinal);
    const targetOrdinals = targetSteps.map((step) => step.ordinal);
    let used = false;
    if (sourceOrdinals.length > 0 && targetOrdinals.length > 0) {
      if (kind === "loop" || kind === "revise") {
        used = targetOrdinals.some((target) =>
          sourceOrdinals.some((source) => target > source),
        );
      } else {
        used = Math.max(...targetOrdinals) > Math.min(...sourceOrdinals);
      }
    }
    const style: PlanGraphLinkStyle =
      kind === "loop" ? "loop" : kind === "revise" ? "revise" : used ? "used" : "planned";
    edges.push({
      id: edge.id,
      source: edge.from,
      target: edge.to,
      kind,
      style,
      ...(edge.label ? { label: edge.label } : {}),
    });
  }
  return { nodes, edges, phases, hasMetadata: true };
}

/** Human label for a step's session tab, using the friendly worker labels. */
export function workflowStepSessionLabel(step: WorkflowStepView): string {
  return step.title ?? workflowAgentLabel(step.workerName);
}
