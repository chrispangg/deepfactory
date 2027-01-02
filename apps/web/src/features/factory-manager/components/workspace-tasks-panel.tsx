"use client";

import {
  Check,
  ChevronRight,
  Columns3,
  ExternalLink,
  GitPullRequest,
  List,
  MessageSquare,
  Pencil,
  Plus,
  Square,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";
import { StageTrack } from "@/components/stage-track";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { WorkspaceHeading } from "@/components/workspace-heading";
import { chatRoute } from "@/lib/control-plane-routes";
import type { RequestItem } from "@/lib/requests";
import { stageLabel } from "@/lib/stages";
import { cn } from "@/lib/utils";
import type {
  CreateTaskRequest,
  GateRecord,
  TaskPriority,
  TaskPrRef,
  TaskRecord,
  TaskStatus,
  RunRecord,
  RunSummary,
  BlueprintRunRecord,
  UpdateTaskRequest,
} from "@/types/api";
import type { TaskMutationResult } from "../hooks/use-factory-manager-workspace";

export type TaskBoardViewMode = "list" | "kanban";

const STATUS_META: Record<
  TaskStatus,
  { label: string; badgeClass: string; signal?: boolean }
> = {
  queued: {
    label: "Queued",
    badgeClass: "border-border bg-secondary text-muted-foreground",
  },
  in_progress: {
    label: "In Progress",
    badgeClass: "border-status-warn/45 bg-status-warn-surface text-status-warn",
  },
  needs_you: {
    label: "Needs You",
    badgeClass: "border-signal bg-signal-surface text-signal-text font-semibold",
    signal: true,
  },
  in_review: {
    label: "In Review",
    badgeClass: "border-foreground/40 bg-secondary text-foreground",
  },
  done: {
    label: "Done",
    badgeClass: "border-status-ok/45 bg-status-ok-surface text-status-ok",
  },
  cancelled: {
    label: "Cancelled",
    badgeClass: "border-border bg-muted text-muted-foreground line-through",
  },
};

const PRIORITY_META: Record<TaskPriority, { label: string; className: string }> = {
  urgent: {
    label: "Urgent",
    className: "border-signal/60 bg-signal-surface text-signal-text font-semibold",
  },
  high: {
    label: "High",
    className: "border-status-warn/50 bg-status-warn-surface text-status-warn",
  },
  medium: {
    label: "Med",
    className: "border-border bg-secondary text-muted-foreground",
  },
  low: {
    label: "Low",
    className: "border-border bg-muted/60 text-muted-foreground",
  },
};

const STATUS_SORT_ORDER: Record<TaskStatus, number> = {
  needs_you: 0,
  in_progress: 1,
  in_review: 2,
  queued: 3,
  done: 4,
  cancelled: 5,
};

const PRIORITY_SORT_ORDER: Record<TaskPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const KANBAN_COLUMNS: Array<{
  id: string;
  title: string;
  statuses: TaskStatus[];
  signal?: boolean;
}> = [
  { id: "queued", title: "Queued", statuses: ["queued"] },
  { id: "in_progress", title: "In Progress", statuses: ["in_progress"] },
  {
    id: "needs_you_and_review",
    title: "Needs You & Review",
    statuses: ["needs_you", "in_review"],
    signal: true,
  },
  { id: "done", title: "Done", statuses: ["done"] },
];

const SELECT_CLASS =
  "h-7 rounded-md border border-border bg-background px-1.5 font-mono text-[11px] text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

function parseTagsInput(raw: string): string[] {
  return [...new Set(raw.split(",").map((t) => t.trim()).filter(Boolean))];
}

const RUN_STATUS_LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  waiting_on_gate: "Waiting on gate",
  paused_on_gate: "Paused on gate",
  cancelling: "Stopping",
  succeeded: "Succeeded",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Stopped",
  unknown: "Unknown",
};

function runStatusLabel(status: string): string {
  return RUN_STATUS_LABELS[status] ?? status;
}

function summarizeTitle(value: string | undefined): string | undefined {
  const line = value?.trim().split(/\r?\n/)[0]?.trim();
  return line || undefined;
}

interface LinkedRunInfo {
  id: string;
  kind: "agent" | "blueprint" | "run";
  kindLabel: "Agent" | "Blueprint" | "Run";
  status: string;
  statusLabel: string;
  title?: string;
  workerName?: string;
  stageName?: string;
  prRefs: TaskPrRef[];
}

function describeLinkedRuns(runs: LinkedRunInfo[]) {
  if (!runs.length) return "No linked runs";
  if (runs.length > 1) return `${runs.length} linked runs`;
  const [run] = runs;
  return run && run.kind !== "run" ? `${run.kindLabel} run` : "1 linked run";
}

interface LinkedWorkInfo {
  inspectId: string | null;
  activeStopTarget: { kind: "task" | "run"; id: string } | null;
  openGate: GateRecord | null;
  stageRequest: RequestItem | null;
  prRefs: TaskPrRef[];
  runs: LinkedRunInfo[];
}

function addPrRef(
  refs: TaskPrRef[],
  seen: Set<string>,
  ref: TaskPrRef | undefined,
): void {
  if (!ref?.url || seen.has(ref.url)) return;
  seen.add(ref.url);
  refs.push(ref);
}

