import {
  Check,
  ChevronRight,
  CircleDot,
  CircleX,
  Clock,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Square,
  Sparkles,
  Workflow,
  Wrench,
} from "lucide-react";
import { memo } from "react";
import { Markdown } from "@/components/markdown";
import { MessageSpeaker } from "@/components/message-speaker";
import { useWorkspaceView } from "@/components/workspace-view";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  GateRecord,
  RunRecord,
  BlueprintRunRecord,
  FactoryMessageRecord,
  FactoryRecord,
  FactoryToolCallSummary,
} from "@/types/api";
import type { PendingWorkspaceMessage } from "../hooks/use-factory-manager-workspace";

interface ParsedToolTarget {
  kind: "run" | "task" | "other";
  id?: string;
  label: string;
  subtitle?: string;
}

const TOOL_LABELS: Record<string, string> = {
  spawn_worker_run: "Agent Run",
  start_blueprint_run: "Blueprint Run",
  start_blueprint_task: "Blueprint Run",
  message_worker_run: "Steered Agent Run",
  stop_worker_run: "Stopped Agent Run",
  stop_blueprint_run: "Stopped Blueprint Run",
  stop_blueprint_task: "Stopped Blueprint Run",
  list_factory_runs: "Checked factory runs",
  list_workspace_runs: "Checked factory runs",
  get_worker_status: "Checked worker status",
};

function parseJsonRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseToolTarget(toolCall: FactoryToolCallSummary): ParsedToolTarget {
  const result = parseJsonRecord(toolCall.resultSummary);
  const args = toolCall.arguments ?? {};
  const label = TOOL_LABELS[toolCall.name] ?? toolCall.name;

  if (result?.run && typeof result.run === "object") {
    const run = result.run as Record<string, unknown>;
    const id = typeof run.id === "string" ? run.id : undefined;
    const title =
      typeof run.title === "string"
        ? run.title
        : typeof args.title === "string"
          ? args.title
          : typeof args.prompt === "string"
            ? args.prompt
            : undefined;
    return { kind: "run", id, label, subtitle: title };
  }

  if (result?.task && typeof result.task === "object") {
    const task = result.task as Record<string, unknown>;
    const id = typeof task.id === "string" ? task.id : undefined;
    const prompt =
      typeof task.prompt === "string"
        ? task.prompt
        : typeof args.prompt === "string"
          ? args.prompt
          : undefined;
    return { kind: "task", id, label, subtitle: prompt };
  }

  if (typeof args.runId === "string") {
    return {
      kind: "run",
      id: args.runId,
      label,
      subtitle: typeof args.message === "string" ? args.message : undefined,
    };
  }
  if (typeof args.blueprintRunId === "string") {
    return { kind: "task", id: args.blueprintRunId, label };
  }

  return { kind: "other", label };
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function ActivityCard({
  toolCall,
  runs,
  tasks,
  gates,
  inspectedId,
  onInspect,
}: {
  toolCall: FactoryToolCallSummary;
  runs: RunRecord[];
  tasks: BlueprintRunRecord[];
  gates: GateRecord[];
  inspectedId: string | null;
  onInspect: (id: string) => void;
}) {
  const target = parseToolTarget(toolCall);
  const run = target.kind === "run" && target.id ? runs.find((r) => r.id === target.id) : undefined;
  const task = target.kind === "task" && target.id ? tasks.find((t) => t.id === target.id) : undefined;
  const targetGates =
    target.id !== undefined
      ? gates.filter((g) => g.blueprintRunId === target.id || g.runId === target.id)
      : [];
  const isWaitingGate = targetGates.length > 0 || task?.status === "waiting_on_gate";
  const isInspectable = Boolean(target.id && (target.kind === "run" || target.kind === "task"));
  const isInspected = Boolean(target.id && inspectedId === target.id);

  const liveStatus = isWaitingGate
    ? "Needs approval"
    : run
      ? run.status
      : task
        ? task.status
        : toolCall.ok === false
          ? "error"
          : "done";

  const statusTone = (() => {
    if (isWaitingGate) return { icon: CircleDot, className: "text-signal-text", label: "Needs you" };
    if (liveStatus === "running" || liveStatus === "cancelling") {
      return {
        icon: Loader2,
        className: "text-status-warn motion-safe:animate-spin",
        label: liveStatus === "cancelling" ? "Stopping" : "Working",
      };
    }
    if (liveStatus === "queued") {
      return { icon: Clock, className: "text-muted-foreground", label: "Queued" };
    }
    if (liveStatus === "succeeded" || liveStatus === "completed" || liveStatus === "done") {
      return { icon: Check, className: "text-status-ok", label: "Done" };
    }
    if (liveStatus === "failed" || liveStatus === "error") {
      return { icon: CircleX, className: "text-status-fail", label: "Failed" };
    }
    if (liveStatus === "cancelled") {
      return { icon: Square, className: "text-muted-foreground", label: "Stopped" };
    }
    return { icon: Wrench, className: "text-muted-foreground", label: liveStatus };
  })();

  const StatusIcon = statusTone.icon;
  const title =
    run?.title ??
    task?.prompt ??
    target.subtitle ??
    (target.id ? `${target.label} ${target.id}` : target.label);
  const prUrl = run?.gitOutcome?.prUrl;
  const prNumber = run?.gitOutcome?.prNumber;

  return (
    <div
      className={cn(
        "rounded-md border bg-card transition-colors",
        isWaitingGate
          ? "border-signal/60 border-l-2 border-l-signal bg-signal-surface"
          : isInspected
            ? "border-foreground"
            : "border-border",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-3 py-2">
        <StatusIcon className={cn("size-3.5 shrink-0", statusTone.className)} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px]">
            <span className="inline-flex items-center gap-1 font-medium text-foreground">
              {target.kind === "task" && (
                <Workflow className="size-3 text-muted-foreground" aria-hidden />
              )}
              {target.label}
            </span>
            {target.id && <span className="text-muted-foreground">{target.id}</span>}
            <span className={cn("uppercase", statusTone.className)}>{statusTone.label}</span>
          </div>
          <p className="mt-0.5 truncate font-sans text-xs text-muted-foreground" title={title}>
            {title}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {prUrl && (
            <Button asChild size="xs" variant="outline" className="font-mono text-[11px]">
              <a href={prUrl} target="_blank" rel="noreferrer">
                <GitPullRequest className="size-3 text-status-ok" aria-hidden />
                {prNumber ? `PR #${prNumber}` : "PR"}
                <ExternalLink className="size-2.5" aria-hidden />
              </a>
            </Button>
          )}
          {isInspectable && target.id && (
            <Button
              type="button"
              size="xs"
              variant={isInspected ? "default" : "outline"}
              className="font-mono text-[11px]"
              onClick={() => onInspect(target.id!)}
            >
              {isInspected ? "Inspecting" : "Inspect"}
            </Button>
          )}
        </div>
      </div>

      {toolCall.error && (
        <p className="border-t border-border px-3 py-1.5 font-mono text-[11px] text-status-fail">
          {toolCall.error}
        </p>
      )}

      {(toolCall.arguments || toolCall.resultSummary) && (
        <details className="group/tool border-t border-border">
          <summary className="flex cursor-pointer list-none items-center gap-1 px-3 py-1 font-mono text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal [&::-webkit-details-marker]:hidden">
            <ChevronRight
              className="size-3 transition-transform group-open/tool:rotate-90"
              aria-hidden
            />
            Tool payload
          </summary>
          <div className="space-y-2 border-t border-border bg-muted/60 px-3 py-2 font-mono text-[11px]">
            {toolCall.arguments && Object.keys(toolCall.arguments).length > 0 && (
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                {JSON.stringify(toolCall.arguments, null, 2)}
              </pre>
            )}
            {toolCall.resultSummary && (
              <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                {toolCall.resultSummary}
              </pre>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

function ToolActivityFold({
  toolCalls,
  runs,
  tasks,
  gates,
  inspectedId,
  onInspect,
}: {
  toolCalls: FactoryToolCallSummary[];
  runs: RunRecord[];
  tasks: BlueprintRunRecord[];
  gates: GateRecord[];
  inspectedId: string | null;
  onInspect: (id: string) => void;
}) {
  const count = toolCalls.length;
  return (
    <details className="group/fold">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded-md font-mono text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3.5 shrink-0 transition-transform group-open/fold:rotate-90"
          aria-hidden
        />
        <span className="min-w-0 truncate py-0.5">
          {count === 1 ? "Worked through 1 action" : `Worked through ${count} actions`}
        </span>
      </summary>
      <div className="mt-2 space-y-2" aria-label="Coordinator activity">
        {toolCalls.map((toolCall, tcIndex) => (
          <ActivityCard
            key={toolCall.id ?? `tool-${tcIndex}`}
            toolCall={toolCall}
            runs={runs}
            tasks={tasks}
            gates={gates}
            inspectedId={inspectedId}
            onInspect={onInspect}
          />
        ))}
      </div>
    </details>
  );
}

const STARTER_PROMPTS = [
  { label: "Check factory status", prompt: "Show factory status" },
  {
    label: "Spawn background worker",
    prompt: "Implement unit tests for webhook retries in a background worker",
  },
  {
    label: "Start Blueprint run",
    prompt: "blueprint: Add a database schema migration for order currency",
  },
];

export const WorkspaceMessageList = memo(function WorkspaceMessageList({
  workspace,
  messages,
  pendingMessages,
  runs,
  tasks,
  gates,
  inspectedId,
  isCoordinatorWorking,
  canWrite,
  onInspect,
  onQuickPrompt,
}: {
  workspace: FactoryRecord;
  messages: FactoryMessageRecord[];
  pendingMessages: PendingWorkspaceMessage[];
  runs: RunRecord[];
  tasks: BlueprintRunRecord[];
  gates: GateRecord[];
  inspectedId: string | null;
  isCoordinatorWorking: boolean;
  canWrite: boolean;
  onInspect: (id: string) => void;
  onQuickPrompt: (prompt: string) => void;
}) {
  const { simple } = useWorkspaceView();
  const isEmpty = messages.length === 0 && pendingMessages.length === 0;

  return (
    <div className="mx-auto max-w-[44rem] space-y-6 px-4 py-6">
      {isEmpty && (
        <section
          aria-label="Factory overview"
          className="space-y-4 rounded-md border border-border bg-card p-5"
        >
          <div className="space-y-1.5">
            <p className="font-mono text-[11px] tracking-wider text-signal-text uppercase">
              Factory Manager
            </p>
            <h2 className="font-display text-[28px] text-foreground">{workspace.name}</h2>
            <p className="text-sm text-muted-foreground">
              {workspace.goal ||
                "Message the Factory Manager anytime. Independent Agent Runs and Blueprint Runs execute asynchronously in the background while chat stays ready."}
            </p>
          </div>

          {workspace.instructions && (
            <div className="border-t border-border pt-3">
              <p className="mb-1 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                Standing instructions
              </p>
              <p className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-foreground">
                {workspace.instructions}
              </p>
            </div>
          )}

          {canWrite && workspace.status !== "archived" && (
            <div className="border-t border-border pt-3">
              <p className="mb-2 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                Quick prompts
              </p>
              <div className="flex flex-wrap gap-2">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => onQuickPrompt(item.prompt)}
                    className="rounded-md border border-border bg-background px-2.5 py-1.5 text-left font-mono text-xs text-foreground transition-colors hover:border-signal hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal focus-visible:outline-none"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {messages.map((message, index) => {
        if (message.role === "user") {
          if (simple) {
            return (
              <article key={message.id} className="space-y-2">
                <MessageSpeaker name="You" kind="user" at={message.createdAt} />
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.content}</p>
              </article>
            );
          }
          return (
            <div key={message.id} className="flex flex-col items-end gap-1">
              <h3 className="sr-only">You said</h3>
              <p className="max-w-[85%] rounded-md border border-border bg-secondary px-3.5 py-2 font-sans text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                {message.content}
              </p>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {formatMessageTime(message.createdAt)}
              </span>
            </div>
          );
        }

        if (message.role === "system") {
          return (
            <div
              key={message.id}
              className="border-l-2 border-border-strong pl-3 font-mono text-xs text-muted-foreground"
            >
              {message.content}
            </div>
          );
        }

        const prevMessage = index > 0 ? messages[index - 1] : undefined;
        const isBackgroundWake =
          (message.triggerEventIds && message.triggerEventIds.length > 1) ||
          message.content.startsWith("Update from factory background work:") ||
          // Older seeded/stored messages used the pre-rename prefix.
          message.content.startsWith("Update from workspace background work:") ||
          (Boolean(message.triggerEventIds?.length) && prevMessage?.role !== "user");

        return (
          <article key={message.id} className={simple ? "space-y-2" : "space-y-3"}>
            {simple ? (
              <MessageSpeaker
                kind="manager"
                name="Factory Manager"
                at={message.createdAt}
                note={isBackgroundWake ? "Update" : undefined}
              />
            ) : (
              <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1 font-medium text-foreground uppercase">
                  <Sparkles className="size-3 text-signal-text" aria-hidden />
                  Factory Manager
                </span>
                {isBackgroundWake && (
                  <span className="rounded-md border border-border bg-secondary px-1.5 py-0.5 text-[10px] tracking-wider text-foreground uppercase">
                    Wake update
                  </span>
                )}
                <span className="tabular-nums">{formatMessageTime(message.createdAt)}</span>
              </div>
            )}

            {message.toolCalls && message.toolCalls.length > 0 && (
              <ToolActivityFold
                toolCalls={message.toolCalls}
                runs={runs}
                tasks={tasks}
                gates={gates}
                inspectedId={inspectedId}
                onInspect={onInspect}
              />
            )}

            {message.content && <Markdown text={message.content} />}
          </article>
        );
      })}

      {pendingMessages.map((pending) => (
        <div key={pending.tempId} className="flex flex-col items-end gap-1">
          <p className="max-w-[85%] rounded-md border border-dashed border-border bg-transparent px-3.5 py-2 font-sans text-sm whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
            {pending.content}
          </p>
          <span className="font-mono text-[11px] text-muted-foreground">Sending...</span>
        </div>
      ))}

      {isCoordinatorWorking && (
        <p
          role="status"
          aria-live="polite"
          className="flex items-center gap-2 font-mono text-xs text-foreground"
        >
          <Loader2
            className="size-3.5 shrink-0 text-signal-text motion-safe:animate-spin"
            aria-hidden
          />
          <span className="df-shimmer min-w-0">Factory Manager is working...</span>
        </p>
      )}
    </div>
  );
});
