import { chatRoute } from "../../../lib/control-plane-routes";
import type {
  PlanGraphEdgeSpec,
  PlanGraphPhaseSpec,
  PlanGraphStatus,
} from "../../../lib/plan-graph-layout";
import { getStageLabel } from "../../../lib/stages";
import type {
  BlueprintRunDetailResponse,
  BlueprintRunSessionSummary,
  RunRecord,
} from "../../../types/api";
import type { ChatSource } from "./chat-source";
import { buildWorkflowGraphModel } from "./workflow-graph";
import {
  buildWorkflowJobViews,
  formatWorkflowCost,
  WORKFLOW_DEFAULT_AGENT_LABEL,
  workflowAgentLabel,
  workflowStepSummary,
} from "./workflow-jobs";
import type { ResolvedWorkflowTranscript } from "./workflow-transcript";

export type SessionStatus = PlanGraphStatus | "planned";

export interface ChatSession {
  href: string;
  label: string;
  subtitle: string;
  status: SessionStatus;
  group?: string;
  depth?: number;
  hint?: string;
  startedAt?: string;
  durationMs?: number;
  /** Timeline entries are dated by outcome, or by start while still running. */
  at?: string;
  summary?: string;
  /** Earlier sessions linked by the plan or by an observed Blueprint transition. */
  inputs: string[];
  transcript?: ResolvedWorkflowTranscript;
}

export interface SessionMapNode {
  id: string;
  session: ChatSession;
  /** A plan node may run more than once. Its default destination is the latest visit. */
  visits?: ChatSession[];
  /** Aggregate activity across every visit, owned by the workflow graph model. */
  status?: PlanGraphStatus;
  phase?: string;
  kind?: string;
  note?: string;
}

export interface SessionMap {
  id: string;
  title: string;
  source: "plan" | "timing" | "blueprint";
  nodes: SessionMapNode[];
  edges: PlanGraphEdgeSpec[];
  phases?: PlanGraphPhaseSpec[];
}

export interface SessionNavigation {
  root: ChatSession;
  items: ChatSession[];
  maps: SessionMap[];
}

export function sessionRoute(id: string, params: Record<string, string>): string {
  return `${chatRoute(id)}&${new URLSearchParams(params)}`;
}

function runStatus(status?: RunRecord["status"]): SessionStatus {
  switch (status) {
    case "paused_on_gate":
      return "approval";
    case "cancelling":
      return "running";
    case "queued":
      return "pending";
    default:
      return status ?? "idle";
  }
}