function resolveLinkedWork(
  task: TaskRecord,
  workspaceRequests: RequestItem[],
  runs: RunRecord[],
  blueprintTasks: BlueprintRunRecord[],
  gates: GateRecord[],
  summaries: RunSummary[] = [],
): LinkedWorkInfo {
  const linkedRunSet = new Set(task.linkedRunIds);
  const summaryById = new Map(summaries.map((summary) => [summary.id, summary]));
  const blueprintIdSet = new Set(blueprintTasks.map((item) => item.id));
  for (const summary of summaries) {
    if (summary.kind === "blueprint") blueprintIdSet.add(summary.id);
  }
  for (const req of workspaceRequests) {
    if (req.blueprintRunId) blueprintIdSet.add(req.blueprintRunId);
  }
  const linkedBlueprintIds = new Set(
    task.linkedRunIds.filter(
      (id) => blueprintIdSet.has(id) || summaryById.get(id)?.kind === "blueprint",
    ),
  );

  const matchingRequests = workspaceRequests.filter(
    (req) =>
      (req.blueprintRunId && linkedRunSet.has(req.blueprintRunId)) ||
      linkedRunSet.has(req.id) ||
      req.runIds.some((id) => linkedRunSet.has(id)),
  );

  const stageRequest =
    matchingRequests.find((req) => req.stages && req.stages.length > 0) ?? null;

  const openGate =
    gates.find(
      (g) => linkedBlueprintIds.has(g.blueprintRunId) || linkedRunSet.has(g.runId),
    ) ?? null;

  const linkedRuns: LinkedRunInfo[] = task.linkedRunIds.map((runId) => {
    const summary = summaryById.get(runId);
    const blueprint = blueprintTasks.find((item) => item.id === runId);
    const run = runs.find((item) => item.id === runId);
    const req = matchingRequests.find(
      (item) => item.id === runId || item.blueprintRunId === runId || item.runIds.includes(runId),
    );
    const isBlueprint =
      summary?.kind === "blueprint" ||
      Boolean(blueprint) ||
      linkedBlueprintIds.has(runId) ||
      (!run && !summary && (runId.startsWith("task-") || runId.startsWith("ptask-")));

    const runPrRefs: TaskPrRef[] = [];
    const seenRunPrs = new Set<string>();
    if (isBlueprint) {
      const status = summary?.status ?? blueprint?.status ?? req?.state ?? "unknown";
      const stageName =
        (typeof summary?.activeStage === "string" ? summary.activeStage : undefined) ??
        blueprint?.scopeStack.at(-1)?.currentStage ??
        req?.currentStages[0]?.name;
      const workerName = blueprint?.scopeStack.at(-1)?.scopeWorker;
      for (const ref of summary?.prRefs ?? []) addPrRef(runPrRefs, seenRunPrs, ref);
      if (summary?.prUrl) {
        addPrRef(runPrRefs, seenRunPrs, {
          url: summary.prUrl,
          ...(typeof summary.prNumber === "number" ? { number: summary.prNumber } : {}),
        });
      }
      for (const ref of blueprint?.prRefs ?? []) addPrRef(runPrRefs, seenRunPrs, ref);
      if (blueprint?.prUrl) addPrRef(runPrRefs, seenRunPrs, { url: blueprint.prUrl });
      if (req?.pr?.url) {
        addPrRef(runPrRefs, seenRunPrs, { url: req.pr.url, number: req.pr.number });
      }
      return {
        id: runId,
        kind: "blueprint",
        kindLabel: "Blueprint",
        status,
        statusLabel: runStatusLabel(status),
        title: summarizeTitle(
          summary?.title ?? summary?.prompt ?? blueprint?.prompt ?? req?.title,
        ),
        workerName,
        stageName,
        prRefs: runPrRefs,
      };
    }

    if (run || summary) {
      const status = summary?.status ?? run?.status ?? "unknown";
      for (const ref of summary?.prRefs ?? []) addPrRef(runPrRefs, seenRunPrs, ref);
      if (summary?.prUrl) {
        addPrRef(runPrRefs, seenRunPrs, {
          url: summary.prUrl,
          ...(typeof summary.prNumber === "number" ? { number: summary.prNumber } : {}),
        });
      }
      if (run?.gitOutcome?.prUrl) {
        addPrRef(runPrRefs, seenRunPrs, {
          url: run.gitOutcome.prUrl,
          number: run.gitOutcome.prNumber,
        });
      }
      if (req?.pr?.url) {
        addPrRef(runPrRefs, seenRunPrs, { url: req.pr.url, number: req.pr.number });
      }
      return {
        id: runId,
        kind: "agent",
        kindLabel: "Agent",
        status,
        statusLabel: runStatusLabel(status),
        title: summarizeTitle(
          summary?.title ?? summary?.prompt ?? run?.title ?? req?.title,
        ),
        workerName: summary?.workerName ?? run?.workerName,
        stageName: run?.stageName,
        prRefs: runPrRefs,
      };
    }

    return {
      id: runId,
      kind: "run",
      kindLabel: "Run",
      status: req?.state ?? "unknown",
      statusLabel: runStatusLabel(req?.state ?? "unknown"),
      title: req?.title,
      prRefs: req?.pr?.url ? [{ url: req.pr.url, number: req.pr.number }] : [],
    };
  });

  let activeStopTarget: LinkedWorkInfo["activeStopTarget"] = null;
  for (const linked of linkedRuns) {
    if (
      linked.kind === "blueprint" &&
      (linked.status === "queued" ||
        linked.status === "running" ||
        linked.status === "waiting_on_gate" ||
        linked.status === "paused_on_gate")
    ) {
      activeStopTarget = { kind: "task", id: linked.id };
      break;
    }
  }
  if (!activeStopTarget) {
    for (const linked of linkedRuns) {
      if (
        linked.kind === "agent" &&
        (linked.status === "queued" ||
          linked.status === "running" ||
          linked.status === "cancelling" ||
          linked.status === "paused_on_gate")
      ) {
        activeStopTarget = { kind: "run", id: linked.id };
        break;
      }
    }
  }

  const inspectId =
    openGate?.blueprintRunId ??
    openGate?.runId ??
    linkedRuns.find((linked) => linked.kind === "blueprint")?.id ??
    linkedRuns[0]?.id ??
    matchingRequests[0]?.id ??
    null;

  const seenPrUrls = new Set<string>();
  const prRefs: TaskPrRef[] = [];
  for (const ref of task.prRefs) addPrRef(prRefs, seenPrUrls, ref);
  for (const linked of linkedRuns) {
    for (const ref of linked.prRefs) addPrRef(prRefs, seenPrUrls, ref);
  }
  for (const req of matchingRequests) {
    if (req.pr?.url) addPrRef(prRefs, seenPrUrls, { url: req.pr.url, number: req.pr.number });
  }

  return { inspectId, activeStopTarget, openGate, stageRequest, prRefs, runs: linkedRuns };
}

