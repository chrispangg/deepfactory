"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  ExternalLink,
  FileDiff,
  GitPullRequest,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  countScenarioChanges,
  diffLineClass,
  diffLineSign,
  type GateAction,
  type PullRequestInfo,
  type RunError,
  type RunScenario,
  type WorkbenchFile,
} from "../utils/workbench-model";

type GateDecision = { kind: "approved" } | { kind: "revise"; note: string };

function GateCard({
  gate,
  totals,
}: {
  gate: GateAction;
  totals: { files: number; additions: number; deletions: number };
}) {
  const [decision, setDecision] = useState<GateDecision | null>(null);
  const [isRevising, setIsRevising] = useState(false);
  const [note, setNote] = useState("");

  if (decision?.kind === "approved") {
    return (
      <section
        aria-label="Approval"
        className="rounded-md border border-status-ok/40 bg-status-ok-surface p-4"
      >
        <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-status-ok">
          <CircleCheck className="size-4 shrink-0" aria-hidden />
          Approved — continuing to Deliver
        </h2>
        <p className="mt-1.5 text-xs leading-relaxed text-foreground">
          In the live app, the task now commits the changes and opens the draft pull request.
          Switch the prototype state to <span className="font-mono">Done</span> to preview that
          result.
        </p>
        <Button
          size="xs"
          variant="ghost"
          className="mt-3"
          onClick={() => setDecision(null)}
        >
          <RotateCcw />
          Undo decision
        </Button>
      </section>
    );
  }

  if (decision?.kind === "revise") {
    return (
      <section
        aria-label="Changes requested"
        className="rounded-md border border-signal bg-signal-surface p-4"
      >
        <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-signal-text">
          <CircleCheck className="size-4 shrink-0" aria-hidden />
          Sent back to Build
        </h2>
        <p className="mt-2 rounded-md border border-border bg-background px-3 py-2 text-xs leading-relaxed text-foreground">
          {decision.note}
        </p>
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          Only the Review step waits for you; the note is routed to Build and that step re-runs.
          Switch the prototype state to <span className="font-mono">Running</span> to preview it.
        </p>
        <Button
          size="xs"
          variant="ghost"
          className="mt-3"
          onClick={() => {
            setDecision(null);
            setIsRevising(true);
            setNote(decision.note);
          }}
        >
          <RotateCcw />
          Edit note
        </Button>
      </section>
    );
  }

  return (
    <section aria-label="Approval" className="rounded-md border border-signal bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="signal">Needs your approval</Badge>
        <span className="font-mono text-[11px] text-muted-foreground">
          Step: {gate.stage}
        </span>
      </div>
      <h2 className="mt-3 text-base leading-snug font-semibold text-foreground">
        {gate.question}
      </h2>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{gate.detail}</p>
      <p className="mt-2 font-mono text-[11px] text-muted-foreground">
        {totals.files} {totals.files === 1 ? "file" : "files"} changed{" "}
        <span className="text-status-ok">+{totals.additions}</span>{" "}
        <span className="text-status-fail">−{totals.deletions}</span>
      </p>

      {isRevising ? (
        <div className="mt-4 space-y-2 border-t border-border pt-3">
          <label
            htmlFor="workbench-revise-note"
            className="block font-mono text-xs font-medium text-foreground"
          >
            What should change?
          </label>
          <textarea
            id="workbench-revise-note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={3}
            autoFocus
            placeholder="e.g. Return 401 for stale signatures and add a test for a missing nonce."
            className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 font-sans text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:ring-2 focus-visible:ring-signal/40 focus-visible:outline-none"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="signal"
              className="font-semibold"
              disabled={note.trim().length === 0}
              onClick={() => setDecision({ kind: "revise", note: note.trim() })}
            >
              Send back to Build
            </Button>
            <Button size="sm" variant="outline" onClick={() => setIsRevising(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
          <Button
            size="sm"
            variant="signal"
            className="font-semibold"
            onClick={() => setDecision({ kind: "approved" })}
          >
            <Check />
            {gate.approveLabel}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setIsRevising(true)}>
            {gate.reviseLabel}
          </Button>
        </div>
      )}
      {!isRevising && (
        <p className="mt-2.5 font-mono text-[10px] leading-4 text-muted-foreground">{gate.hint}</p>
      )}
    </section>
  );
}

function ErrorCard({
  error,
  onAskAgent,
}: {
  error: RunError;
  onAskAgent: () => void;
}) {
  const [requested, setRequested] = useState(false);
  return (
    <section
      aria-label="Failure"
      className="rounded-md border border-status-fail/50 bg-status-fail-surface p-4"
    >
      <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-status-fail">
        <CircleX className="size-4 shrink-0" aria-hidden />
        {error.title}
      </h2>
      <p className="mt-2 text-xs leading-relaxed text-foreground">{error.message}</p>
      <p className="mt-1.5 font-mono text-[10px] leading-4 text-muted-foreground">{error.hint}</p>
      {requested ? (
        <p role="status" className="mt-3 font-mono text-xs text-status-ok">
          Retry requested — the failed step starts again from the saved changes.
        </p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="signal" className="font-semibold" onClick={() => setRequested(true)}>
            <RotateCcw />
            Try again
          </Button>
          <Button size="sm" variant="outline" onClick={onAskAgent}>
            Ask agent to fix
          </Button>
        </div>
      )}
    </section>
  );
}

function PullRequestCard({ pullRequest }: { pullRequest: PullRequestInfo }) {
  return (
    <section aria-label="Pull request" className="rounded-md border border-status-ok/40 bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <GitPullRequest className="size-4 shrink-0 text-status-ok" aria-hidden />
        <h2 className="font-mono text-xs font-semibold text-foreground">
          PR #{pullRequest.number}
        </h2>
        <Badge variant="outline" className="border-status-ok/40 text-status-ok">
          {pullRequest.state === "draft" ? "Draft" : "Ready for review"}
        </Badge>
      </div>
      <p className="mt-2 text-sm font-medium text-foreground">{pullRequest.title}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{pullRequest.summary}</p>
      <p className="mt-2 font-mono text-[10px] text-muted-foreground">
        {pullRequest.branch} · {pullRequest.checks}
      </p>
      <Button asChild size="sm" variant="outline" className="mt-3">
        <a href={pullRequest.url} target="_blank" rel="noreferrer">
          Open on GitHub
          <ExternalLink />
        </a>
      </Button>
    </section>
  );
}

function fileCounts(file: WorkbenchFile) {
  let additions = 0;
  let deletions = 0;
  for (const line of file.lines) {
    if (line.kind === "add") additions += 1;
    else if (line.kind === "del") deletions += 1;
  }
  return { additions, deletions };
}

function FileStatusLabel({ status }: { status: WorkbenchFile["status"] }) {
  if (status === "added") return <span className="text-status-ok">New</span>;
  if (status === "deleted") return <span className="text-status-fail">Deleted</span>;
  return <span className="text-muted-foreground">Modified</span>;
}

function FileDiffPreview({ file }: { file: WorkbenchFile }) {
  return (
    <div
      tabIndex={0}
      role="group"
      aria-label={`Diff for ${file.path}`}
      className="overflow-x-auto border-t border-border bg-background/60"
    >
      <div className="w-max min-w-full py-1 font-mono text-[11px] leading-5">
        {file.lines.map((line, index) => (
          <div
            key={index}
            className={cn(
              "grid grid-cols-[2.5rem_1rem_minmax(0,1fr)] pr-4 whitespace-pre",
              diffLineClass(line.kind),
            )}
          >
            <span className="pr-2 text-right text-muted-foreground/70 tabular-nums select-none">
              {line.no ?? ""}
            </span>
            <span className="select-none">{diffLineSign(line.kind)}</span>
            <span>{line.text || " "}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ChangesCard({ scenario }: { scenario: RunScenario }) {
  const [openFiles, setOpenFiles] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        scenario.changes.filter((file) => file.preview === true).map((file) => file.path),
      ),
  );
  const totals = countScenarioChanges(scenario.changes);
  if (scenario.changes.length === 0) return null;

  const toggleFile = (path: string) => {
    setOpenFiles((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <section aria-label="Changes" className="overflow-hidden rounded-md border border-border bg-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <FileDiff className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <h2 className="font-mono text-xs font-semibold text-foreground">Changes</h2>
        <span className="font-mono text-[10px] text-muted-foreground">
          {totals.files} {totals.files === 1 ? "file" : "files"}
        </span>
        <span className="ml-auto flex items-center gap-2 font-mono text-xs tabular-nums">
          <span className="text-status-ok">+{totals.additions}</span>
          <span className="text-status-fail">−{totals.deletions}</span>
        </span>
      </div>
      {scenario.key === "failed" && (
        <p className="border-b border-border bg-status-fail-surface px-3 py-1.5 font-mono text-[10px] text-status-fail">
          Changes from the failed attempt are kept.
        </p>
      )}
      <ul>
        {scenario.changes.map((file) => {
          const isOpen = openFiles.has(file.path);
          const counts = fileCounts(file);
          return (
            <li key={file.path} className="border-b border-border last:border-b-0">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => toggleFile(file.path)}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-signal focus-visible:outline-none focus-visible:ring-inset"
              >
                {isOpen ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={file.path}>
                  {file.path}
                </span>
                <span className="shrink-0 font-mono text-[10px]">
                  <FileStatusLabel status={file.status} />
                </span>
                <span className="flex shrink-0 gap-1.5 font-mono text-[11px] tabular-nums">
                  {counts.additions > 0 && (
                    <span className="text-status-ok">+{counts.additions}</span>
                  )}
                  {counts.deletions > 0 && (
                    <span className="text-status-fail">−{counts.deletions}</span>
                  )}
                </span>
              </button>
              {isOpen && <FileDiffPreview file={file} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function NextStepCard() {
  return (
    <section aria-label="What happens next" className="rounded-md border border-border bg-card p-4">
      <h2 className="font-mono text-xs font-semibold text-foreground">What happens next</h2>
      <ol className="mt-2 space-y-1.5 text-xs text-muted-foreground">
        <li>
          <span className="font-mono text-[11px] text-foreground">1 · Review</span> — a human
          approval gate opens when the agent finishes.
        </li>
        <li>
          <span className="font-mono text-[11px] text-foreground">2 · Deliver</span> — after you
          approve, a draft pull request opens automatically.
        </li>
      </ol>
      <p className="mt-2 font-mono text-[10px] text-muted-foreground">
        No action needed while the agent works. Follow-ups queue until this step finishes.
      </p>
    </section>
  );
}

export function ReviewPane({
  scenario,
  onAskAgent,
}: {
  scenario: RunScenario;
  onAskAgent: () => void;
}) {
  const totals = countScenarioChanges(scenario.changes);
  return (
    <div className="space-y-4">
      {scenario.gate && <GateCard gate={scenario.gate} totals={totals} />}
      {scenario.error && <ErrorCard error={scenario.error} onAskAgent={onAskAgent} />}
      {scenario.pullRequest && <PullRequestCard pullRequest={scenario.pullRequest} />}
      {scenario.key === "running" && <NextStepCard />}
      <ChangesCard scenario={scenario} />
    </div>
  );
}