function workflowNavigation({
  detail,
  events,
}: Extract<ChatSource, { kind: "run" }>): SessionNavigation {
  const { run } = detail;
  const root: ChatSession = {
    href: chatRoute(run.id),
    label: "Main chat",
    subtitle: WORKFLOW_DEFAULT_AGENT_LABEL,
    status: runStatus(run.status),
    at: run.startedAt,
    summary: detail.messages[0]?.content ?? run.title,
    inputs: [],
  };
  const items = [root];
  const maps: SessionMap[] = [];
  const jobs = buildWorkflowJobViews(detail.workflowJobs ?? [], events);
  for (const job of jobs) {
    const graph = buildWorkflowGraphModel(job);
    const title = `Plan revision ${job.planRevision}`;
    const phase = (id?: string) => graph.phases.find((entry) => entry.id === id)?.title ?? id;
    const group = (id?: string) =>
      [jobs.length > 1 && title, phase(id)].filter(Boolean).join(" · ") || "Steps";
    const stepNodes = new Map(
      graph.nodes.flatMap((node) => node.stepIds.map((id) => [id, node] as const)),
    );
    const byStep = new Map<string, ChatSession>();
    for (const step of job.steps) {
      const node = stepNodes.get(step.id);
      const workerLabel = workflowAgentLabel(step.workerName);
      const label = step.title ?? node?.label ?? workerLabel;
      const repeated = (node?.stepIds.length ?? 0) > 1;
      const item: ChatSession = {
        href: sessionRoute(run.id, { job: job.id, step: step.id }),
        label: repeated ? `${label} · step ${step.stepNumber}` : label,
        subtitle: workerLabel,
        status: step.status,
        group: group(node?.phase),
        hint: `${title} · step ${step.stepNumber} · ${workerLabel}`,
        startedAt: step.startedAt,
        durationMs: step.durationMs,
        at: step.finishedAt ?? step.startedAt,
        summary: workflowStepSummary(step),
        inputs: [],
        transcript: {
          kind: "step",
          jobId: job.id,
          planRevision: job.planRevision,
          stepId: step.id,
          ordinal: step.ordinal,
          label,
          workerLabel,
          childRunId: step.childRunId,
          stepStatus: step.status,
          error: step.error,
        },
      };
      items.push(item);
      byStep.set(step.id, item);
    }
    const nodes: SessionMapNode[] = graph.nodes.map((node) => {
      if (node.isRoot) return { id: node.id, session: root, kind: "root" };
      const visits = node.stepIds.map((id) => byStep.get(id)!);
      const workerLabel = workflowAgentLabel(node.workerName);
      const session = visits.at(-1) ?? {
        href: sessionRoute(run.id, { job: job.id, node: node.id }),
        label: node.label,
        subtitle: workerLabel,
        status: "planned",
        group: group(node.phase),
        summary: node.note,
        inputs: [],
        transcript: {
          kind: "planned",
          jobId: job.id,
          planRevision: job.planRevision,
          nodeId: node.id,
          label: node.label,
          workerLabel,
        },
      };
      if (!visits.length) items.push(session);
      return {
        id: node.id,
        phase: node.phase,
        kind: node.kind,
        note: node.note,
        session,
        visits,
        status: node.status,
      };
    });
    // Inferred timing waves describe order only. Never present them as handoffs.
    if (graph.hasMetadata) {
      const byId = new Map(nodes.map((node) => [node.id, node]));
      for (const edge of graph.edges) {
        const from = byId.get(edge.source);
        const to = byId.get(edge.target);
        if (!from || !to || from.session === root) continue;
        for (const target of to.visits?.length ? to.visits : [to.session]) {
          const ordinal = target.transcript?.ordinal ?? Infinity;
          const prior = from.visits
            ?.filter((item) => (item.transcript?.ordinal ?? Infinity) < ordinal)
            .at(-1);
          const input = prior ?? (target.status === "planned" ? from.session : undefined);
          if (input && input !== target && !target.inputs.includes(input.href))
            target.inputs.push(input.href);
        }
      }
    }
    maps.push({
      id: job.id,
      title,
      source: graph.hasMetadata ? "plan" : "timing",
      nodes,
      edges: graph.edges,
      phases: graph.phases,
    });
  }
  return { root, items, maps };
}

