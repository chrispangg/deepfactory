"use client";

import { CircleAlert, ExternalLink, Loader2 } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { chatRoute } from "@/lib/control-plane-routes";
import type { WorkflowTranscriptState } from "../hooks/use-workflow-transcript";
import { buildWorkflowResultView } from "../utils/workflow-jobs";
import type { ResolvedWorkflowTranscript } from "../utils/workflow-transcript";
import { TurnList } from "./turn-list";

/** The same child link and step identity appear in Details in the simplified workspace. */
export function WorkflowSessionInfo({
  resolved,
  showWorker,
}: {
  resolved: ResolvedWorkflowTranscript;
  showWorker: boolean;
}) {
  const childRunId = resolved.childRunId;
  const fullRunPath = childRunId ? chatRoute(childRunId) : undefined;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
      <span className="sr-only">Read-only transcript</span>
      {showWorker && <span className="min-w-0 truncate">{resolved.workerLabel}</span>}
      <span>
        Plan revision {resolved.planRevision}
        {resolved.ordinal !== undefined ? ` · step ${resolved.ordinal + 1}` : ""}
      </span>
      {fullRunPath && (
        <Link
          href={fullRunPath}
          className="inline-flex items-center gap-1 text-signal-text underline-offset-4 hover:underline sm:ml-auto"
        >
          Open full child run
          <ExternalLink className="size-3" aria-hidden />
          <span className="sr-only"> ({childRunId})</span>
        </Link>
      )}
    </div>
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
  simple = false,
  handoffs,
  recoveryAction,
}: {
  resolved: ResolvedWorkflowTranscript;
  state: WorkflowTranscriptState;
  onRetry: () => void;
  isTimed?: boolean;
  simple?: boolean;
  handoffs?: ReactNode;
  recoveryAction?: ReactNode;
}) {
  const childRunId = resolved.childRunId;
  const data = state.data;
  const structured = buildWorkflowResultView(data?.run?.outputs?.structuredOutput, 4000);
  const turns = data?.chat.turns ?? [];
  return (
    <section
      aria-label={`Workflow transcript: ${resolved.label}`}
      data-testid="workflow-transcript"
      className="min-w-0 space-y-4"
    >
      {!simple && <WorkflowSessionInfo resolved={resolved} showWorker={!turns.length} />}
      {simple && !turns.length && handoffs}
      {resolved.kind === "planned" ? (
        <p
          className="font-mono text-xs text-muted-foreground"
          data-testid="workflow-transcript-not-started"
        >
          This step hasn&apos;t started yet. Its child Agent Run will appear here when the workflow
          reaches it.
        </p>
      ) : !childRunId ? (
        <p
          className="font-mono text-xs text-muted-foreground"
          data-testid="workflow-transcript-not-started"
        >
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
          {data.run?.errorMessage && data.run.errorMessage !== resolved.error && (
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
              simple={simple}
              handoffs={handoffs}
              assignment={{ parentRunId: data.run?.parentRunId, worker: resolved.workerLabel }}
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
      {resolved.error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2.5 text-[13px]"
        >
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-status-fail" />
          <div className="min-w-0 space-y-1">
            {resolved.stepStatus === "failed" && (
              <p className="font-semibold text-status-fail">Workflow step failed</p>
            )}
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{resolved.error}</p>
            {recoveryAction}
          </div>
        </div>
      )}
    </section>
  );
}
