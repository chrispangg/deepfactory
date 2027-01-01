"use client";

import { CircleCheck, CircleX, ExternalLink, Loader2 } from "lucide-react";
import Link from "next/link";
import { chatRoute } from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";
import type { WorkflowTranscriptState } from "../hooks/use-workflow-transcript";
import type { WorkflowStepStatus } from "../../../types/api";
import { buildWorkflowResultView } from "../utils/workflow-jobs";
import type { ResolvedWorkflowTranscript } from "../utils/workflow-transcript";
import { TurnList } from "./turn-list";

const STEP_STATUS_LABELS: Record<WorkflowStepStatus, string> = {
  pending: "Pending",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

function StepStatus({ status }: { status: WorkflowStepStatus }) {
  const className = "size-3.5 shrink-0";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-4",
        status === "succeeded"
          ? "border-status-ok/50 bg-status-ok-surface text-status-ok"
          : status === "failed"
            ? "border-status-fail/50 bg-status-fail-surface text-status-fail"
            : status === "running" || status === "pending"
              ? "border-status-warn/50 bg-status-warn-surface text-status-warn"
              : "border-border bg-muted text-muted-foreground",
      )}
    >
      {status === "succeeded" ? (
        <CircleCheck className={className} aria-hidden />
      ) : status === "failed" || status === "cancelled" ? (
        <CircleX className={className} aria-hidden />
      ) : (
        <Loader2
          className={cn(className, status === "running" && "motion-safe:animate-spin")}
          aria-hidden
        />
      )}
      {STEP_STATUS_LABELS[status]}
    </span>
  );
}

/**
 * Read-only transcript of one workflow step's child Agent Run, using the same turn grammar as
 * Blueprint sessions. The root foreman conversation stays the default; this view never mutates
 * the child run and links to its full run page.
 */
export function WorkflowTranscriptView({
  resolved,
  state,
  onRetry,
  isTimed = true,
}: {
  resolved: ResolvedWorkflowTranscript;
  state: WorkflowTranscriptState;
  onRetry: () => void;
  isTimed?: boolean;
}) {
  const childRunId = resolved.childRunId;
  const fullRunPath = childRunId ? chatRoute(childRunId) : undefined;
  const data = state.data;
  const structured = buildWorkflowResultView(data?.run?.outputs?.structuredOutput, 4000);
  const turns = data?.chat.turns ?? [];
  return (
    <section
      aria-label={`Workflow transcript: ${resolved.label}`}
      data-testid="workflow-transcript"
      className="min-w-0 space-y-4 rounded-md border border-border bg-card px-4 py-3.5"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border pb-3">
        <h2 className="min-w-0 font-sans text-sm font-medium break-words text-foreground">
          {resolved.label}
        </h2>
        <span className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground">
          {resolved.workerLabel}
        </span>
        {resolved.stepStatus && <StepStatus status={resolved.stepStatus} />}
        {resolved.planRevision !== undefined && (
          <span className="font-mono text-[10px] text-muted-foreground">
            Plan revision {resolved.planRevision}
            {resolved.ordinal !== undefined ? ` · step ${resolved.ordinal + 1}` : ""}
          </span>
        )}
        {fullRunPath && (
          <Link
            href={fullRunPath}
            className="inline-flex items-center gap-1 font-mono text-[11px] text-signal-text underline-offset-4 hover:underline sm:ml-auto"
          >
            Open full child run
            <ExternalLink className="size-3" aria-hidden />
            <span className="sr-only"> ({childRunId})</span>
          </Link>
        )}
      </header>
      <p className="font-mono text-[11px] text-muted-foreground">
        Read-only transcript of this workflow step&apos;s child Agent Run. Follow-ups and changes stay
        with the root foreman run.
      </p>

      {resolved.kind === "planned" ? (
        <p className="font-mono text-xs text-muted-foreground" data-testid="workflow-transcript-not-started">
          This step hasn&apos;t started yet. Its child Agent Run will appear here when the workflow
          reaches it.
        </p>
      ) : !childRunId ? (
        <p className="font-mono text-xs text-muted-foreground" data-testid="workflow-transcript-not-started">
          This step hasn&apos;t started a child run yet.
        </p>
      ) : state.status === "loading" ? (
        <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
          Loading transcript
        </p>
      ) : state.status === "error" ? (
        <div className="space-y-2">
          <p role="alert" className="font-mono text-xs text-status-fail">
            Couldn&apos;t load this transcript. {state.error}
          </p>
          <button
            type="button"
            onClick={onRetry}
            className="rounded-md border border-border px-2.5 py-1 font-mono text-xs text-foreground outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-signal"
          >
            Try again
          </button>
        </div>
      ) : state.status === "ready" && data ? (
        <div className="space-y-4">
          {state.error && (
            <p role="alert" className="font-mono text-xs text-status-warn">
              Showing the last loaded transcript. {state.error}
            </p>
          )}
          {data.run?.errorMessage && (
            <p
              role="alert"
              className="rounded-md border border-status-fail/50 bg-status-fail-surface px-2.5 py-2 font-mono text-xs break-words whitespace-pre-wrap text-status-fail"
            >
              {data.run.errorMessage}
            </p>
          )}
          {turns.length > 0 ? (
            <TurnList
              turns={turns}
              isOpen={data.run?.status === "running" || data.run?.status === "queued"}
              isTimed={isTimed}
            />
          ) : (
            <p className="font-mono text-xs text-muted-foreground">No transcript recorded yet.</p>
          )}
          {structured && (
            <details className="min-w-0" data-testid="workflow-child-structured-output">
              <summary className="cursor-pointer font-mono text-[11px] text-muted-foreground hover:text-foreground">
                Structured final result (JSON)
              </summary>
              <pre
                tabIndex={0}
                className="mt-1 max-h-48 max-w-full overflow-x-hidden overflow-y-auto rounded-md border border-border bg-muted p-2 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-foreground"
              >
                {structured.text}
              </pre>
            </details>
          )}
        </div>
      ) : (
        <p className="font-mono text-xs text-muted-foreground">No transcript loaded yet.</p>
      )}
    </section>
  );
}
