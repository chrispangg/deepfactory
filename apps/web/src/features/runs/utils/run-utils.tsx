"use client";

import {
  Bot,
  CheckCircle2,
  Clock,
  GitBranch,
  Loader2,
  Network,
  ShieldAlert,
  Square,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import type { RunRecord, RunStatus } from "@/types/api";

export type RunsViewMode = "list" | "kanban" | "detail";
export type RunsOverviewMode = "list" | "kanban";
export type RunStatusFilter =
  | "all"
  | "active"
  | "running"
  | "queued"
  | "waiting"
  | "succeeded"
  | "failed";
export type RunSourceFilter = "all" | "standalone" | "factory" | "children";
export type RunSortBy = "active_first" | "updated" | "duration" | "tokens";

export type KanbanColumnId = "queued" | "running" | "waiting" | "succeeded" | "attention";

export interface KanbanColumnDef {
  id: KanbanColumnId;
  title: string;
  subtitle: string;
  statuses: RunStatus[];
  dotClass: string;
  headerAccentClass: string;
  countBadgeClass: string;
  cardRingClass: string;
}

export const KANBAN_COLUMNS: KanbanColumnDef[] = [
  {
    id: "queued",
    title: "Queued",
    subtitle: "Waiting for worker slot",
    statuses: ["queued"],
    dotClass: "bg-zinc-400",
    headerAccentClass: "border-t-zinc-500/70",
    countBadgeClass: "bg-zinc-800 text-zinc-300",
    cardRingClass: "hover:border-zinc-600",
  },
  {
    id: "running",
    title: "Running",
    subtitle: "Active coding agents",
    statuses: ["running", "cancelling"],
    dotClass: "bg-sky-400 animate-pulse",
    headerAccentClass: "border-t-sky-500/80",
    countBadgeClass: "bg-sky-500/15 text-sky-300 border border-sky-500/30",
    cardRingClass: "border-sky-500/30 hover:border-sky-400/60",
  },
  {
    id: "waiting",
    title: "Waiting on Gate",
    subtitle: "Needs human review",
    statuses: ["paused_on_gate"],
    dotClass: "bg-amber-400",
    headerAccentClass: "border-t-amber-500/80",
    countBadgeClass: "bg-amber-500/15 text-amber-300 border border-amber-500/30",
    cardRingClass: "border-amber-500/30 hover:border-amber-400/60",
  },
  {
    id: "succeeded",
    title: "Completed",
    subtitle: "Ready to review or follow up",
    statuses: ["succeeded"],
    dotClass: "bg-emerald-400",
    headerAccentClass: "border-t-emerald-500/80",
    countBadgeClass: "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30",
    cardRingClass: "hover:border-emerald-500/40",
  },
  {
    id: "attention",
    title: "Failed / Cancelled",
    subtitle: "Inspect diagnostics or resume",
    statuses: ["failed", "cancelled"],
    dotClass: "bg-rose-400",
    headerAccentClass: "border-t-rose-500/80",
    countBadgeClass: "bg-rose-500/15 text-rose-300 border border-rose-500/30",
    cardRingClass: "hover:border-rose-500/40",
  },
];

export function isRunActive(status: RunStatus): boolean {
  return status === "running" || status === "queued" || status === "cancelling";
}

export function isRunLive(status: RunStatus): boolean {
  return status === "running" || status === "cancelling";
}

export function getRunTitle(run: RunRecord): string {
  if (run.title?.trim()) return run.title.trim();
  const prompt = typeof run.inputs?.prompt === "string" ? run.inputs.prompt.trim() : "";
  if (prompt) {
    const firstLine = prompt.split(/\r?\n/)[0] ?? prompt;
    return firstLine.length <= 88 ? firstLine : `${firstLine.slice(0, 85)}...`;
  }
  if (run.stageName) return `Stage: ${run.stageName}`;
  return run.id;
}

export function getRunPrompt(run: RunRecord): string | null {
  const prompt = typeof run.inputs?.prompt === "string" ? run.inputs.prompt.trim() : "";
  return prompt || null;
}

export function getRepoLabel(run: RunRecord): string | null {
  if (run.repoSpec?.owner && run.repoSpec?.name) {
    return `${run.repoSpec.owner}/${run.repoSpec.name}`;
  }
  if (run.repoSpec?.cloneUrl) {
    const cleaned = run.repoSpec.cloneUrl.replace(/\.git$/, "");
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
    return parts[parts.length - 1] ?? cleaned;
  }
  return null;
}

export function getRunKind(run: RunRecord): "child" | "factory" | "standalone" {
  if (run.parentRunId) return "child";
  if (run.taskId) return "factory";
  return "standalone";
}

export function getRunDurationMs(run: RunRecord, nowMs: number): number | null {
  const startRaw = run.startedAt || run.createdAt;
  if (!startRaw) return null;
  const startMs = Date.parse(startRaw);
  if (Number.isNaN(startMs)) return null;
  const endMs = run.finishedAt ? Date.parse(run.finishedAt) : nowMs;
  if (Number.isNaN(endMs)) return null;
  return Math.max(0, endMs - startMs);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatRelativeTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export function formatCostUsd(costUsd: number | undefined): string | null {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return null;
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function getTotalTokens(run: RunRecord): number {
  if (!run.usage) return 0;
  return (run.usage.inputTokens ?? 0) + (run.usage.outputTokens ?? 0);
}

export function useLiveClock(enabled: boolean, intervalMs = 1000): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    if (!enabled) return;
    const id = window.setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, intervalMs]);
  return nowMs;
}

