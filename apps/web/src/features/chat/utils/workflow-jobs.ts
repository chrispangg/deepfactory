import { chatRoute } from "../../../lib/control-plane-routes";
import type {
  DynamicWorkerRole,
  EventRecord,
  WorkflowJobRecord,
  WorkflowJobStatus,
  WorkflowPlanGraph,
  WorkflowStepRecord,
  WorkflowStepStatus,
  WorkflowUsage,
  WorkflowWorkerSpec,
} from "../../../types/api";

const ROLE_LABELS: Record<DynamicWorkerRole, string> = {
  implement: "Implementer",
  review: "Reviewer",
  verify: "Verifier",
  research: "Researcher",
};

const JOB_STATUS_LABELS: Record<WorkflowJobStatus, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

const STEP_STATUS_LABELS: Record<WorkflowStepStatus, string> = {
  pending: "Pending",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const WORKFLOW_PROMPT_EXCERPT_CHARS = 220;
export const WORKFLOW_RESULT_PREVIEW_CHARS = 1200;

export interface WorkflowResultView {
  kind: "text" | "json";
  /** True when the value was an object, array, or JSON-encoded object/array. */
  structured: boolean;
  text: string;
  truncated: boolean;
}

export interface WorkflowUsageView {
  tokens?: string;
  cost?: string;
}

export interface WorkflowWorkerView {
  name: string;
  description?: string;
  role: DynamicWorkerRole;
  roleLabel: string;
  modelLabel: string;
  harnessLabel: string;
  reasoningLevel?: string;
  skills: string[];
  applyChanges: boolean;
  systemPrompt: string;
}

export type WorkflowTimelineItem =
  | {
      kind: "phase";
      id: string;
      seq: number;
      ts: string;
      title: string;
      atOrdinal?: number;
    }
  | {
      kind: "log";
      id: string;
      seq: number;
      ts: string;
      message: string;
    };

export interface WorkflowStepView {
  id: string;
  ordinal: number;
  stepNumber: number;
  workerName: string;
  workerRoleLabel?: string;
  title?: string;
  nodeId?: string;
  status: WorkflowStepStatus;
  statusLabel: string;
  changes: "apply" | "none";
  changesLabel: string;
  childRunId?: string;
  childRunPath?: string;
  prompt: string;
  promptExcerpt: string;
  result?: WorkflowResultView;
  error?: string;
  schema?: Record<string, unknown>;
  usage?: WorkflowUsageView;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface WorkflowJobView {
  id: string;
  planRevision: number;
  status: WorkflowJobStatus;
  statusLabel: string;
  isActive: boolean;
  isTerminal: boolean;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  updatedAt?: string;
  durationMs?: number;
  workers: WorkflowWorkerView[];
  timeline: WorkflowTimelineItem[];
  steps: WorkflowStepView[];
  result?: WorkflowResultView;
  error?: string;
  usage?: WorkflowUsageView;
  script?: string;
  args?: unknown;
  limits?: Record<string, unknown>;
  graph?: WorkflowPlanGraph;
}

export interface WorkflowJobViewOptions {
  nowMs?: number;
  maxResultChars?: number;
}

function roleOf(spec: Pick<WorkflowWorkerSpec, "role">): DynamicWorkerRole {
  const role = spec.role;
  return role && role in ROLE_LABELS ? role : "implement";
}

export function workflowRoleLabel(role: DynamicWorkerRole | undefined): string {
  return ROLE_LABELS[role ?? "implement"] ?? ROLE_LABELS.implement;
}

export function workflowJobStatusLabel(status: WorkflowJobStatus): string {
  return JOB_STATUS_LABELS[status] ?? status;
}

/**
 * User-facing label for the standalone workflow foreman in the workflow UI. The internal worker
 * name and Open Factory Spec role stay `foreman`; never rename them in records, APIs or files.
 */
export const WORKFLOW_DEFAULT_AGENT_LABEL = "Default";

export function workflowAgentLabel(workerName: string | undefined): string {
  if (!workerName || workerName === "foreman") return WORKFLOW_DEFAULT_AGENT_LABEL;
  return workerName;
}

export function workflowStepStatusLabel(status: WorkflowStepStatus): string {
  return STEP_STATUS_LABELS[status] ?? status;
}

export function isWorkflowJobActive(status: WorkflowJobStatus): boolean {
  return status === "queued" || status === "running";
}

function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

export function formatWorkflowCost(costUsd: number): string {
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`;
}

export function buildWorkflowUsageView(usage: WorkflowUsage | undefined): WorkflowUsageView | undefined {
  if (!usage) return undefined;
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
  const cached = typeof usage.cachedInputTokens === "number" ? usage.cachedInputTokens : undefined;
  const tokens = input > 0 || output > 0 || cached ? `${formatTokens(input)} in, ${formatTokens(output)} out` : undefined;
  const cost = typeof usage.costUsd === "number" ? formatWorkflowCost(usage.costUsd) : undefined;
  if (!tokens && !cost) return undefined;
  return { ...(tokens ? { tokens } : {}), ...(cost ? { cost } : {}) };
}

function tryParseJson(text: string): { parsed: unknown } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed !== null && typeof parsed === "object") return { parsed };
  } catch {
    // Not JSON; show it as plain text.
  }
  return undefined;
}

/** Use the bounded preview for the timeline. Only verdict enums are meant to read as words. */
export function workflowStepSummary(step: WorkflowStepView): string | undefined {
  if (step.error) return step.error;
  if (!step.result?.structured) return step.result?.text;
  if (!step.result.truncated) {
    const fields = tryParseJson(step.result.text)?.parsed as Record<string, unknown> | undefined;
    for (const key of ["summary", "verdict", "message", "note"]) {
      const value = fields?.[key];
      if (typeof value !== "string" || !value.trim()) continue;
      return key === "verdict" ? value.replaceAll("_", " ") : value;
    }
  }
  return "Structured result available";
}

function clip(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  return { text: `${value.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true };
}

/** Bounded, safe preview of a step/job result: structured JSON or plain text. */
export function buildWorkflowResultView(
  value: unknown,
  maxChars = WORKFLOW_RESULT_PREVIEW_CHARS,
): WorkflowResultView | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (value.trim().length === 0) return undefined;
    const json = tryParseJson(value);
    const text = json ? JSON.stringify(json.parsed, null, 2) : value.trim();
    const clipped = clip(text, maxChars);
    return {
      kind: json ? "json" : "text",
      structured: Boolean(json),
      text: clipped.text,
      truncated: clipped.truncated,
    };
  }
  if (typeof value === "object") {
    let text: string;
    try {
      text = JSON.stringify(value, null, 2);
    } catch {
      text = String(value);
    }
    const clipped = clip(text, maxChars);
    return { kind: "json", structured: true, text: clipped.text, truncated: clipped.truncated };
  }
  const clipped = clip(String(value), maxChars);
  return { kind: "text", structured: false, text: clipped.text, truncated: clipped.truncated };
}

