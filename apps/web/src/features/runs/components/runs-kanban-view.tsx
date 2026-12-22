"use client";

import {
  AlertCircle,
  ArrowUpRight,
  Clock,
  Cpu,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  GitPullRequest,
  Loader2,
  MessageSquare,
  Plus,
  RotateCcw,
  ShieldAlert,
  Square,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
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
  KANBAN_COLUMNS,
  RunSourceBadge,
} from "../utils/run-utils";

interface RunsKanbanViewProps {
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

export function RunsKanbanView({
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
}: RunsKanbanViewProps) {
  const [hideEmptyColumns, setHideEmptyColumns] = useState(false);

  const grouped = useMemo(() => {
    const map = new Map<string, RunRecord[]>();
    for (const col of KANBAN_COLUMNS) {
      map.set(col.id, []);
    }
    for (const run of runs) {
      const col = KANBAN_COLUMNS.find((c) => c.statuses.includes(run.status));
      if (col) {
        map.get(col.id)!.push(run);
      } else {
        map.get("attention")!.push(run);
      }
    }
    return map;
  }, [runs]);

  const visibleColumns = useMemo(() => {
    if (!hideEmptyColumns) return KANBAN_COLUMNS;
    const nonEmpty = KANBAN_COLUMNS.filter((c) => (grouped.get(c.id)?.length ?? 0) > 0);
    return nonEmpty.length > 0 ? nonEmpty : KANBAN_COLUMNS;
  }, [grouped, hideEmptyColumns]);

  const emptyCount = useMemo(
    () => KANBAN_COLUMNS.filter((c) => (grouped.get(c.id)?.length ?? 0) === 0).length,
    [grouped],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact Board Controls */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/60 bg-zinc-950/80 px-4 py-1.5 text-[11px] text-zinc-400">
        <div className="flex items-center gap-2">
          <span>
            Showing <span className="font-mono text-zinc-200">{runs.length}</span> run
            {runs.length === 1 ? "" : "s"} across{" "}
            <span className="font-mono text-zinc-200">{visibleColumns.length}</span> workflow lanes
          </span>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={onClearFilters}
              className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-700 hover:text-white"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              Reset filters
            </button>
          )}
        </div>
        {emptyCount > 0 && runs.length > 0 && (
          <button
            type="button"
            onClick={() => setHideEmptyColumns((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
          >
            {hideEmptyColumns ? (
              <>
                <Eye className="h-3 w-3" />
                Show all columns ({KANBAN_COLUMNS.length})
              </>
            ) : (
              <>
                <EyeOff className="h-3 w-3" />
                Hide empty ({emptyCount})
              </>
            )}
          </button>
        )}
      </div>

      {/* Horizontal Kanban Board */}
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden p-3 sm:p-4">
        <div
          className="flex h-full min-w-max gap-3 lg:min-w-full"
          role="region"
          aria-label="Agent runs kanban board"
        >
          {visibleColumns.map((col) => {
            const colRuns = grouped.get(col.id) ?? [];
            return (
              <section
                key={col.id}
                aria-label={`${col.title} column`}
                className={`flex h-full w-[280px] shrink-0 flex-col rounded-xl border border-zinc-800/90 border-t-2 lg:w-auto lg:min-w-[248px] lg:max-w-[380px] lg:flex-1 ${col.headerAccentClass} bg-zinc-900/35`}
              >
                {/* Column Header */}
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${col.dotClass}`} />
                      <h3 className="truncate text-xs font-semibold text-zinc-100">{col.title}</h3>
                      <span
                        className={`inline-flex h-4.5 min-w-5 items-center justify-center rounded-full px-1.5 font-mono text-[10px] font-semibold ${col.countBadgeClass}`}
                      >
                        {colRuns.length}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[10px] text-zinc-500">{col.subtitle}</p>
                  </div>

                  {col.id === "queued" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 shrink-0 px-1.5 text-[11px] text-emerald-400 hover:bg-emerald-500/10 hover:text-emerald-300"
                      onClick={onOpenLaunch}
                    >
                      <Plus className="mr-0.5 h-3 w-3" />
                      Launch
                    </Button>
                  )}
                </div>

                {/* Column Cards */}
                <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-2.5">
                  {colRuns.length === 0 ? (
                    <div className="flex h-28 flex-col items-center justify-center rounded-lg border border-dashed border-zinc-800/80 bg-zinc-950/35 px-4 text-center">
                      <p className="text-[11px] text-zinc-500">No runs in {col.title.toLowerCase()}</p>
                      {col.id === "queued" && (
                        <button
                          type="button"
                          onClick={onOpenLaunch}
                          className="mt-1.5 inline-flex items-center gap-1 font-mono text-[10px] text-emerald-400 hover:text-emerald-300"
                        >
                          <Plus className="h-3 w-3" />
                          Queue an agent run
                        </button>
                      )}
                    </div>
                  ) : (
                    colRuns.map((run) => {
                      const title = getRunTitle(run);
                      const repoLabel = getRepoLabel(run);
                      const branch =
                        run.gitOutcome?.branchName ??
                        run.repoSpec?.workingBranch ??
                        run.repoSpec?.baseBranch;
                      const duration = formatDuration(getRunDurationMs(run, nowMs));
                      const updatedRel = formatRelativeTime(
                        run.updatedAt ?? run.finishedAt ?? run.startedAt,
                        nowMs,
                      );
                      const totalTokens = getTotalTokens(run);
                      const cost = formatCostUsd(run.usage?.costUsd);
                      const live = isRunLive(run.status);
                      const active = isRunActive(run.status);
                      const selected = run.id === selectedRunId;
                      const cancelling = cancellingRunId === run.id;

                      return (
                        <article
                          key={run.id}
                          onClick={() => onSelectRun(run.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelectRun(run.id);
                            }
                          }}
                          tabIndex={0}
                          className={`group cursor-pointer rounded-lg border bg-zinc-950 p-3 transition-all focus:outline-none focus:ring-1 focus:ring-emerald-500/60 ${
                            selected
                              ? "border-emerald-500/55 ring-1 ring-emerald-500/25"
                              : `border-zinc-800/90 ${col.cardRingClass}`
                          }`}
                        >
                          {/* Top Row: ID + Source + Live Duration */}
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {live && (
                                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-sky-400" />
                              )}
                              <span className="truncate font-mono text-[10px] text-zinc-400">
                                {run.id}
                              </span>
                            </div>
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 font-mono text-[10px] ${
                                live ? "text-sky-300 font-medium" : "text-zinc-500"
                              }`}
                            >
                              <Clock className="h-2.5 w-2.5" />
                              {duration}
                            </span>
                          </div>

                          {/* Title */}
                          <h4 className="mt-1.5 line-clamp-2 text-xs font-medium leading-snug text-zinc-100 group-hover:text-white">
                            {title}
                          </h4>

                          {/* Error Preview for Failed Runs */}
                          {run.status === "failed" && run.errorMessage && (
                            <div className="mt-2 flex items-start gap-1.5 rounded border border-rose-500/30 bg-rose-950/35 px-2 py-1.5 text-[10px] text-rose-200">
                              <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-rose-400" />
                              <span className="line-clamp-2 font-mono">{run.errorMessage}</span>
                            </div>
                          )}

                          {/* Metadata Chips */}
                          <div className="mt-2.5 flex flex-wrap items-center gap-1 font-mono text-[10px]">
                            <RunSourceBadge run={run} />
                            <span className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-zinc-300">
                              <Cpu className="h-2.5 w-2.5 text-zinc-500" />
                              {run.workerName}
                            </span>
                            <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-400">
                              {run.harnessType}
                            </span>
                            {run.model && (
                              <span
                                className="max-w-[130px] truncate rounded bg-zinc-900/70 px-1.5 py-0.5 text-zinc-500"
                                title={run.model}
                              >
                                {run.model}
                              </span>
                            )}
                          </div>

                          {/* Repo / Branch / Diff / PR */}
                          {(repoLabel || branch || run.gitOutcome) && (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-md border border-zinc-800/70 bg-zinc-900/40 px-2 py-1.5 font-mono text-[10px] text-zinc-400">
                              {repoLabel && (
                                <span
                                  className="inline-flex max-w-[155px] items-center gap-1 truncate text-zinc-300"
                                  title={repoLabel}
                                >
                                  <GitBranch className="h-2.5 w-2.5 shrink-0 text-zinc-500" />
                                  {repoLabel}
                                </span>
                              )}
                              {branch && (
                                <span
                                  className="max-w-[110px] truncate text-emerald-300/90"
                                  title={branch}
                                >
                                  {branch}
                                </span>
                              )}
                              {run.gitOutcome && run.gitOutcome.filesChanged > 0 && (
                                <span className="ml-auto shrink-0">
                                  <span className="text-emerald-400">
                                    +{run.gitOutcome.insertions}
                                  </span>
                                  /
                                  <span className="text-rose-400">
                                    -{run.gitOutcome.deletions}
                                  </span>
                                </span>
                              )}
                              {isSafeHttpUrl(run.gitOutcome?.prUrl) && (
                                <a
                                  href={run.gitOutcome.prUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="inline-flex items-center gap-0.5 text-purple-300 hover:text-purple-200 hover:underline"
                                >
                                  <GitPullRequest className="h-2.5 w-2.5" />#
                                  {run.gitOutcome.prNumber ?? "PR"}
                                  <ExternalLink className="h-2 w-2" />
                                </a>
                              )}
                            </div>
                          )}

                          {/* Footer: Usage + Quick Actions */}
                          <div
                            className="mt-2.5 flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-2"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center gap-2 font-mono text-[10px] text-zinc-500">
                              <span>{updatedRel}</span>
                              {totalTokens > 0 && (
                                <span className="inline-flex items-center gap-0.5 text-zinc-400">
                                  <Zap className="h-2.5 w-2.5 text-amber-400/80" />
                                  {formatCompactTokens(totalTokens)}
                                </span>
                              )}
                              {cost && <span className="text-emerald-400/90">{cost}</span>}
                            </div>

                            <div className="flex items-center gap-1">
                              {run.status === "paused_on_gate" && run.taskId && onInspectTask && (
                                <button
                                  type="button"
                                  onClick={() => onInspectTask(run.taskId!, run.stageName)}
                                  className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-200 hover:bg-amber-500/20"
                                >
                                  <ShieldAlert className="h-2.5 w-2.5" />
                                  Gate
                                </button>
                              )}
                              {active && (
                                <button
                                  type="button"
                                  disabled={cancelling}
                                  aria-label={`Cancel run ${run.id}`}
                                  onClick={() => void onCancelRun(run.id)}
                                  className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                                >
                                  {cancelling ? (
                                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                  ) : (
                                    <Square className="h-2.5 w-2.5" />
                                  )}
                                  Stop
                                </button>
                              )}
                              {(run.status === "succeeded" || run.status === "failed") && (
                                <button
                                  type="button"
                                  onClick={() => onSelectRun(run.id)}
                                  className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-700 hover:text-white"
                                >
                                  <MessageSquare className="h-2.5 w-2.5" />
                                  Detail
                                </button>
                              )}
                              {!active &&
                                run.status !== "succeeded" &&
                                run.status !== "failed" &&
                                run.status !== "paused_on_gate" && (
                                  <button
                                    type="button"
                                    onClick={() => onSelectRun(run.id)}
                                    className="inline-flex items-center gap-0.5 text-[10px] text-zinc-400 hover:text-zinc-100"
                                  >
                                    Inspect
                                    <ArrowUpRight className="h-2.5 w-2.5" />
                                  </button>
                                )}
                            </div>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