export function RunStatusPill({
  status,
  compact = false,
}: {
  status: RunStatus;
  compact?: boolean;
}) {
  const base = compact ? "font-mono text-[10px] px-1.5 py-0 h-5" : "font-mono text-[10px]";
  switch (status) {
    case "queued":
      return (
        <Badge className={`bg-zinc-700/60 text-zinc-200 hover:bg-zinc-700/60 ${base}`}>
          <Clock className="mr-1 h-2.5 w-2.5" />
          queued
        </Badge>
      );
    case "running":
      return (
        <Badge
          className={`border border-sky-500/35 bg-sky-500/15 text-sky-300 hover:bg-sky-500/15 ${base}`}
        >
          <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
          running
        </Badge>
      );
    case "cancelling":
      return (
        <Badge className={`bg-amber-500/15 text-amber-300 hover:bg-amber-500/15 ${base}`}>
          <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
          cancelling
        </Badge>
      );
    case "paused_on_gate":
      return (
        <Badge
          className={`border border-amber-500/35 bg-amber-500/15 text-amber-300 hover:bg-amber-500/15 ${base}`}
        >
          <ShieldAlert className="mr-1 h-2.5 w-2.5" />
          gate open
        </Badge>
      );
    case "succeeded":
      return (
        <Badge className={`bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/15 ${base}`}>
          <CheckCircle2 className="mr-1 h-2.5 w-2.5" />
          succeeded
        </Badge>
      );
    case "failed":
      return (
        <Badge className={`bg-rose-500/15 text-rose-300 hover:bg-rose-500/15 ${base}`}>
          <XCircle className="mr-1 h-2.5 w-2.5" />
          failed
        </Badge>
      );
    case "cancelled":
      return (
        <Badge className={`bg-zinc-800 text-zinc-300 hover:bg-zinc-800 ${base}`}>
          <Square className="mr-1 h-2.5 w-2.5" />
          cancelled
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary" className={base}>
          {status}
        </Badge>
      );
  }
}

export function RunSourceBadge({ run }: { run: RunRecord }) {
  const kind = getRunKind(run);
  if (kind === "child") {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
        <Network className="h-2.5 w-2.5" />
        sub-agent
      </span>
    );
  }
  if (kind === "factory") {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
        <GitBranch className="h-2.5 w-2.5" />
        {run.stageName ? `stage:${run.stageName}` : "factory"}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
      <Bot className="h-2.5 w-2.5" />
      cloud
    </span>
  );
}