export function formatWorkflowPromptExcerpt(
  prompt: string,
  maxChars = WORKFLOW_PROMPT_EXCERPT_CHARS,
): string {
  return clip(prompt.trim(), maxChars).text;
}

function startOfStep(step: WorkflowStepRecord): string {
  return step.startedAt ?? step.createdAt;
}

function buildStepDuration(step: WorkflowStepRecord, nowMs?: number): number | undefined {
  const start = Date.parse(startOfStep(step));
  if (!Number.isFinite(start)) return undefined;
  const end = step.finishedAt
    ? Date.parse(step.finishedAt)
    : step.status === "running" && nowMs !== undefined
      ? nowMs
      : NaN;
  return Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

function buildJobDuration(job: WorkflowJobRecord, nowMs?: number): number | undefined {
  if (job.status === "queued" && !job.startedAt) return undefined;
  const start = Date.parse(job.startedAt ?? job.createdAt);
  if (!Number.isFinite(start)) return undefined;
  const end = job.finishedAt
    ? Date.parse(job.finishedAt)
    : isWorkflowJobActive(job.status) && nowMs !== undefined
      ? nowMs
      : NaN;
  return Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

export function buildWorkflowWorkerView(spec: WorkflowWorkerSpec): WorkflowWorkerView {
  const role = roleOf(spec);
  const modelLabel = spec.model?.trim() ? spec.model : "Inherits root model";
  const harnessLabel = spec.harness?.trim() ? spec.harness : "Inherits root harness";
  return {
    name: spec.name,
    ...(spec.description ? { description: spec.description } : {}),
    role,
    roleLabel: workflowRoleLabel(role),
    modelLabel,
    harnessLabel,
    ...(spec.reasoningLevel ? { reasoningLevel: spec.reasoningLevel } : {}),
    skills: spec.skills ?? [],
    applyChanges: spec.applyChanges === true,
    systemPrompt: spec.systemPrompt,
  };
}

export function buildWorkflowStepView(
  step: WorkflowStepRecord,
  workerRoleLabels: ReadonlyMap<string, string>,
  options: WorkflowJobViewOptions = {},
): WorkflowStepView {
  const result = buildWorkflowResultView(step.result, options.maxResultChars);
  const usage = buildWorkflowUsageView(step.usage);
  const durationMs = buildStepDuration(step, options.nowMs);
  const childRunId = step.childRunId?.trim() || undefined;
  return {
    id: step.id,
    ordinal: step.ordinal,
    stepNumber: step.ordinal + 1,
    workerName: step.workerName,
    ...(workerRoleLabels.has(step.workerName)
      ? { workerRoleLabel: workerRoleLabels.get(step.workerName) }
      : {}),
    ...(step.title ? { title: step.title } : {}),
    ...(step.nodeId ? { nodeId: step.nodeId } : {}),
    status: step.status,
    statusLabel: workflowStepStatusLabel(step.status),
    changes: step.changes,
    changesLabel:
      step.changes === "apply" ? "Applies changes to the root workspace" : "Read-only, leaves the workspace unchanged",
    ...(childRunId ? { childRunId, childRunPath: chatRoute(childRunId) } : {}),
    prompt: step.prompt,
    promptExcerpt: formatWorkflowPromptExcerpt(step.prompt),
    ...(result ? { result } : {}),
    ...(step.error ? { error: step.error } : {}),
    ...(step.schema ? { schema: step.schema } : {}),
    ...(usage ? { usage } : {}),
    ...(step.startedAt ? { startedAt: step.startedAt } : {}),
    ...(step.finishedAt ? { finishedAt: step.finishedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** Phase markers and log lines for one job, in event order. Unknown events are ignored. */
export function workflowTimelineForJob(
  events: readonly EventRecord[],
  jobId: string,
): WorkflowTimelineItem[] {
  const items: Array<{ item: WorkflowTimelineItem; index: number }> = [];
  events.forEach((record, index) => {
    const event = record.event;
    if (!event || event.jobId !== jobId) return;
    if (event.kind === "workflow_phase" && typeof event.title === "string" && event.title.trim()) {
      items.push({
        index,
        item: {
          kind: "phase",
          id: `${record.seq}:${index}:phase`,
          seq: record.seq,
          ts: record.ts,
          title: event.title.trim(),
          ...(typeof event.atOrdinal === "number" ? { atOrdinal: event.atOrdinal } : {}),
        },
      });
    } else if (event.kind === "workflow_log" && typeof event.message === "string" && event.message.trim()) {
      items.push({
        index,
        item: {
          kind: "log",
          id: `${record.seq}:${index}:log`,
          seq: record.seq,
          ts: record.ts,
          message: event.message.trim(),
        },
      });
    }
  });
  return items
    .sort((a, b) => a.item.seq - b.item.seq || a.index - b.index)
    .map(({ item }) => item);
}

export function sortWorkflowSteps(steps: readonly WorkflowStepRecord[]): WorkflowStepRecord[] {
  return [...steps].sort((a, b) => a.ordinal - b.ordinal);
}

/** Newest plan revision first, so a foreman's latest job is at the top. */
export function sortWorkflowJobs(jobs: readonly WorkflowJobRecord[]): WorkflowJobRecord[] {
  return [...jobs].sort(
    (a, b) =>
      b.planRevision - a.planRevision ||
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      a.id.localeCompare(b.id),
  );
}

export function buildWorkflowJobView(
  job: WorkflowJobRecord,
  events: readonly EventRecord[] = [],
  options: WorkflowJobViewOptions = {},
): WorkflowJobView {
  const workers = (job.workers ?? []).map(buildWorkflowWorkerView);
  const workerRoleLabels = new Map(workers.map((worker) => [worker.name, worker.roleLabel]));
  const steps = sortWorkflowSteps(job.steps ?? []).map((step) =>
    buildWorkflowStepView(step, workerRoleLabels, options),
  );
  const usage = buildWorkflowUsageView(job.usage);
  const result = buildWorkflowResultView(job.result, options.maxResultChars);
  const durationMs = buildJobDuration(job, options.nowMs);
  return {
    id: job.id,
    planRevision: job.planRevision,
    status: job.status,
    statusLabel: workflowJobStatusLabel(job.status),
    isActive: isWorkflowJobActive(job.status),
    isTerminal: !isWorkflowJobActive(job.status),
    createdAt: job.createdAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(job.updatedAt ? { updatedAt: job.updatedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    workers,
    timeline: workflowTimelineForJob(events, job.id),
    steps,
    ...(result ? { result } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(usage ? { usage } : {}),
    ...(job.script ? { script: job.script } : {}),
    ...(job.args !== undefined ? { args: job.args } : {}),
    ...(job.limits ? { limits: job.limits } : {}),
    ...(job.graph ? { graph: job.graph } : {}),
  };
}

export function buildWorkflowJobViews(
  jobs: readonly WorkflowJobRecord[],
  events: readonly EventRecord[] = [],
  options: WorkflowJobViewOptions = {},
): WorkflowJobView[] {
  return sortWorkflowJobs(jobs).map((job) => buildWorkflowJobView(job, events, options));
}
