import type { ChatApi, ChatSource } from "./chat-source";
import { buildChat, type Chat } from "./build-chat";
import type {
  EventRecord,
  RunDetailResponse,
  RunRecord,
  WorkflowJobRecord,
  WorkflowStepStatus,
} from "../../../types/api";
import {
  buildWorkflowGraphModel,
  WORKFLOW_GRAPH_ROOT_ID,
} from "./workflow-graph";
import {
  buildWorkflowJobView,
  sortWorkflowJobs,
  sortWorkflowSteps,
  WORKFLOW_DEFAULT_AGENT_LABEL,
  workflowAgentLabel,
} from "./workflow-jobs";

export interface WorkflowSessionTab {
  key: string;
  kind: "root" | "step";
  label: string;
  workerLabel: string;
  jobId?: string;
  planRevision?: number;
  stepId?: string;
  ordinal?: number;
  childRunId?: string;
  status?: WorkflowStepStatus;
}

export type WorkflowTranscriptSelection =
  | { kind: "root" }
  | { kind: "step"; jobId: string; stepId: string }
  | { kind: "node"; jobId: string; nodeId: string };

export interface ResolvedWorkflowTranscript {
  kind: "root" | "planned" | "step";
  label: string;
  workerLabel: string;
  jobId?: string;
  planRevision?: number;
  ordinal?: number;
  stepId?: string;
  childRunId?: string;
  stepStatus?: WorkflowStepStatus;
  nodeId?: string;
}

export interface WorkflowTranscriptData {
  source: ChatSource;
  chat: Chat;
  run?: RunRecord;
}

/** Root standalone foreman conversation first ("Default"), then each workflow step's child run. */
export function buildWorkflowSessionTabs(jobs: readonly WorkflowJobRecord[]): WorkflowSessionTab[] {
  const tabs: WorkflowSessionTab[] = [
    {
      key: "root",
      kind: "root",
      label: WORKFLOW_DEFAULT_AGENT_LABEL,
      workerLabel: WORKFLOW_DEFAULT_AGENT_LABEL,
    },
  ];
  for (const job of sortWorkflowJobs(jobs)) {
    for (const step of sortWorkflowSteps(job.steps ?? [])) {
      tabs.push({
        key: `step:${job.id}:${step.id}`,
        kind: "step",
        label: step.title ?? step.workerName,
        workerLabel: workflowAgentLabel(step.workerName),
        jobId: job.id,
        planRevision: job.planRevision,
        stepId: step.id,
        ordinal: step.ordinal,
        ...(step.childRunId ? { childRunId: step.childRunId } : {}),
        status: step.status,
      });
    }
  }
  return tabs;
}

/** Resolves a DAG node or session selection against the current job records. */
export function resolveWorkflowTranscriptSelection(
  jobs: readonly WorkflowJobRecord[],
  selection: WorkflowTranscriptSelection,
): ResolvedWorkflowTranscript {
  const root: ResolvedWorkflowTranscript = {
    kind: "root",
    label: WORKFLOW_DEFAULT_AGENT_LABEL,
    workerLabel: WORKFLOW_DEFAULT_AGENT_LABEL,
  };
  if (selection.kind === "root") return root;
  const job = jobs.find((entry) => entry.id === selection.jobId);
  if (!job) return root;
  const view = buildWorkflowJobView(job);
  const stepById = new Map(view.steps.map((step) => [step.id, step]));
  const resolveStep = (stepId: string): ResolvedWorkflowTranscript | undefined => {
    const step = stepById.get(stepId);
    if (!step) return undefined;
    return {
      kind: "step",
      label: step.title ?? workflowAgentLabel(step.workerName),
      workerLabel: workflowAgentLabel(step.workerName),
      jobId: job.id,
      planRevision: job.planRevision,
      ordinal: step.ordinal,
      stepId: step.id,
      ...(step.childRunId ? { childRunId: step.childRunId } : {}),
      stepStatus: step.status,
    };
  };
  if (selection.kind === "step") {
    const resolved = resolveStep(selection.stepId);
    return resolved ?? root;
  }
  if (selection.nodeId === WORKFLOW_GRAPH_ROOT_ID) return root;
  const graph = buildWorkflowGraphModel(view);
  const node = graph.nodes.find((entry) => entry.id === selection.nodeId);
  if (!node) return root;
  if (node.isRoot) return root;
  if (node.latestStepId) {
    const resolved = resolveStep(node.latestStepId);
    if (resolved) return resolved;
  }
  const graphNode = job.graph?.nodes.find((entry) => entry.id === selection.nodeId);
  const workerName = graphNode?.worker ?? node.workerName;
  return {
    kind: "planned",
    label: node.label,
    workerLabel: workerName ? workflowAgentLabel(workerName) : "Planned step",
    jobId: job.id,
    planRevision: job.planRevision,
    nodeId: node.id,
  };
}

export function isWorkflowTranscriptRunActive(run: RunRecord | undefined): boolean {
  return run?.status === "running" || run?.status === "queued" || run?.status === "cancelling";
}

/**
 * Cached child transcripts are reused once the child is settled; an active child reloads on every
 * workflow reload or poll tick so its chat content keeps up live.
 */
export function shouldReloadWorkflowTranscript(
  cached: WorkflowTranscriptData | undefined,
): boolean {
  return !cached || isWorkflowTranscriptRunActive(cached.run);
}

/** Builds a read-only child transcript from run detail + events. */
export function buildWorkflowTranscriptData(
  detail: RunDetailResponse,
  events: EventRecord[],
): WorkflowTranscriptData {
  const source: ChatSource = { kind: "run", detail, events, loadedAt: Date.now() };
  return { source, chat: buildChat(source), run: detail.run };
}

/** Loads one child run's detail and events for the workflow transcript panel. */
export async function loadWorkflowTranscript(
  api: Pick<ChatApi, "getRunDetail" | "getRunEvents">,
  runId: string,
): Promise<WorkflowTranscriptData> {
  const detail = await api.getRunDetail(runId);
  const { events } = await api.getRunEvents(runId);
  return buildWorkflowTranscriptData(detail, events);
}