function blueprintNavigation(detail: BlueprintRunDetailResponse): SessionNavigation {
  const { task, sessions = [], runs } = detail;
  const root: ChatSession = {
    href: chatRoute(task.id),
    label: "Overview",
    subtitle: "All sessions",
    status:
      task.status === "completed"
        ? "succeeded"
        : task.status === "waiting_on_gate"
          ? "approval"
          : runStatus(task.status),
    at: task.createdAt,
    summary: task.prompt,
    inputs: [],
  };
  const items = [root];
  const nodes: SessionMapNode[] = [{ id: root.href, session: root, kind: "root" }];
  const edges: PlanGraphEdgeSpec[] = [];
  const byId = new Map<string, ChatSession>();
  const runById = new Map(runs.map((run) => [run.id, run]));
  const previews = new Map<string, string>();
  for (const { runId, event } of detail.events) {
    if (!runId) continue;
    const text =
      event.kind === "run_completed"
        ? event.summary
        : event.kind === "assistant_text"
          ? event.text
          : undefined;
    if (typeof text === "string" && text.trim()) previews.set(runId, text.trim());
  }
  const approvals = new Map(
    detail.gates.filter((gate) => gate.status === "open").map((gate) => [gate.runId, gate.prompt]),
  );
  const children = new Map<string, BlueprintRunSessionSummary[]>();
  const ids = new Set(sessions.map((s) => s.id));
  for (const s of sessions) {
    const parent = s.parentSessionId && ids.has(s.parentSessionId) ? s.parentSessionId : "";
    const siblings = children.get(parent) ?? [];
    siblings.push(s);
    children.set(parent, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort(
      (a, b) => Number(!!b.isRoot) - Number(!!a.isRoot) || a.startedAt.localeCompare(b.startedAt),
    );
  }
  const visit = (s: BlueprintRunSessionSummary, parent: ChatSession, depth: number) => {
    if (byId.has(s.id)) return;
    const run = runById.get(s.latestRunId ?? s.primaryRunId ?? "");
    const summary =
      run &&
      (approvals.get(run.id) ??
        run.errorMessage ??
        (typeof run.outputs?.summary === "string" ? run.outputs.summary : previews.get(run.id)));
    const stages = s.stageNames.map((name) => getStageLabel(detail.blueprintGraph, name)).join(" › ");
    const status =
      s.status === "waiting_on_gate"
        ? "approval"
        : s.status === "running"
          ? "running"
          : runStatus(run?.status);
    const elapsed = Date.parse(s.updatedAt) - Date.parse(s.startedAt);
    const item: ChatSession = {
      href: sessionRoute(task.id, { session: s.id }),
      label: s.isRoot ? "Factory Foreman" : s.workerName,
      subtitle: stages || s.model || (s.isRoot ? "Root session" : "Worker"),
      group: s.isRoot ? "Coordination" : s.scopePath.join(" › ") || "Workers",
      depth,
      status,
      hint: [
        s.workerName,
        stages,
        s.model,
        s.tokens && `${s.tokens.toLocaleString()} tokens`,
        s.costUsd && formatWorkflowCost(s.costUsd),
      ]
        .filter(Boolean)
        .join(" · "),
      startedAt: s.startedAt,
      durationMs: status !== "running" && elapsed > 0 ? elapsed : undefined,
      at: s.updatedAt,
      summary: summary?.slice(0, 300),
      inputs: [],
    };
    items.push(item);
    byId.set(s.id, item);
    nodes.push({ id: item.href, session: item });
    edges.push({ id: item.href, source: parent.href, target: item.href, style: "used" });
    for (const child of children.get(s.id) ?? []) visit(child, item, depth + 1);
  };
  for (const session of children.get("") ?? []) visit(session, root, 0);
  // Keep orphaned and cyclic summaries accessible.
  for (const session of sessions) visit(session, root, 0);

  // A parent session owns its children. Only recorded transitions imply a handoff.
  for (const { event, runId } of detail.events) {
    if (event.kind !== "stage_transition" || !runId || typeof event.toStage !== "string") continue;
    const sourceIndex = runs.findIndex((run) => run.id === runId);
    if (sourceIndex < 0) continue;
    const next = runs.find((run, i) => i > sourceIndex && run.stageName === event.toStage);
    const sender = byId.get(runs[sourceIndex]!.sessionId ?? "");
    const receiver = byId.get(next?.sessionId ?? "");
    if (sender && receiver && sender !== receiver && !receiver.inputs.includes(sender.href)) {
      receiver.inputs.push(sender.href);
    }
  }
  const map: SessionMap = {
    id: task.id,
    title: "Blueprint sessions",
    source: "blueprint",
    nodes,
    edges,
  };
  return { root, items, maps: [map] };
}

export function buildSessionNavigation(source: ChatSource): SessionNavigation | undefined {
  if (source.kind === "task") {
    return source.detail.sessions?.length ? blueprintNavigation(source.detail) : undefined;
  }
  return source.detail.workflowJobs?.length ? workflowNavigation(source) : undefined;
}

/** Highlight and click target: the selected visit, otherwise the latest visit (or planned node). */
export function selectedMapNodeSession(node: SessionMapNode, current: ChatSession): ChatSession {
  return node.visits?.find((item) => item.href === current.href) ?? node.session;
}

/** A planned node follows its first real step. Explicit step links always name a particular visit. */
export function selectedSession(
  navigation: SessionNavigation,
  query: Pick<URLSearchParams, "get">,
): ChatSession {
  const { root, items, maps } = navigation;
  const session = query.get("session");
  const job = query.get("job");
  const step = query.get("step");
  const node = query.get("node");
  if (maps[0]?.source === "blueprint") {
    return (
      items.find((item) => session && item.href === sessionRoute(maps[0]!.id, { session })) ?? root
    );
  }
  if (job && step) {
    return (
      items.find(({ transcript }) => transcript?.jobId === job && transcript.stepId === step) ?? root
    );
  }
  if (job && node) {
    return (
      maps.find((map) => map.id === job)?.nodes.find((entry) => entry.id === node)?.session ?? root
    );
  }
  return root;
}