function TaskForm({
  initial,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
  onDelete,
}: {
  initial?: TaskRecord;
  submitLabel: string;
  busy: boolean;
  onSubmit: (values: {
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    tags: string[];
    notes: string;
  }) => Promise<void>;
  onCancel: () => void;
  onDelete?: () => Promise<void>;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [status, setStatus] = useState<TaskStatus>(initial?.status ?? "queued");
  const [priority, setPriority] = useState<TaskPriority>(initial?.priority ?? "medium");
  const [tagsRaw, setTagsRaw] = useState(initial?.tags.join(", ") ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");

  const titleId = useId();
  const statusId = useId();
  const priorityId = useId();
  const tagsId = useId();
  const notesId = useId();
  const descId = useId();

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim()) return;
    await onSubmit({
      title: title.trim(),
      description: description.trim(),
      status,
      priority,
      tags: parseTagsInput(tagsRaw),
      notes: notes.trim(),
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-2.5 rounded-md border-2 border-border-strong bg-card p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] font-semibold tracking-wider text-foreground uppercase">
          {initial ? `Edit ${initial.taskKey}` : "New task"}
        </span>
        <button
          type="button"
          aria-label="Cancel task form"
          onClick={onCancel}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="space-y-1">
        <label htmlFor={titleId} className="block font-mono text-[11px] text-muted-foreground">
          Title
        </label>
        <Input
          id={titleId}
          autoFocus
          required
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Concise task outcome"
          disabled={busy}
          className="h-8 font-sans text-xs"
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label htmlFor={statusId} className="block font-mono text-[11px] text-muted-foreground">
            Status
          </label>
          <select
            id={statusId}
            value={status}
            onChange={(e) => setStatus(e.target.value as TaskStatus)}
            disabled={busy}
            className={cn(SELECT_CLASS, "h-8 w-full")}
          >
            {(Object.keys(STATUS_META) as TaskStatus[]).map((key) => (
              <option key={key} value={key}>
                {STATUS_META[key].label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor={priorityId} className="block font-mono text-[11px] text-muted-foreground">
            Priority
          </label>
          <select
            id={priorityId}
            value={priority}
            onChange={(e) => setPriority(e.target.value as TaskPriority)}
            disabled={busy}
            className={cn(SELECT_CLASS, "h-8 w-full")}
          >
            {(Object.keys(PRIORITY_META) as TaskPriority[]).map((key) => (
              <option key={key} value={key}>
                {PRIORITY_META[key].label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-1">
        <label htmlFor={tagsId} className="block font-mono text-[11px] text-muted-foreground">
          Tags (comma-separated)
        </label>
        <Input
          id={tagsId}
          value={tagsRaw}
          onChange={(e) => setTagsRaw(e.target.value)}
          placeholder="e.g. backend, security, migration"
          disabled={busy}
          className="h-8 font-mono text-xs"
        />
      </div>

      <div className="space-y-1">
        <label htmlFor={notesId} className="block font-mono text-[11px] text-muted-foreground">
          Live notes
        </label>
        <Input
          id={notesId}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Short status note visible on the board"
          disabled={busy}
          className="h-8 font-sans text-xs"
        />
      </div>

      <div className="space-y-1">
        <label htmlFor={descId} className="block font-mono text-[11px] text-muted-foreground">
          Description (optional)
        </label>
        <Textarea
          id={descId}
          rows={2}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Scope, acceptance criteria, or context"
          disabled={busy}
          className="font-sans text-xs"
        />
      </div>

      <div className="flex items-center gap-2 pt-1">
        <Button type="submit" size="xs" disabled={!title.trim() || busy} className="font-mono text-xs">
          {busy ? "Saving..." : submitLabel}
        </Button>
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        {onDelete && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void onDelete()}
            className="ml-auto font-mono text-xs text-muted-foreground hover:text-status-fail"
          >
            <Trash2 className="size-3" aria-hidden />
            Delete
          </Button>
        )}
      </div>
    </form>
  );
}

function TaskCard({
  task,
  linked,
  inspectedId,
  canWrite,
  canApproveGate,
  canStopRuns,
  showStatusPill,
  busy,
  onStatusChange,
  onEdit,
  onOpen,
  onInspect,
  onApproveGate,
  onStopRun,
  onStopTask,
}: {
  task: TaskRecord;
  linked: LinkedWorkInfo;
  inspectedId: string | null;
  canWrite: boolean;
  canApproveGate: boolean;
  canStopRuns: boolean;
  showStatusPill: boolean;
  busy: boolean;
  onStatusChange: (status: TaskStatus) => void;
  onEdit: () => void;
  onOpen: () => void;
  onInspect: (id: string) => void;
  onApproveGate: (gate: GateRecord) => void;
  onStopRun: (runId: string) => void;
  onStopTask: (blueprintRunId: string) => void;
}) {
  const statusInfo = STATUS_META[task.status];
  const priorityInfo = PRIORITY_META[task.priority];
  const isNeedsAttention = task.status === "needs_you" || linked.openGate !== null;
  const isInspected = Boolean(linked.inspectId && inspectedId === linked.inspectId);

  return (
    <article
      aria-label={`Task ${task.taskKey}`}
      className={cn(
        "space-y-2 rounded-md border bg-card p-2.5 transition-colors",
        isNeedsAttention
          ? "border-signal/60 border-l-2 border-l-signal bg-signal-surface"
          : isInspected
            ? "border-foreground"
            : "border-border",
      )}
    >
      {/* Top row: key, priority, status, edit */}
      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
        <span className="font-semibold tracking-wider text-foreground tabular-nums">
          {task.taskKey}
        </span>
        <span className={cn("rounded-md border px-1.5 py-0.5 uppercase", priorityInfo.className)}>
          {priorityInfo.label}
        </span>
        {showStatusPill && (
          <span className={cn("rounded-md border px-1.5 py-0.5 uppercase", statusInfo.badgeClass)}>
            {statusInfo.label}
          </span>
        )}
        <span className="ml-auto text-muted-foreground tabular-nums">v{task.version}</span>
        {canWrite && (
          <button
            type="button"
            aria-label={`Edit ${task.taskKey}`}
            title={`Edit ${task.taskKey}`}
            onClick={onEdit}
            className="rounded-md p-0.5 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
          >
            <Pencil className="size-3" />
          </button>
        )}
      </div>

      {/* Title */}
      <h4 className="font-sans text-[13px] font-medium leading-snug text-foreground break-words">
        <button
          type="button"
          onClick={onOpen}
          title="Open task details"
          className="text-left underline-offset-4 outline-none hover:underline focus-visible:underline"
        >
          {task.title}
        </button>
      </h4>

      {/* Tags */}
      {task.tags.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label={`Tags for ${task.taskKey}`}>
          {task.tags.map((tag) => (
            <li
              key={tag}
              className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              #{tag}
            </li>
          ))}
        </ul>
      )}

      {/* Live notes */}
      {task.notes && (
        <p className="border-l-2 border-border pl-2 font-sans text-xs leading-snug text-muted-foreground break-words">
          {task.notes}
        </p>
      )}

      {/* Linked Blueprint StageTrack */}
      {linked.stageRequest?.stages && linked.stageRequest.stages.length > 0 && (
        <div className="rounded-md border border-border bg-background/70 px-2 py-1">
          <StageTrack steps={linked.stageRequest.stages} />
        </div>
      )}

      {/* Linked run & PR chips */}
      {(linked.prRefs.length > 0 || task.linkedRunIds.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
          {linked.prRefs.map((pr) => (
            <a
              key={pr.url}
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-status-ok/45 bg-status-ok-surface px-1.5 py-0.5 text-status-ok transition-colors hover:border-status-ok"
            >
              <GitPullRequest className="size-3 shrink-0" aria-hidden />
              <span>{pr.number ? `PR #${pr.number}` : "PR"}</span>
              <ExternalLink className="size-2.5 shrink-0" aria-hidden />
            </a>
          ))}
          {linked.runs.slice(0, 3).map((run) => (
            <span
              key={run.id}
              className={cn(
                "rounded-md border px-1.5 py-0.5",
                run.kind === "blueprint"
                  ? "border-signal/50 bg-signal-surface text-signal-text"
                  : "border-border bg-secondary text-muted-foreground",
              )}
            >
              {run.kindLabel} · {run.statusLabel}
            </span>
          ))}
          {linked.runs.length > 3 && (
            <span className="rounded-md border border-border bg-secondary px-1.5 py-0.5 text-muted-foreground">
              +{linked.runs.length - 3} runs
            </span>
          )}
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {canApproveGate && linked.openGate && (
          <Button
            type="button"
            size="xs"
            disabled={busy}
            onClick={() => onApproveGate(linked.openGate!)}
            className="border border-signal bg-signal font-mono text-[11px] text-signal-foreground hover:bg-signal/90"
          >
            <Check className="size-3" aria-hidden />
            Approve
          </Button>
        )}

        {linked.inspectId && (
          <Button
            type="button"
            size="xs"
            variant={isInspected ? "default" : "outline"}
            onClick={() => onInspect(linked.inspectId!)}
            className="font-mono text-[11px]"
          >
            {isInspected ? "Inspecting" : "Inspect"}
          </Button>
        )}

        {canStopRuns && linked.activeStopTarget && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              if (linked.activeStopTarget!.kind === "task") {
                onStopTask(linked.activeStopTarget!.id);
              } else {
                onStopRun(linked.activeStopTarget!.id);
              }
            }}
            className="font-mono text-[11px] text-muted-foreground hover:text-status-fail"
          >
            <Square className="size-2.5" aria-hidden />
            Stop
          </Button>
        )}

        {canWrite && (
          <select
            aria-label={`Status for ${task.taskKey}`}
            value={task.status}
            disabled={busy}
            onChange={(e) => onStatusChange(e.target.value as TaskStatus)}
            className={cn(SELECT_CLASS, "ml-auto")}
          >
            {(Object.keys(STATUS_META) as TaskStatus[]).map((key) => (
              <option key={key} value={key}>
                {STATUS_META[key].label}
              </option>
            ))}
          </select>
        )}
      </div>
    </article>
  );
}

function TaskRow({
  task,
  linked,
  canWrite,
  showStatusPill,
  isInspected,
  onOpen,
  onEdit,
}: {
  task: TaskRecord;
  linked: LinkedWorkInfo;
  canWrite: boolean;
  showStatusPill: boolean;
  isInspected: boolean;
  onOpen: () => void;
  onEdit: () => void;
}) {
  const statusInfo = STATUS_META[task.status];
  const priorityInfo = PRIORITY_META[task.priority];
  const isNeedsAttention = task.status === "needs_you" || linked.openGate !== null;

  return (
    <div
      aria-label={`Task ${task.taskKey}`}
      className={cn(
        "group flex h-8 items-center gap-1.5 rounded-md border bg-card pr-1.5 transition-colors",
        isNeedsAttention
          ? "border-signal/60 border-l-2 border-l-signal bg-signal-surface"
          : isInspected
            ? "border-foreground"
            : "border-border",
        "hover:border-foreground/50",
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open task ${task.taskKey}: ${task.title}`}
        title={`${task.taskKey} — ${task.title}`}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-signal"
      >
        <span className="w-11 shrink-0 font-mono text-[11px] font-semibold tracking-wider text-foreground tabular-nums">
          {task.taskKey}
        </span>
        <span
          className={cn(
            "shrink-0 rounded-sm border px-1 py-px font-mono text-[9px] uppercase",
            priorityInfo.className,
          )}
        >
          {priorityInfo.label}
        </span>
        <span className="min-w-0 flex-1 truncate font-sans text-xs text-foreground">
          {task.title}
        </span>
        {showStatusPill && (
          <span
            className={cn(
              "shrink-0 rounded-sm border px-1 py-px font-mono text-[9px] uppercase",
              statusInfo.badgeClass,
            )}
          >
            {statusInfo.label}
          </span>
        )}
        {linked.runs.length > 0 && (
          <span
            className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
            title={`${linked.runs.length} linked ${linked.runs.length === 1 ? "run" : "runs"}`}
            aria-label={`${linked.runs.length} linked ${linked.runs.length === 1 ? "run" : "runs"}`}
          >
            <Workflow className="size-3" aria-hidden />
            {linked.runs.length}
          </span>
        )}
        {linked.prRefs.length > 0 && (
          <GitPullRequest className="size-3 shrink-0 text-status-ok" aria-hidden />
        )}
        {linked.inspectId && (
          <MessageSquare className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
          v{task.version}
        </span>
      </button>
      {canWrite && (
        <button
          type="button"
          aria-label={`Edit ${task.taskKey}`}
          title={`Edit ${task.taskKey}`}
          onClick={onEdit}
          className="shrink-0 rounded-md p-1 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
        >
          <Pencil className="size-3" aria-hidden />
        </button>
      )}
      <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" aria-hidden />
    </div>
  );
}

function TaskDetailDialog({
  task,
  linked,
  canWrite,
  canApproveGate,
  canStopRuns,
  busy,
  onClose,
  onEdit,
  onInspect,
  onStatusChange,
  onApproveGate,
  onStopRun,
  onStopTask,
}: {
  task: TaskRecord;
  linked: LinkedWorkInfo;
  canWrite: boolean;
  canApproveGate: boolean;
  canStopRuns: boolean;
  busy: boolean;
  onClose: () => void;
  onEdit: () => void;
  onInspect: (id: string) => void;
  onStatusChange: (status: TaskStatus) => void;
  onApproveGate: (gate: GateRecord) => void;
  onStopRun: (runId: string) => void;
  onStopTask: (blueprintRunId: string) => void;
}) {
  const statusInfo = STATUS_META[task.status];
  const priorityInfo = PRIORITY_META[task.priority];
  const isNeedsAttention = task.status === "needs_you" || linked.openGate !== null;
  const threadId = linked.inspectId;

  const openThread = () => {
    if (!threadId) return;
    onClose();
    onInspect(threadId);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        data-slot="task-detail-dialog"
        className="flex max-h-[85vh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <div className="shrink-0 space-y-1.5 border-b border-border px-4 py-3 pr-10">
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
            <span className="font-semibold tracking-wider text-foreground tabular-nums">
              {task.taskKey}
            </span>
            <span
              className={cn(
                "rounded-md border px-1.5 py-0.5 uppercase",
                priorityInfo.className,
              )}
            >
              {priorityInfo.label}
            </span>
            <span
              className={cn("rounded-md border px-1.5 py-0.5 uppercase", statusInfo.badgeClass)}
            >
              {statusInfo.label}
            </span>
            <span className="ml-auto text-muted-foreground tabular-nums">v{task.version}</span>
          </div>
          <DialogTitle className="font-sans text-sm font-semibold leading-snug text-foreground break-words">
            {task.title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            Details for task {task.taskKey}
          </DialogDescription>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
          <div className="space-y-1">
            <h3 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
              Description
            </h3>
            {task.description ? (
              <p className="font-sans text-xs leading-relaxed whitespace-pre-wrap text-foreground break-words">
                {task.description}
              </p>
            ) : (
              <p className="font-sans text-xs text-muted-foreground">No description.</p>
            )}
          </div>

          {task.notes && (
            <div className="space-y-1">
              <h3 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                Live notes
              </h3>
              <p className="border-l-2 border-border pl-2 font-sans text-xs leading-snug text-muted-foreground break-words whitespace-pre-wrap">
                {task.notes}
              </p>
            </div>
          )}

          {task.tags.length > 0 && (
            <div className="space-y-1">
              <h3 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                Tags
              </h3>
              <ul className="flex flex-wrap gap-1" aria-label={`Tags for ${task.taskKey}`}>
                {task.tags.map((tag) => (
                  <li
                    key={tag}
                    className="rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                  >
                    #{tag}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {linked.stageRequest?.stages && linked.stageRequest.stages.length > 0 && (
            <div className="rounded-md border border-border bg-background/70 px-2 py-1">
              <StageTrack steps={linked.stageRequest.stages} />
            </div>
          )}

          {linked.runs.length > 0 && (
            <section className="space-y-2" aria-label="Linked runs">
              <h3 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                Linked runs
              </h3>
              {(["blueprint", "agent", "run"] as const).map((kind) => {
                const group = linked.runs.filter((run) => run.kind === kind);
                if (group.length === 0) return null;
                const heading =
                  kind === "blueprint" ? "Blueprint Runs" : kind === "agent" ? "Agent Runs" : "Runs";
                return (
                  <div key={kind} className="space-y-1">
                    <h4 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                      {heading} ({group.length})
                    </h4>
                    <ul aria-label={heading} className="space-y-1">
                      {group.map((run) => (
                        <li
                          key={run.id}
                          className="space-y-1.5 rounded-md border border-border bg-background/70 p-2"
                        >
                          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                            <span
                              className={cn(
                                "rounded-md border px-1.5 py-0.5 uppercase",
                                run.kind === "blueprint"
                                  ? "border-signal/50 bg-signal-surface text-signal-text"
                                  : "border-border bg-secondary text-muted-foreground",
                              )}
                            >
                              {run.kindLabel}
                            </span>
                            <span
                              className={cn(
                                "rounded-md border border-border px-1.5 py-0.5 uppercase",
                                run.status === "failed"
                                  ? "border-status-fail/50 bg-status-fail-surface text-status-fail"
                                  : run.status === "waiting_on_gate" ||
                                      run.status === "paused_on_gate"
                                    ? "border-status-warn/45 bg-status-warn-surface text-status-warn"
                                    : "text-muted-foreground",
                              )}
                            >
                              {run.statusLabel}
                            </span>
                            {run.workerName && (
                              <span className="text-muted-foreground">{run.workerName}</span>
                            )}
                            {run.stageName && (
                              <span className="text-muted-foreground">
                                {stageLabel(run.stageName)}
                              </span>
                            )}
                            <span className="ml-auto text-muted-foreground">{run.id}</span>
                          </div>
                          {run.title && (
                            <p className="font-sans text-xs leading-snug text-foreground break-words">
                              {run.title}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => {
                                onClose();
                                onInspect(run.id);
                              }}
                              className="font-mono text-[10px]"
                            >
                              Inspect
                            </Button>
                            <Button
                              asChild
                              size="xs"
                              variant="ghost"
                              className="font-mono text-[10px]"
                            >
                              <Link href={chatRoute(run.id)} title={`Open full chat for ${run.id}`}>
                                Full chat
                                <ExternalLink className="size-3" aria-hidden />
                              </Link>
                            </Button>
                            {run.prRefs.map((pr) => (
                              <a
                                key={pr.url}
                                href={pr.url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 rounded-md border border-status-ok/45 bg-status-ok-surface px-1.5 py-0.5 font-mono text-[10px] text-status-ok transition-colors hover:border-status-ok"
                              >
                                <GitPullRequest className="size-3 shrink-0" aria-hidden />
                                <span>{pr.number ? `PR #${pr.number}` : "PR"}</span>
                                <ExternalLink className="size-2.5 shrink-0" aria-hidden />
                              </a>
                            ))}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </section>
          )}

          {linked.prRefs.length > 0 && (
            <section className="space-y-1.5" aria-label="Task pull requests">
              <h3 className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                Pull requests
              </h3>
              <ul className="space-y-1">
                {linked.prRefs.map((pr) => (
                  <li key={pr.url}>
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex flex-wrap items-center gap-1.5 rounded-md border border-status-ok/45 bg-status-ok-surface px-2 py-1 font-mono text-[10px] text-status-ok transition-colors hover:border-status-ok"
                    >
                      <GitPullRequest className="size-3 shrink-0" aria-hidden />
                      <span className="font-semibold">
                        {pr.number ? `PR #${pr.number}` : "PR"}
                      </span>
                      {pr.repo && <span className="text-muted-foreground">{pr.repo}</span>}
                      {pr.title && (
                        <span
                          className="min-w-0 flex-1 truncate font-sans text-[11px] text-foreground"
                          title={pr.title}
                        >
                          {pr.title}
                        </span>
                      )}
                      {(pr.state ?? pr.status) && (
                        <span className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[9px] text-muted-foreground uppercase">
                          {pr.state ?? pr.status}
                        </span>
                      )}
                      <ExternalLink className="size-2.5 shrink-0" aria-hidden />
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border bg-muted/30 px-4 py-2.5">
          {threadId && (
            <Button
              type="button"
              size="xs"
              onClick={openThread}
              className="font-mono text-[11px]"
            >
              <MessageSquare className="size-3" aria-hidden />
              Open thread
            </Button>
          )}
          {threadId && (
            <Button asChild size="xs" variant="outline" className="font-mono text-[11px]">
              <Link href={chatRoute(threadId)} title="Open full chat">
                Full chat
                <ExternalLink className="size-3" aria-hidden />
              </Link>
            </Button>
          )}

          {canApproveGate && linked.openGate && (
            <Button
              type="button"
              size="xs"
              disabled={busy}
              onClick={() => onApproveGate(linked.openGate!)}
              className="border border-signal bg-signal font-mono text-[11px] text-signal-foreground hover:bg-signal/90"
            >
              <Check className="size-3" aria-hidden />
              Approve
            </Button>
          )}

          {canStopRuns && linked.activeStopTarget && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (linked.activeStopTarget!.kind === "task") {
                  onStopTask(linked.activeStopTarget!.id);
                } else {
                  onStopRun(linked.activeStopTarget!.id);
                }
              }}
              className="font-mono text-[11px] text-muted-foreground hover:text-status-fail"
            >
              <Square className="size-2.5" aria-hidden />
              Stop
            </Button>
          )}

          {canWrite && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={onEdit}
              className="font-mono text-[11px]"
            >
              <Pencil className="size-3" aria-hidden />
              Edit
            </Button>
          )}

          {canWrite && (
            <select
              aria-label={`Status for ${task.taskKey}`}
              value={task.status}
              disabled={busy}
              onChange={(e) => onStatusChange(e.target.value as TaskStatus)}
              className={cn(SELECT_CLASS, "ml-auto")}
            >
              {(Object.keys(STATUS_META) as TaskStatus[]).map((key) => (
                <option key={key} value={key}>
                  {STATUS_META[key].label}
                </option>
              ))}
            </select>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function WorkspaceTasksPanel({
  asPage,
  tasks,
  workspaceRequests,
  runs,
  blueprintTasks,
  gates,
  inspectedId,
  canWrite,
  canApproveGate,
  canStopRuns,
  viewMode,
  onViewModeChange,
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onLoadTaskRuns,
  onInspect,
  onApproveGate,
  onStopRun,
  onStopTask,
}: {
  asPage: boolean;
  tasks: TaskRecord[];
  workspaceRequests: RequestItem[];
  runs: RunRecord[];
  blueprintTasks: BlueprintRunRecord[];
  gates: GateRecord[];
  inspectedId: string | null;
  canWrite: boolean;
  canApproveGate: boolean;
  canStopRuns: boolean;
  viewMode: TaskBoardViewMode;
  onViewModeChange: (mode: TaskBoardViewMode) => void;
  onCreateTask: (body: CreateTaskRequest) => Promise<TaskMutationResult>;
  onUpdateTask: (taskIdOrKey: string, patch: UpdateTaskRequest) => Promise<TaskMutationResult>;
  onDeleteTask: (taskIdOrKey: string, expectedVersion?: number) => Promise<TaskMutationResult>;
  onLoadTaskRuns: (taskId: string) => Promise<RunSummary[]>;
  onInspect: (id: string) => void;
  onApproveGate: (gate: GateRecord) => Promise<boolean>;
  onStopRun: (runId: string) => Promise<boolean>;
  onStopTask: (blueprintRunId: string) => Promise<boolean>;
}) {
  const [showCancelled, setShowCancelled] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [taskRunsById, setTaskRunsById] = useState<Record<string, RunSummary[]>>({});
  const [boardNotice, setBoardNotice] = useState<{
    kind: "conflict" | "error";
    message: string;
  } | null>(null);

  const cancelledCount = useMemo(
    () => tasks.filter((t) => t.status === "cancelled").length,
    [tasks],
  );
  const visibleTasks = useMemo(() => {
    const filtered = showCancelled ? tasks : tasks.filter((t) => t.status !== "cancelled");
    return [...filtered].sort((a, b) => {
      const statusDiff = STATUS_SORT_ORDER[a.status] - STATUS_SORT_ORDER[b.status];
      if (statusDiff !== 0) return statusDiff;
      const priorityDiff = PRIORITY_SORT_ORDER[a.priority] - PRIORITY_SORT_ORDER[b.priority];
      if (priorityDiff !== 0) return priorityDiff;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [tasks, showCancelled]);

  const linkedByTaskId = useMemo(() => {
    const map = new Map<string, LinkedWorkInfo>();
    for (const task of tasks) {
      map.set(
        task.id,
        resolveLinkedWork(
          task,
          workspaceRequests,
          runs,
          blueprintTasks,
          gates,
          taskRunsById[task.id],
        ),
      );
    }
    return map;
  }, [tasks, workspaceRequests, runs, blueprintTasks, gates, taskRunsById]);

  const openTaskDetails = useCallback(
    (task: TaskRecord) => {
      setOpenTaskId(task.id);
      void onLoadTaskRuns(task.id)
        .then((summaries) => {
          setTaskRunsById((current) => ({ ...current, [task.id]: summaries }));
        })
        .catch(() => {
          // Keep whatever the factory detail already provided for linked runs.
        });
    },
    [onLoadTaskRuns],
  );

  const handleCreate = async (values: {
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    tags: string[];
    notes: string;
  }) => {
    setBusyTaskId("__new__");
    setBoardNotice(null);
    const res = await onCreateTask({
      title: values.title,
      ...(values.description ? { description: values.description } : {}),
      status: values.status,
      priority: values.priority,
      tags: values.tags,
      ...(values.notes ? { notes: values.notes } : {}),
    });
    setBusyTaskId(null);
    if (res.ok) {
      setCreating(false);
    } else {
      setBoardNotice({ kind: "error", message: res.error ?? "Could not create task." });
    }
  };

  const handleUpdate = async (
    task: TaskRecord,
    patch: UpdateTaskRequest,
    closeEditor = false,
  ) => {
    setBusyTaskId(task.id);
    setBoardNotice(null);
    const res = await onUpdateTask(task.id, {
      ...patch,
      expectedVersion: task.version,
    });
    setBusyTaskId(null);
    if (res.ok) {
      if (closeEditor) setEditingTaskId(null);
    } else if (res.conflict) {
      setBoardNotice({
        kind: "conflict",
        message: `${task.taskKey} was updated elsewhere${
          res.conflict.currentVersion !== undefined ? ` (now v${res.conflict.currentVersion})` : ""
        }. Reloaded the latest state — review and retry your change.`,
      });
      if (closeEditor) setEditingTaskId(null);
    } else {
      setBoardNotice({ kind: "error", message: res.error ?? "Could not update task." });
    }
  };

  const handleDelete = async (task: TaskRecord) => {
    setBusyTaskId(task.id);
    setBoardNotice(null);
    const res = await onDeleteTask(task.id, task.version);
    setBusyTaskId(null);
    if (res.ok) {
      setEditingTaskId(null);
    } else if (res.conflict) {
      setBoardNotice({
        kind: "conflict",
        message: `${task.taskKey} changed on the server before it could be deleted. Reloaded latest state.`,
      });
      setEditingTaskId(null);
    } else {
      setBoardNotice({ kind: "error", message: res.error ?? "Could not delete task." });
    }
  };

  const editingTask = editingTaskId
    ? tasks.find((t) => t.id === editingTaskId) ?? null
    : null;
  const openTask = openTaskId ? tasks.find((t) => t.id === openTaskId) ?? null : null;

  const renderTaskRow = (task: TaskRecord, showStatusPill: boolean) => {
    const linked = linkedByTaskId.get(task.id)!;
    return (
      <TaskRow
        key={task.id}
        task={task}
        linked={linked}
        canWrite={canWrite}
        showStatusPill={showStatusPill}
        isInspected={Boolean(linked.inspectId && inspectedId === linked.inspectId)}
        onOpen={() => openTaskDetails(task)}
        onEdit={() => {
          setOpenTaskId(null);
          setCreating(false);
          setEditingTaskId(task.id);
        }}
      />
    );
  };

  const cancelledFilter = (
    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none hover:text-foreground">
      <input
        type="checkbox"
        checked={showCancelled}
        onChange={(e) => setShowCancelled(e.target.checked)}
        className="size-3.5 rounded-md accent-signal"
      />
      <span>Cancelled{cancelledCount > 0 ? ` (${cancelledCount})` : ""}</span>
    </label>
  );
  const createButton = canWrite && (
    <Button
      type="button"
      size={asPage ? "lg" : "xs"}
      variant={asPage ? "signal" : "outline"}
      onClick={() => {
        setEditingTaskId(null);
        setCreating(true);
      }}
      className={asPage ? "font-sans text-[13px] font-semibold" : "ml-auto font-mono text-[11px]"}
    >
      <Plus className="size-3" aria-hidden />
      New task
    </Button>
  );

  return (
    <div
      className={cn("flex h-full min-h-0 flex-col", asPage && "px-4 pt-5 sm:px-6 sm:pt-10 lg:pt-16")}
    >
      {asPage ? (
        <>
          <WorkspaceHeading title="Tasks" className="pb-4">
            {createButton}
          </WorkspaceHeading>
          {(cancelledCount > 0 || showCancelled) && <div className="pb-3">{cancelledFilter}</div>}
        </>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-3 py-2 font-mono text-xs">
          <div
            role="group"
            aria-label="Task board layout"
            className="inline-flex rounded-md border border-border bg-background p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === "list"}
              onClick={() => onViewModeChange("list")}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                viewMode === "list"
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <List className="size-3" aria-hidden />
              List
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "kanban"}
              onClick={() => onViewModeChange("kanban")}
              className={cn(
                "inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                viewMode === "kanban"
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Columns3 className="size-3" aria-hidden />
              Kanban
            </button>
          </div>

          {cancelledFilter}
          {createButton}
        </div>
      )}

      {/* Scrollable Board Body */}
      <div
        className={cn(
          "min-h-0 flex-1 space-y-3 overflow-y-auto",
          asPage ? "border-t border-border pb-8" : "p-3",
        )}
      >
        {boardNotice && (
          <div
            role="alert"
            className={cn(
              "flex items-start justify-between gap-2 rounded-md border px-3 py-2 font-mono text-xs",
              boardNotice.kind === "conflict"
                ? "border-status-warn/50 bg-status-warn-surface text-status-warn"
                : "border-status-fail/50 bg-status-fail-surface text-status-fail",
            )}
          >
            <span className="min-w-0 break-words">{boardNotice.message}</span>
            <button
              type="button"
              aria-label="Dismiss board notice"
              onClick={() => setBoardNotice(null)}
              className="shrink-0 hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {creating && (
          <TaskForm
            submitLabel="Create task"
            busy={busyTaskId === "__new__"}
            onSubmit={handleCreate}
            onCancel={() => setCreating(false)}
          />
        )}

        {editingTask && (
          <TaskForm
            key={`${editingTask.id}-v${editingTask.version}`}
            initial={editingTask}
            submitLabel="Save task"
            busy={busyTaskId === editingTask.id}
            onSubmit={async (values) => {
              await handleUpdate(
                editingTask,
                {
                  title: values.title,
                  description: values.description ? values.description : null,
                  status: values.status,
                  priority: values.priority,
                  tags: values.tags,
                  notes: values.notes ? values.notes : null,
                },
                true,
              );
            }}
            onCancel={() => setEditingTaskId(null)}
            onDelete={() => handleDelete(editingTask)}
          />
        )}

        {visibleTasks.length === 0 && !creating ? (
          <div className="rounded-md border border-dashed border-border p-5 text-center font-mono text-xs text-muted-foreground">
            {tasks.length === 0
              ? "No tasks yet. Create one or ask the Factory Manager."
              : "All tasks are cancelled."}
          </div>
        ) : asPage ? (
          <ul aria-label="Task list" className="divide-y divide-border">
            {visibleTasks.map((task) => {
              const { runs, openGate } = linkedByTaskId.get(task.id)!;
              const needsYou = task.status === "needs_you" || !!openGate;
              const status = needsYou ? "Needs you" : STATUS_META[task.status].label;
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    onClick={() => openTaskDetails(task)}
                    className="flex w-full items-center gap-2 py-4 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal focus-visible:ring-inset sm:gap-4 sm:py-5"
                  >
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {task.taskKey}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 font-medium break-words sm:text-[15px]">
                        {task.title}
                      </span>
                      <span className="mt-1 block text-xs text-muted-foreground">
                        {describeLinkedRuns(runs)}
                      </span>
                    </span>
                    <span
                      className={cn(
                        "shrink-0 text-xs font-medium",
                        needsYou
                          ? "text-status-warn"
                          : task.status === "done"
                            ? "text-status-ok"
                            : "text-muted-foreground",
                      )}
                    >
                      {status}
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : viewMode === "kanban" ? (
          <div className="space-y-3">
            <div role="region" aria-label="Kanban task board" className="space-y-3">
              {KANBAN_COLUMNS.map((col) => {
                const colTasks = visibleTasks.filter((t) => col.statuses.includes(t.status));
                const hasNeedsYou = colTasks.some((t) => t.status === "needs_you");
                return (
                  <section
                    key={col.id}
                    aria-label={col.title}
                    className={cn(
                      "min-w-0 overflow-hidden rounded-md border bg-muted/25",
                      col.signal && hasNeedsYou ? "border-signal/60" : "border-border",
                    )}
                  >
                    <header className="flex items-center justify-between border-b border-border px-2.5 py-1.5 font-mono text-[11px] tracking-wider uppercase">
                      <span
                        className={cn(
                          col.signal && hasNeedsYou
                            ? "font-semibold text-signal-text"
                            : "text-foreground",
                        )}
                      >
                        {col.title}
                      </span>
                      <span className="text-muted-foreground tabular-nums">{colTasks.length}</span>
                    </header>
                    {colTasks.length === 0 ? (
                      <p className="px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground/70">
                        Empty
                      </p>
                    ) : (
                      <ul className="space-y-1 p-1.5">
                        {colTasks.map((task) => (
                          <li key={task.id}>
                            {renderTaskRow(task, col.statuses.length > 1)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>

            {showCancelled && cancelledCount > 0 && (
              <section
                aria-label="Cancelled tasks"
                className="overflow-hidden rounded-md border border-border bg-muted/20"
              >
                <h3 className="border-b border-border px-2.5 py-1.5 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                  Cancelled ({cancelledCount})
                </h3>
                <ul className="space-y-1 p-1.5">
                  {visibleTasks
                    .filter((t) => t.status === "cancelled")
                    .map((task) => (
                      <li key={task.id}>{renderTaskRow(task, true)}</li>
                    ))}
                </ul>
              </section>
            )}
          </div>
        ) : (
          <div role="region" aria-label="Task list" className="space-y-2">
            {visibleTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                linked={linkedByTaskId.get(task.id)!}
                inspectedId={inspectedId}
                canWrite={canWrite}
                canApproveGate={canApproveGate}
                canStopRuns={canStopRuns}
                showStatusPill
                busy={busyTaskId === task.id}
                onStatusChange={(nextStatus) => void handleUpdate(task, { status: nextStatus })}
                onEdit={() => {
                  setCreating(false);
                  setEditingTaskId(task.id);
                }}
                onOpen={() => openTaskDetails(task)}
                onInspect={onInspect}
                onApproveGate={(gate) => void onApproveGate(gate)}
                onStopRun={(runId) => void onStopRun(runId)}
                onStopTask={(blueprintRunId) => void onStopTask(blueprintRunId)}
              />
            ))}
          </div>
        )}
      </div>

      {openTask && (
        <TaskDetailDialog
          task={openTask}
          linked={linkedByTaskId.get(openTask.id)!}
          canWrite={canWrite}
          canApproveGate={canApproveGate}
          canStopRuns={canStopRuns}
          busy={busyTaskId === openTask.id}
          onClose={() => setOpenTaskId(null)}
          onEdit={() => {
            setOpenTaskId(null);
            setCreating(false);
            setEditingTaskId(openTask.id);
          }}
          onInspect={onInspect}
          onStatusChange={(nextStatus) => void handleUpdate(openTask, { status: nextStatus })}
          onApproveGate={(gate) => void onApproveGate(gate)}
          onStopRun={(runId) => void onStopRun(runId)}
          onStopTask={(blueprintRunId) => void onStopTask(blueprintRunId)}
        />
      )}
    </div>
  );
}
