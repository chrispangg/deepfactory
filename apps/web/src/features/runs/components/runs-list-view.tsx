"use client";

import {
  ArrowRight,
  Bot,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Loader2,
  Plus,
  RotateCcw,
  ShieldAlert,
  Square,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { isSafeHttpUrl } from "@/lib/utils";
import type { RunRecord } from "@/types/api";
import {
  formatCompactTokens,
  formatCostUsd,
  formatDuration,
  formatRelativeTime,
  getRepoLabel,
  getRunDurationMs,
  getRunTitle,
  getTotalTokens,
  isRunActive,
  isRunLive,
  RunSourceBadge,
  RunStatusPill,
} from "../utils/run-utils";

interface RunsListViewProps {
  runs: RunRecord[];
  selectedRunId: string | null;
  nowMs: number;
  hasActiveFilters: boolean;
  cancellingRunId: string | null;
  onSelectRun: (runId: string) => void;
  onCancelRun: (runId: string) => Promise<void>;
  onOpenLaunch: () => void;
  onClearFilters: () => void;
  onInspectTask?: (taskId: string, stageName?: string) => void;
}

export function RunsListView({
  runs,
  selectedRunId,
  nowMs,
  hasActiveFilters,
  cancellingRunId,
  onSelectRun,
  onCancelRun,
  onOpenLaunch,
  onClearFilters,
  onInspectTask,
}: RunsListViewProps) {
  if (runs.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md rounded-xl border border-dashed border-zinc-800 bg-zinc-900/25 p-8 text-center space-y-3">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-400">
            <Bot className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-zinc-100">
              {hasActiveFilters ? "No agent runs match your filters" : "No coding agent runs yet"}
            </h3>
            <p className="text-xs leading-relaxed text-zinc-400">
              {hasActiveFilters
                ? "Try clearing search terms or switching the status/source filter to view all runs."
                : "Launch a standalone Cloud Agent or run a Factory Blueprint task to monitor live coding agents here."}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            {hasActiveFilters && (
              <Button size="sm" variant="outline" className="h-8 text-xs" onClick={onClearFilters}>
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                Reset Filters
              </Button>
            )}
            <Button
              size="sm"
              className="h-8 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
              onClick={onOpenLaunch}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Launch Cloud Agent
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      {/* Desktop Table View */}
      <div className="hidden overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-950 md:block">
        <table className="w-full table-fixed border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-zinc-800/90 bg-zinc-900/60 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
              <th className="w-[128px] px-3.5 py-2.5">Status</th>
              <th className="px-3.5 py-2.5">Agent Run</th>
              <th className="w-[185px] px-3.5 py-2.5">Worker / Harness</th>
              <th className="w-[215px] px-3.5 py-2.5">Repository / Diff</th>
              <th className="w-[155px] px-3.5 py-2.5">Duration &amp; Usage</th>
              <th className="w-[130px] px-3.5 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/70">
            {runs.map((run) => {
              const title = getRunTitle(run);
              const repoLabel = getRepoLabel(run);
              const branch = run.gitOutcome?.branchName ?? run.repoSpec?.workingBranch ?? run.repoSpec?.baseBranch;
              const duration = formatDuration(getRunDurationMs(run, nowMs));
              const updatedRel = formatRelativeTime(run.updatedAt ?? run.finishedAt ?? run.startedAt, nowMs);
              const totalTokens = getTotalTokens(run);
              const cost = formatCostUsd(run.usage?.costUsd);
              const live = isRunLive(run.status);
              const active = isRunActive(run.status);
              const selected = run.id === selectedRunId;
              const cancelling = cancellingRunId === run.id;

              return (
                <tr
                  key={run.id}
                  onClick={() => onSelectRun(run.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectRun(run.id);
                    }
                  }}
                  tabIndex={0}
                  className={`group cursor-pointer transition-colors focus:outline-none focus:bg-zinc-900/90 ${
                    live
                      ? "bg-sky-500/[0.04] hover:bg-sky-500/[0.08]"
                      : selected
                        ? "bg-zinc-900/80 hover:bg-zinc-900"
                        : "hover:bg-zinc-900/50"
                  }`}
                >
                  {/* Status */}
                  <td className="px-3.5 py-3 align-top">
                    <div className="flex flex-col items-start gap-1">
                      <RunStatusPill status={run.status} compact />
                      <span className="font-mono text-[10px] text-zinc-500">{updatedRel}</span>
                    </div>
                  </td>

                  {/* Run Title & Identifiers */}
                  <td className="px-3.5 py-3 align-top">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        {live && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400 animate-pulse"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate font-medium text-zinc-100 group-hover:text-white">
                          {title}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                        <span className="text-zinc-400">{run.id}</span>
                        <RunSourceBadge run={run} />
                        {run.triggerSource &&
                          run.triggerSource !== `parent:${run.parentRunId ?? ""}` && (
                            <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-400">
                              {run.triggerSource}
                            </span>
                          )}
                        {run.parentRunId && (
                          <span className="rounded bg-violet-500/10 px-1.5 py-0.5 text-violet-300/90">
                            parent:{run.parentRunId}
                          </span>
                        )}
                      </div>
                      {run.status === "failed" && run.errorMessage && (
                        <p className="truncate font-mono text-[10px] text-rose-300/90">
                          {run.errorCode ? `${run.errorCode}: ` : ""}
                          {run.errorMessage}
                        </p>
                      )}
                    </div>
                  </td>

                  {/* Worker / Harness / Model */}
                  <td className="px-3.5 py-3 align-top">
                    <div className="space-y-1 font-mono text-[11px]">
                      <div className="flex items-center gap-1.5 text-zinc-200">
                        <Cpu className="h-3 w-3 shrink-0 text-zinc-500" />
                        <span className="truncate">{run.workerName}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1 text-[10px] text-zinc-400">
                        <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5">
                          {run.harnessType}
                        </span>
                        {run.model && (
                          <span className="truncate max-w-[115px] text-zinc-500" title={run.model}>
                            {run.model}
                          </span>
                        )}
                      </div>
                    </div>
                  </td>

                  {/* Repository / Branch / Diff / PR */}
                  <td className="px-3.5 py-3 align-top">
                    <div className="space-y-1 font-mono text-[11px]">
                      {repoLabel ? (
                        <div className="flex items-center gap-1.5 text-zinc-300">
                          <GitBranch className="h-3 w-3 shrink-0 text-zinc-500" />
                          <span className="truncate" title={repoLabel}>
                            {repoLabel}
                          </span>
                        </div>
                      ) : (
                        <span className="text-[10px] text-zinc-500">scratch sandbox</span>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        {branch && (
                          <span
                            className="truncate max-w-[115px] rounded bg-zinc-900 px-1.5 py-0.5 text-emerald-300/90"
                            title={branch}
                          >
                            {branch}
                          </span>
                        )}
                        {run.gitOutcome && run.gitOutcome.filesChanged > 0 && (
                          <span className="text-zinc-400">
                            <span className="text-emerald-400">+{run.gitOutcome.insertions}</span>/
                            <span className="text-rose-400">-{run.gitOutcome.deletions}</span>
                          </span>
                        )}
                        {isSafeHttpUrl(run.gitOutcome?.prUrl) && (
                          <a
                            href={run.gitOutcome.prUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-0.5 rounded border border-purple-500/35 bg-purple-500/15 px-1.5 py-0.5 text-purple-200 hover:bg-purple-500/25"
                          >
                            <GitPullRequest className="h-2.5 w-2.5" />
                            #{run.gitOutcome.prNumber ?? "PR"}
                            <ExternalLink className="h-2 w-2" />
                          </a>
                        )}
                      </div>
                    </div>
                  </td>

                  {/* Duration & Token Usage */}
                  <td className="px-3.5 py-3 align-top">
                    <div className="space-y-1 font-mono text-[11px]">
                      <div
                        className={`inline-flex items-center gap-1 ${
                          live ? "text-sky-300" : "text-zinc-300"
                        }`}
                      >
                        <Clock className="h-3 w-3 text-zinc-500" />
                        <span>{duration}</span>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px] text-zinc-500">
                        {totalTokens > 0 ? (
                          <span className="inline-flex items-center gap-0.5 text-zinc-400">
                            <Zap className="h-2.5 w-2.5 text-amber-400/80" />
                            {formatCompactTokens(totalTokens)} tok
                          </span>
                        ) : (
                          <span>—</span>
                        )}
                        {cost && <span className="text-emerald-400/90">{cost}</span>}
                      </div>
                    </div>
                  </td>

                  {/* Actions */}
                  <td className="px-3.5 py-3 align-top text-right">
                    <div
                      className="flex items-center justify-end gap-1.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {run.status === "paused_on_gate" && run.taskId && onInspectTask && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 border-amber-500/40 bg-amber-500/10 px-2 text-[11px] text-amber-200 hover:bg-amber-500/20"
                          onClick={() => onInspectTask(run.taskId!, run.stageName)}
                        >
                          <ShieldAlert className="mr-1 h-3 w-3" />
                          Gate
                        </Button>
                      )}
                      {active && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={cancelling}
                          aria-label={`Cancel run ${run.id}`}
                          className="h-7 px-2 text-[11px] text-rose-300 hover:bg-rose-950/60 hover:text-rose-200"
                          onClick={() => void onCancelRun(run.id)}
                        >
                          {cancelling ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Square className="h-3 w-3" />
                          )}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-7 px-2.5 text-[11px]"
                        onClick={() => onSelectRun(run.id)}
                      >
                        Inspect
                        <ArrowRight className="ml-1 h-3 w-3" />
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile / Narrow Card List */}
      <div className="space-y-2 md:hidden">
        {runs.map((run) => {
          const title = getRunTitle(run);
          const repoLabel = getRepoLabel(run);
          const duration = formatDuration(getRunDurationMs(run, nowMs));
          const updatedRel = formatRelativeTime(run.updatedAt ?? run.finishedAt ?? run.startedAt, nowMs);
          const totalTokens = getTotalTokens(run);
          const live = isRunLive(run.status);

          return (
            <button
              key={run.id}
              type="button"
              onClick={() => onSelectRun(run.id)}
              className={`w-full rounded-xl border p-3 text-left transition-colors ${
                live
                  ? "border-sky-500/35 bg-sky-500/[0.04]"
                  : "border-zinc-800/90 bg-zinc-950 hover:border-zinc-700"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-zinc-400">{run.id}</span>
                <RunStatusPill status={run.status} compact />
              </div>
              <p className="mt-1.5 line-clamp-2 text-xs font-medium text-zinc-100">{title}</p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-400">
                <RunSourceBadge run={run} />
                <span className="rounded bg-zinc-900 px-1.5 py-0.5">{run.harnessType}</span>
                {repoLabel && (
                  <span className="inline-flex items-center gap-1 truncate max-w-[140px]">
                    <GitBranch className="h-2.5 w-2.5" />
                    {repoLabel}
                  </span>
                )}
                <span className="ml-auto text-zinc-500">
                  {duration} · {updatedRel}
                  {totalTokens > 0 ? ` · ${formatCompactTokens(totalTokens)} tok` : ""}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
