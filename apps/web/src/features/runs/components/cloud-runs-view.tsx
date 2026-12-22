"use client";

import {
  Bot,
  Columns3,
  FileSearch,
  List,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api } from "@/lib/api-client";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import { Button } from "@/components/ui/button";
import type { RunRecord } from "@/types/api";
import { CloudRunDetailView } from "./cloud-run-detail-view";
import {
  getRepoLabel,
  getRunDurationMs,
  getRunKind,
  getRunTitle,
  getTotalTokens,
  isRunActive,
  type RunSortBy,
  type RunSourceFilter,
  type RunStatusFilter,
  type RunsOverviewMode,
  type RunsViewMode,
  useLiveClock,
} from "../utils/run-utils";
import { RunsKanbanView } from "./runs-kanban-view";
import { RunsListView } from "./runs-list-view";

interface CloudRunsViewProps {
  runs: RunRecord[];
  viewMode: RunsViewMode;
  selectedRunId: string | null;
  isSampleMode?: boolean;
  onChangeViewMode: (mode: RunsViewMode) => void;
  onSelectRun: (runId: string) => void;
  onOpenLaunch: () => void;
  onRefreshRuns: () => Promise<void>;
  onInspectTask?: (taskId: string, stageName?: string) => void;
}

export function CloudRunsView({
  runs,
  viewMode,
  selectedRunId,
  isSampleMode = false,
  onChangeViewMode,
  onSelectRun,
  onOpenLaunch,
  onRefreshRuns,
  onInspectTask,
}: CloudRunsViewProps) {
  const [lastOverviewMode, setLastOverviewMode] = useState<RunsOverviewMode>(
    viewMode === "kanban" ? "kanban" : "list",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");
  const [sourceFilter, setSourceFilter] = useState<RunSourceFilter>("all");
  const [harnessFilter, setHarnessFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<RunSortBy>("active_first");
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const hasAnyActiveRun = useMemo(() => runs.some((r) => isRunActive(r.status)), [runs]);
  const nowMs = useLiveClock(hasAnyActiveRun, 1000);

  const fleetCounts = useMemo(() => {
    let running = 0;
    let queued = 0;
    let waiting = 0;
    let succeeded = 0;
    let failed = 0;
    for (const r of runs) {
      if (r.status === "running" || r.status === "cancelling") running++;
      else if (r.status === "queued") queued++;
      else if (r.status === "paused_on_gate") waiting++;
      else if (r.status === "succeeded") succeeded++;
      else if (r.status === "failed" || r.status === "cancelled") failed++;
    }
    return {
      total: runs.length,
      active: running + queued,
      running,
      queued,
      waiting,
      succeeded,
      failed,
    };
  }, [runs]);

  const availableHarnesses = useMemo(() => {
    const set = new Set<string>();
    for (const r of runs) {
      if (r.harnessType) set.add(r.harnessType);
    }
    return [...set].sort();
  }, [runs]);

  const filteredAndSortedRuns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const filtered = runs.filter((r) => {
      if (statusFilter === "active" && !isRunActive(r.status)) return false;
      if (statusFilter === "running" && r.status !== "running" && r.status !== "cancelling") {
        return false;
      }
      if (statusFilter === "queued" && r.status !== "queued") return false;
      if (statusFilter === "waiting" && r.status !== "paused_on_gate") return false;
      if (statusFilter === "succeeded" && r.status !== "succeeded") return false;
      if (statusFilter === "failed" && r.status !== "failed" && r.status !== "cancelled") {
        return false;
      }

      if (sourceFilter !== "all") {
        const kind = getRunKind(r);
        if (sourceFilter === "standalone" && kind !== "standalone") return false;
        if (sourceFilter === "factory" && kind !== "factory") return false;
        if (sourceFilter === "children" && kind !== "child") return false;
      }

      if (harnessFilter !== "all" && r.harnessType !== harnessFilter) return false;

      if (q) {
        const haystack = [
          r.id,
          getRunTitle(r),
          r.workerName,
          r.harnessType,
          r.model ?? "",
          r.stageName ?? "",
          r.taskId ?? "",
          r.triggerSource ?? "",
          getRepoLabel(r) ?? "",
          r.gitOutcome?.branchName ?? "",
          r.repoSpec?.workingBranch ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });

    const priorityRank = (r: RunRecord) => {
      if (r.status === "running" || r.status === "cancelling") return 0;
      if (r.status === "queued") return 1;
      if (r.status === "paused_on_gate") return 2;
      if (r.status === "failed") return 3;
      if (r.status === "succeeded") return 4;
      return 5;
    };

    const tsOf = (r: RunRecord) => Date.parse(r.updatedAt ?? r.finishedAt ?? r.startedAt) || 0;

    return [...filtered].sort((a, b) => {
      if (sortBy === "active_first") {
        const pa = priorityRank(a);
        const pb = priorityRank(b);
        if (pa !== pb) return pa - pb;
        return tsOf(b) - tsOf(a);
      }
      if (sortBy === "duration") {
        const da = getRunDurationMs(a, nowMs) ?? -1;
        const db = getRunDurationMs(b, nowMs) ?? -1;
        return db - da;
      }
      if (sortBy === "tokens") {
        return getTotalTokens(b) - getTotalTokens(a);
      }
      return tsOf(b) - tsOf(a);
    });
  }, [runs, statusFilter, sourceFilter, harnessFilter, searchQuery, sortBy, nowMs]);

  const hasActiveFilters =
    searchQuery.trim() !== "" ||
    statusFilter !== "all" ||
    sourceFilter !== "all" ||
    harnessFilter !== "all";

  const clearFilters = useCallback(() => {
    setSearchQuery("");
    setStatusFilter("all");
    setSourceFilter("all");
    setHarnessFilter("all");
  }, []);

  const handleSwitchMode = useCallback(
    (mode: RunsViewMode) => {
      if (mode === "list" || mode === "kanban") {
        setLastOverviewMode(mode);
        onChangeViewMode(mode);
        return;
      }
      // Entering Detail mode: ensure a run is selected if available
      if (!selectedRunId && filteredAndSortedRuns[0]) {
        onSelectRun(filteredAndSortedRuns[0].id);
      } else if (!selectedRunId && runs[0]) {
        onSelectRun(runs[0].id);
      }
      onChangeViewMode("detail");
    },
    [filteredAndSortedRuns, onChangeViewMode, onSelectRun, runs, selectedRunId],
  );

  const handleOpenRunDetail = useCallback(
    (runId: string) => {
      if (viewMode === "list" || viewMode === "kanban") {
        setLastOverviewMode(viewMode);
      }
      onSelectRun(runId);
      onChangeViewMode("detail");
    },
    [onChangeViewMode, onSelectRun, viewMode],
  );

  const handleBackFromDetail = useCallback(() => {
    onChangeViewMode(lastOverviewMode);
  }, [lastOverviewMode, onChangeViewMode]);

  const handleCancelRun = useCallback(
    async (runId: string) => {
      if (isSampleMode) {
        setCancelError(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      setCancellingRunId(runId);
      setCancelError(null);
      try {
        await api.cancelRun(runId);
        await onRefreshRuns();
      } catch (err) {
        setCancelError(err instanceof Error ? err.message : String(err));
      } finally {
        setCancellingRunId(null);
      }
    },
    [isSampleMode, onRefreshRuns],
  );

  const toggleStatusPill = (next: RunStatusFilter) => {
    setStatusFilter((prev) => (prev === next ? "all" : next));
  };

  const activeDetailRunId =
    selectedRunId ?? filteredAndSortedRuns[0]?.id ?? runs[0]?.id ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950">
      {/* Primary View Mode & Fleet Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-zinc-800/90 bg-zinc-950 px-4 py-2.5">
        {/* Left: View Switcher (List · Kanban · Detail) */}
        <div className="flex flex-wrap items-center gap-3">
          <div
            role="tablist"
            aria-label="Agent runs view mode"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/75 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "list"}
              onClick={() => handleSwitchMode("list")}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                viewMode === "list"
                  ? "bg-zinc-800 text-zinc-100 shadow-xs"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <List className="h-3.5 w-3.5" />
              List
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "kanban"}
              onClick={() => handleSwitchMode("kanban")}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                viewMode === "kanban"
                  ? "bg-zinc-800 text-zinc-100 shadow-xs"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Columns3 className="h-3.5 w-3.5" />
              Kanban
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "detail"}
              onClick={() => handleSwitchMode("detail")}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors ${
                viewMode === "detail"
                  ? "bg-zinc-800 text-zinc-100 shadow-xs"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <FileSearch className="h-3.5 w-3.5" />
              Run Detail
            </button>
          </div>

          {/* Interactive Fleet Status Summary Pills */}
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
            <button
              type="button"
              onClick={() => setStatusFilter("all")}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                statusFilter === "all"
                  ? "border-zinc-600 bg-zinc-800 text-zinc-100"
                  : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
            >
              <span>All</span>
              <span className="text-zinc-300">{fleetCounts.total}</span>
            </button>

            <button
              type="button"
              onClick={() => toggleStatusPill("running")}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                statusFilter === "running"
                  ? "border-sky-400/60 bg-sky-500/20 text-sky-200"
                  : fleetCounts.running > 0
                    ? "border-sky-500/35 bg-sky-500/10 text-sky-300 hover:bg-sky-500/15"
                    : "border-zinc-800 bg-zinc-900/50 text-zinc-500 hover:text-zinc-300"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  fleetCounts.running > 0 ? "bg-sky-400 animate-pulse" : "bg-zinc-600"
                }`}
              />
              <span>Running</span>
              <span>{fleetCounts.running}</span>
            </button>

            <button
              type="button"
              onClick={() => toggleStatusPill("queued")}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                statusFilter === "queued"
                  ? "border-zinc-500 bg-zinc-700/70 text-zinc-100"
                  : "border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
            >
              <span>Queued</span>
              <span>{fleetCounts.queued}</span>
            </button>

            {fleetCounts.waiting > 0 && (
              <button
                type="button"
                onClick={() => toggleStatusPill("waiting")}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                  statusFilter === "waiting"
                    ? "border-amber-400/60 bg-amber-500/20 text-amber-200"
                    : "border-amber-500/35 bg-amber-500/10 text-amber-300 hover:bg-amber-500/15"
                }`}
              >
                <span>Gate</span>
                <span>{fleetCounts.waiting}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => toggleStatusPill("succeeded")}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                statusFilter === "succeeded"
                  ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-200"
                  : "border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
            >
              <span>Succeeded</span>
              <span>{fleetCounts.succeeded}</span>
            </button>

            {fleetCounts.failed > 0 && (
              <button
                type="button"
                onClick={() => toggleStatusPill("failed")}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition-colors ${
                  statusFilter === "failed"
                    ? "border-rose-400/60 bg-rose-500/20 text-rose-200"
                    : "border-rose-500/30 bg-rose-500/10 text-rose-300 hover:bg-rose-500/15"
                }`}
              >
                <span>Failed</span>
                <span>{fleetCounts.failed}</span>
              </button>
            )}
          </div>
        </div>

        {/* Right: Quick Launch */}
        <Button
          size="sm"
          className="h-7 bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-500"
          onClick={onOpenLaunch}
        >
          <Plus className="mr-1 h-3.5 w-3.5" />
          New Agent Run
        </Button>
      </div>

      {/* Overview Search & Filter Toolbar (List + Kanban modes) */}
      {viewMode !== "detail" && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/75 bg-zinc-900/25 px-4 py-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {/* Search Input */}
            <div className="relative min-w-[200px] max-w-xs flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter by title, run ID, repo, branch, worker..."
                aria-label="Filter agent runs"
                className="h-7 w-full rounded-md border border-zinc-800 bg-zinc-950 pl-8 pr-7 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {/* Source Filter */}
            <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
              {(
                [
                  ["all", "All Sources"],
                  ["standalone", "Cloud"],
                  ["factory", "Factory"],
                  ["children", "Sub-Agents"],
                ] as Array<[RunSourceFilter, string]>
              ).map(([src, label]) => (
                <button
                  key={src}
                  type="button"
                  onClick={() => setSourceFilter(src)}
                  className={`rounded px-2 py-0.5 transition-colors ${
                    sourceFilter === src
                      ? "bg-zinc-800 font-medium text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Harness Filter */}
            {availableHarnesses.length > 1 && (
              <select
                aria-label="Filter by harness"
                value={harnessFilter}
                onChange={(e) => setHarnessFilter(e.target.value)}
                className="h-7 rounded-md border border-zinc-800 bg-zinc-950 px-2 font-mono text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none"
              >
                <option value="all">All harnesses</option>
                {availableHarnesses.map((h) => (
                  <option key={h} value={h}>
                    {h}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Sort Selector */}
          <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
            <span className="hidden sm:inline">Sort:</span>
            <select
              aria-label="Sort agent runs"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as RunSortBy)}
              className="h-7 rounded-md border border-zinc-800 bg-zinc-950 px-2 text-[11px] text-zinc-200 focus:border-zinc-600 focus:outline-none"
            >
              <option value="active_first">Active first</option>
              <option value="updated">Most recent</option>
              <option value="duration">Longest duration</option>
              <option value="tokens">Most tokens</option>
            </select>
          </div>
        </div>
      )}

      {cancelError && (
        <div className="flex shrink-0 items-center justify-between border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
          <span>{cancelError}</span>
          <button
            type="button"
            onClick={() => setCancelError(null)}
            className="font-mono text-[10px] text-rose-300 hover:text-white"
          >
            dismiss
          </button>
        </div>
      )}

      {/* Active View Body */}
      {viewMode === "list" && (
        <RunsListView
          runs={filteredAndSortedRuns}
          selectedRunId={selectedRunId}
          nowMs={nowMs}
          hasActiveFilters={hasActiveFilters}
          cancellingRunId={cancellingRunId}
          onSelectRun={handleOpenRunDetail}
          onCancelRun={handleCancelRun}
          onOpenLaunch={onOpenLaunch}
          onClearFilters={clearFilters}
          onInspectTask={onInspectTask}
        />
      )}

      {viewMode === "kanban" && (
        <RunsKanbanView
          runs={filteredAndSortedRuns}
          selectedRunId={selectedRunId}
          nowMs={nowMs}
          hasActiveFilters={hasActiveFilters}
          cancellingRunId={cancellingRunId}
          onSelectRun={handleOpenRunDetail}
          onCancelRun={handleCancelRun}
          onOpenLaunch={onOpenLaunch}
          onClearFilters={clearFilters}
          onInspectTask={onInspectTask}
        />
      )}

      {viewMode === "detail" &&
        (activeDetailRunId ? (
          <CloudRunDetailView
            runId={activeDetailRunId}
            runs={filteredAndSortedRuns.length > 0 ? filteredAndSortedRuns : runs}
            nowMs={nowMs}
            returnMode={lastOverviewMode}
            isSampleMode={isSampleMode}
            onBack={handleBackFromDetail}
            onSelectRun={onSelectRun}
            onRefreshRuns={onRefreshRuns}
            onInspectTask={onInspectTask}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-8 text-center">
            <div className="max-w-md space-y-3">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                <Bot className="h-6 w-6" />
              </div>
              <h2 className="text-base font-semibold text-zinc-100">No agent run selected</h2>
              <p className="text-xs leading-relaxed text-zinc-400">
                Launch a coding agent run to stream tool calls, inspect captured git diffs, and
                continue execution with follow-up instructions.
              </p>
              <Button
                size="sm"
                className="bg-emerald-600 text-xs text-white hover:bg-emerald-500"
                onClick={onOpenLaunch}
              >
                <Plus className="mr-1.5 h-3.5 w-3.5" />
                Launch Cloud Agent Run
              </Button>
            </div>
          </div>
        ))}
    </div>
  );
}
