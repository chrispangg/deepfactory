import { CircleAlert, CircleCheck, CircleX, Layers, Loader2, Workflow } from "lucide-react";
import Link from "next/link";
import { useMemo } from "react";
import { formatDuration } from "@/lib/format-duration";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type { EventRecord, WorkflowJobRecord, WorkflowJobStatus, WorkflowStepStatus } from "@/types/api";
import type { WorkflowSessionTab, WorkflowTranscriptSelection } from "../utils/workflow-transcript";
import { WorkflowDag } from "./workflow-graph";
import {
  buildWorkflowJobViews,
  isWorkflowJobActive,
  type WorkflowJobView,
  type WorkflowResultView,
  type WorkflowStepView,
  type WorkflowTimelineItem,
  type WorkflowWorkerView,
} from "../utils/workflow-jobs";

interface WorkflowJobsPanelProps {
  jobs: WorkflowJobRecord[];
  /** Root run events that carry the job's `workflow_phase` and `workflow_log` lines. */
  events: EventRecord[];
  isSampleMode?: boolean;
  selection?: WorkflowTranscriptSelection;
  onSelect?: (selection: WorkflowTranscriptSelection) => void;
}

function formatTime(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusBadgeClass(status: WorkflowJobStatus | WorkflowStepStatus): string {
  switch (status) {
    case "completed":
    case "succeeded":
      return "border-status-ok/50 bg-status-ok-surface text-status-ok";
    case "failed":
      return "border-status-fail/50 bg-status-fail-surface text-status-fail";
    case "running":
    case "queued":
    case "pending":
      return "border-status-warn/50 bg-status-warn-surface text-status-warn";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

function StatusIcon({ status }: { status: WorkflowJobStatus | WorkflowStepStatus }) {
  const className = "size-3 shrink-0";
  switch (status) {
    case "completed":
    case "succeeded":
      return <CircleCheck className={className} aria-hidden />;
    case "failed":
      return <CircleX className={className} aria-hidden />;
    case "running":
    case "queued":
    case "pending":
      return <Loader2 className={cn(className, status === "running" && "animate-spin")} aria-hidden />;
    default:
      return <CircleAlert className={className} aria-hidden />;
  }
}

function StatusBadge({
  status,
  label,
}: {
  status: WorkflowJobStatus | WorkflowStepStatus;
  label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-4",
        statusBadgeClass(status),
      )}
    >
      <StatusIcon status={status} />
      {label}
    </span>
  );
}

function ResultBlock({
  label,
  result,
  structuredLabel,
}: {
  label: string;
  result: WorkflowResultView;
  structuredLabel?: string;
}) {
  const title = result.structured ? (structuredLabel ?? `${label} (JSON)`) : label;
  if (result.structured || result.truncated || result.text.length > 500) {
    return (
      <details open={result.structured} className="min-w-0" data-testid="workflow-result">
        <summary className="cursor-pointer font-mono text-[11px] text-muted-foreground hover:text-foreground">
          {title}
          {result.truncated ? " (truncated)" : ""}
        </summary>
        <pre
          tabIndex={0}
          className="mt-1 max-h-48 max-w-full overflow-x-hidden overflow-y-auto rounded-md border border-border bg-muted p-2 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-foreground"
        >
          {result.text}
        </pre>
      </details>
    );
  }
  return (
    <div className="min-w-0" data-testid="workflow-result">
      <p className="font-mono text-[11px] text-muted-foreground">{title}</p>
      <p className="max-h-40 overflow-y-auto text-xs break-words whitespace-pre-wrap text-foreground">
        {result.text}
      </p>
    </div>
  );
}

function WorkerList({ workers }: { workers: WorkflowWorkerView[] }) {
  if (workers.length === 0) return null;
  return (
    <section aria-label="Workers" className="space-y-1.5">
      <h4 className="font-mono text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        Workers ({workers.length})
      </h4>
      <ul className="space-y-2">
        {workers.map((worker) => (
          <li
            key={worker.name}
            data-testid="workflow-worker"
            className="min-w-0 space-y-1 rounded-md border border-border bg-card px-2.5 py-2"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono text-xs font-medium text-foreground">{worker.name}</span>
              <span className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground">
                {worker.roleLabel}
              </span>
              <span
                className={cn(
                  "font-mono text-[10px] leading-4",
                  worker.applyChanges ? "text-status-warn" : "text-muted-foreground",
                )}
              >
                {worker.applyChanges ? "Applies changes to root PR" : "Read-only"}
              </span>
            </div>
            <p className="font-mono text-[11px] break-words text-muted-foreground">
              {[
                worker.modelLabel,
                worker.harnessLabel,
                worker.reasoningLevel ? `${worker.reasoningLevel} reasoning` : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {worker.skills.length > 0 && (
              <p className="font-mono text-[11px] break-words text-muted-foreground">
                Skills: {worker.skills.join(", ")}
              </p>
            )}
            {worker.description && (
              <p className="text-xs break-words text-muted-foreground">{worker.description}</p>
            )}
            <details className="min-w-0">
              <summary className="cursor-pointer font-mono text-[11px] text-muted-foreground hover:text-foreground">
                System prompt
              </summary>
              <pre
                tabIndex={0}
                className="mt-1 max-h-48 max-w-full overflow-x-hidden overflow-y-auto rounded-md border border-border bg-muted p-2 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-foreground"
              >
                {worker.systemPrompt}
              </pre>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Timeline({ items }: { items: WorkflowTimelineItem[] }) {
  if (items.length === 0) return null;
  return (
    <section aria-label="Phases and logs" className="space-y-1">
      <h4 className="font-mono text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        Phases &amp; logs
      </h4>
      <ol className="space-y-1">
        {items.map((item) =>
          item.kind === "phase" ? (
            <li key={item.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="rounded-md border border-signal/40 bg-signal-surface px-1.5 py-0.5 font-mono text-[10px] leading-4 text-signal-text uppercase">
                Phase
              </span>
              <span className="font-mono text-xs text-foreground">{item.title}</span>
              {item.atOrdinal !== undefined && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  at step {item.atOrdinal + 1}
                </span>
              )}
            </li>
          ) : (
            <li key={item.id} className="font-mono text-[11px] break-words text-muted-foreground">
              <span aria-hidden>›</span> {item.message}
            </li>
          ),
        )}
      </ol>
    </section>
  );
}

function StepCard({
  step,
  isSelected = false,
  onSelectStep,
}: {
  step: WorkflowStepView;
  isSelected?: boolean;
  onSelectStep?: () => void;
}) {
  const started = formatTime(step.startedAt);
  const finished = formatTime(step.finishedAt);
  return (
    <li
      data-testid="workflow-step"
      data-ordinal={step.ordinal}
      data-status={step.status}
      data-selected={isSelected || undefined}
      aria-label={`Step ${step.stepNumber}: ${step.title ?? step.workerName}`}
      onClick={
        onSelectStep
          ? (event) => {
              const target = event.target as HTMLElement;
              if (target.closest("a, button, summary, input, select, textarea")) return;
              onSelectStep();
            }
          : undefined
      }
      className={cn(
        "min-w-0 space-y-1.5 rounded-md border border-border bg-card px-2.5 py-2",
        onSelectStep && "cursor-pointer",
        isSelected && "border-signal/60 ring-1 ring-signal",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-[10px] text-muted-foreground">#{step.stepNumber}</span>
        <button
          type="button"
          aria-pressed={isSelected}
          aria-label={`${isSelected ? "Showing" : "Show"} transcript for step ${step.stepNumber}: ${step.title ?? step.workerName}`}
          onClick={onSelectStep}
          disabled={!onSelectStep}
          className="min-w-0 rounded-md font-mono text-xs font-medium break-words text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-default disabled:no-underline"
        >
          {step.title ?? step.workerName}
        </button>
        <StatusBadge status={step.status} label={step.statusLabel} />
        <span className="font-mono text-[11px] text-muted-foreground">{step.workerName}</span>
        {step.workerRoleLabel && (
          <span className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground">
            {step.workerRoleLabel}
          </span>
        )}
      </div>
      <p className="font-mono text-[11px] break-words text-muted-foreground">
        {[
          step.changesLabel,
          step.durationMs !== undefined ? formatDuration(step.durationMs) : undefined,
          started ? `Started ${started}` : undefined,
          finished ? `Finished ${finished}` : undefined,
          step.usage?.tokens,
          step.usage?.cost,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <p className="line-clamp-3 text-xs break-words whitespace-pre-wrap text-foreground" title={step.prompt}>
        {step.promptExcerpt}
      </p>
      {step.childRunId && step.childRunPath && (
        <p className="font-mono text-[11px] text-muted-foreground">
          Child run:{" "}
          <Link
            href={step.childRunPath}
            className="text-signal-text underline-offset-4 break-all hover:underline"
          >
            {step.childRunId}
          </Link>
        </p>
      )}
      {step.result && <ResultBlock label="Result" result={step.result} structuredLabel="Structured result (JSON)" />}
      {step.error && (
        <p
          role="alert"
          className="max-h-40 max-w-full overflow-x-hidden overflow-y-auto rounded-md border border-status-fail/50 bg-status-fail-surface px-2 py-1.5 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-status-fail"
        >
          {step.error}
        </p>
      )}
    </li>
  );
}

function Steps({
  steps,
  selectedStepId,
  onSelectStep,
}: {
  steps: WorkflowStepView[];
  selectedStepId?: string;
  onSelectStep?: (stepId: string) => void;
}) {
  return (
    <section aria-label="Steps" className="space-y-1.5">
      <h4 className="font-mono text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        Steps ({steps.length})
      </h4>
      {steps.length === 0 ? (
        <p className="font-mono text-[11px] text-muted-foreground">No steps yet.</p>
      ) : (
        <ol aria-label="Workflow steps" className="space-y-2">
          {steps.map((step) => (
            <StepCard
              key={step.id}
              step={step}
              isSelected={selectedStepId === step.id}
              {...(onSelectStep ? { onSelectStep: () => onSelectStep(step.id) } : {})}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

function JobCard({
  job,
  selection,
  onSelect,
}: {
  job: WorkflowJobView;
  selection?: WorkflowTranscriptSelection;
  onSelect?: (selection: WorkflowTranscriptSelection) => void;
}) {
  const started = formatTime(job.startedAt ?? job.createdAt);
  const finished = formatTime(job.finishedAt);
  const selectedThisJob = selection && selection.kind !== "root" && selection.jobId === job.id;
  const selectedStepId =
    selectedThisJob && selection.kind === "step" ? selection.stepId : undefined;
  const selectedNodeId =
    selectedThisJob && selection.kind === "node" ? selection.nodeId : undefined;
  return (
    <article
      aria-label={`Workflow job, plan revision ${job.planRevision}`}
      data-testid="workflow-job"
      data-status={job.status}
      className="min-w-0 space-y-3 rounded-md border border-border bg-background p-3"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="font-mono text-xs font-semibold text-foreground">
          Plan revision {job.planRevision}
        </h3>
        <StatusBadge status={job.status} label={job.statusLabel} />
        <span className="ml-auto font-mono text-[10px] break-all text-muted-foreground">{job.id}</span>
      </header>
      <p className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
        {started && <span>Started {started}</span>}
        {finished && <span>Finished {finished}</span>}
        {job.durationMs !== undefined && <span>{formatDuration(job.durationMs)}</span>}
        {job.usage?.tokens && <span>{job.usage.tokens}</span>}
        {job.usage?.cost && <span>{job.usage.cost}</span>}
      </p>
      <WorkflowDag job={job} selection={selection} onSelect={onSelect} />
      {job.error && (
        <p
          role="alert"
          className="max-h-40 max-w-full overflow-x-hidden overflow-y-auto rounded-md border border-status-fail/50 bg-status-fail-surface px-2.5 py-2 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-status-fail"
        >
          {job.error}
        </p>
      )}
      {job.result && <ResultBlock label="Job result" result={job.result} />}
      <WorkerList workers={job.workers} />
      <Timeline items={job.timeline} />
      <Steps
        steps={job.steps}
        selectedStepId={selectedStepId}
        {...(onSelect ? { onSelectStep: (stepId: string) => onSelect({ kind: "step", jobId: job.id, stepId }) } : {})}
      />
      {onSelect && selectedNodeId && (
        <p className="sr-only">
          Selected plan node {selectedNodeId}
        </p>
      )}
    </article>
  );
}

/**
 * Dynamic workflow jobs planned by a root foreman run. Renders nothing for ordinary runs;
 * live job records come from run detail (`workflowJobs`) and phases/logs from root run events.
 */
export function WorkflowJobsPanel({
  jobs,
  events,
  isSampleMode = false,
  selection,
  onSelect,
}: WorkflowJobsPanelProps) {
  const hasActive = useMemo(
    () =>
      jobs.some(
        (job) =>
          isWorkflowJobActive(job.status) ||
          (job.steps ?? []).some((step) => step.status === "running" || step.status === "pending"),
      ),
    [jobs],
  );
  const nowMs = useLiveClock(hasActive && !isSampleMode, 1000);
  const views = useMemo(
    () =>
      buildWorkflowJobViews(jobs, events, {
        nowMs: hasActive && !isSampleMode ? nowMs : undefined,
      }),
    [jobs, events, hasActive, isSampleMode, nowMs],
  );
  if (views.length === 0) return null;
  return (
    <section
      aria-label="Dynamic workflow"
      className="min-w-0 space-y-3 rounded-md border border-border bg-card px-4 py-3.5"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-foreground uppercase">
          <Workflow className="size-3.5 shrink-0 text-signal-text" aria-hidden />
          Workflow
        </h2>
        <span className="font-mono text-[11px] text-muted-foreground">
          {views.length} {views.length === 1 ? "job" : "jobs"}
        </span>
      </header>
      <div className="min-w-0 space-y-3">
        {views.map((job) => (
          <JobCard key={job.id} job={job} selection={selection} onSelect={onSelect} />
        ))}
      </div>
    </section>
  );
}


/** Blueprint-style agent selector: the standalone foreman conversation ("Default") first, then each step's child run. */
export function WorkflowSessionStrip({
  tabs,
  selection,
  onSelect,
}: {
  tabs: WorkflowSessionTab[];
  selection: WorkflowTranscriptSelection;
  onSelect: (selection: WorkflowTranscriptSelection) => void;
}) {
  if (tabs.length === 0) return null;
  return (
    <nav
      aria-label="Workflow sessions"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-card/40 px-4 py-1.5 font-mono text-xs"
    >
      {tabs.map((tab) => {
        const active =
          tab.kind === "root"
            ? selection.kind === "root"
            : selection.kind === "step" &&
              selection.jobId === tab.jobId &&
              selection.stepId === tab.stepId;
        const statusLabel =
          tab.status === "running"
            ? "Running"
            : tab.status === "succeeded"
              ? "Succeeded"
              : tab.status === "failed"
                ? "Failed"
                : tab.status === "cancelled"
                  ? "Cancelled"
                  : tab.status === "pending"
                    ? "Pending"
                    : undefined;
        return (
          <button
            key={tab.key}
            type="button"
            data-testid={`workflow-session-${tab.kind === "root" ? "root" : tab.stepId}`}
            aria-current={active ? "page" : undefined}
            aria-pressed={active}
            title={[
              tab.kind === "root" ? "Default (standalone foreman)" : tab.workerLabel,
              tab.planRevision !== undefined ? `Plan revision ${tab.planRevision}` : undefined,
              statusLabel,
            ]
              .filter(Boolean)
              .join(" · ")}
            onClick={() =>
              onSelect(
                tab.kind === "root"
                  ? { kind: "root" }
                  : { kind: "step", jobId: tab.jobId!, stepId: tab.stepId! },
              )
            }
            className={cn(
              "flex max-w-full min-w-0 items-center gap-1.5 rounded-md border px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-signal",
              active
                ? "border-signal/60 bg-secondary text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {tab.kind === "root" && <Layers className="size-3 shrink-0" aria-hidden />}
            <span className="truncate">{tab.label}</span>
            {tab.kind === "step" && tab.workerLabel !== tab.label && (
              <span className="hidden truncate opacity-70 sm:inline">{tab.workerLabel}</span>
            )}
            {tab.status === "running" && (
              <span className="text-signal-text" aria-label="working">
                ●
              </span>
            )}
            {tab.status === "failed" && (
              <span className="text-status-fail" aria-label="failed">
                ●
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
