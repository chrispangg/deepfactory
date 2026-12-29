import {
  Check,
  CircleAlert,
  CircleDot,
  CircleX,
  Clock,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Square,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { StageTrack } from "@/components/stage-track";
import { Button } from "@/components/ui/button";
import { chatRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestItem, type RequestState } from "@/lib/requests";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";

const STATE_ICONS: Record<RequestState, { icon: typeof Check; className: string; label: string }> = {
  approval: { icon: CircleDot, className: "text-signal-text", label: "Needs approval" },
  stalled: { icon: CircleAlert, className: "text-status-warn", label: "Stalled" },
  failed: { icon: CircleX, className: "text-status-fail", label: "Failed" },
  pr: { icon: GitPullRequest, className: "text-status-ok", label: "PR ready" },
  working: {
    icon: Loader2,
    className: "text-foreground motion-safe:animate-spin",
    label: "Working",
  },
  stopping: {
    icon: Loader2,
    className: "text-muted-foreground motion-safe:animate-spin",
    label: "Stopping",
  },
  queued: { icon: Clock, className: "text-muted-foreground", label: "Queued" },
  stopped: { icon: Square, className: "text-muted-foreground", label: "Stopped" },
  done: { icon: Check, className: "text-status-ok", label: "Done" },
};

function isActiveState(state: RequestState): boolean {
  return state === "working" || state === "queued" || state === "stopping" || state === "stalled";
}

function isNeedsYouState(state: RequestState): boolean {
  return state === "approval" || state === "failed" || state === "stalled";
}

function RunCard({
  item,
  isInspected,
  isSampleMode,
  nowMs,
  canWrite,
  onInspect,
  onStop,
}: {
  item: RequestItem;
  isInspected: boolean;
  isSampleMode: boolean;
  nowMs: number;
  canWrite: boolean;
  onInspect: (id: string) => void;
  onStop: (item: RequestItem) => void;
}) {
  const { icon: Icon, className, label } = STATE_ICONS[item.state];
  const isWaiting = item.state === "approval";
  const canStop =
    canWrite && (item.state === "working" || item.state === "queued" || item.state === "approval");

  return (
    <li
      className={cn(
        "space-y-2 rounded-[2px] border bg-card p-3 transition-colors",
        isWaiting
          ? "border-signal/60 border-l-2 border-l-signal bg-signal-surface"
          : isInspected
            ? "border-foreground"
            : "border-border",
      )}
    >
      <div className="flex items-start gap-2">
        <Icon className={cn("mt-0.5 size-3.5 shrink-0", className)} aria-hidden />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => onInspect(item.id)}
            className="block w-full text-left font-sans text-[13px] font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:underline"
          >
            <span className="line-clamp-2 break-words">{item.title}</span>
          </button>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              {item.taskId && <Workflow className="size-3" aria-hidden />}
              {item.taskId ? "Blueprint" : "Worker"}
            </span>
            <span>{item.id}</span>
            <span className={cn("uppercase", isWaiting ? "text-signal-text font-medium" : undefined)}>
              {label}
            </span>
            {!isSampleMode && (
              <span className="tabular-nums">{formatAge(item.since, nowMs)}</span>
            )}
          </div>
        </div>
      </div>

      {item.stages && item.stages.length > 0 && (
        <div className="pl-5">
          <StageTrack steps={item.stages} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pl-5">
        <Button
          type="button"
          size="xs"
          variant={isInspected ? "default" : "outline"}
          className="font-mono text-[11px]"
          onClick={() => onInspect(item.id)}
        >
          {isInspected ? "Inspecting" : "Inspect"}
        </Button>

        {canStop && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="font-mono text-[11px] text-muted-foreground hover:text-status-fail"
            onClick={() => onStop(item)}
          >
            Stop
          </Button>
        )}

        {item.pr && (
          <Button asChild size="xs" variant="outline" className="font-mono text-[11px]">
            <a href={item.pr.url} target="_blank" rel="noreferrer">
              <GitPullRequest className="size-3 text-status-ok" aria-hidden />
              {item.pr.number ? `PR #${item.pr.number}` : "PR"}
            </a>
          </Button>
        )}

        <Button
          asChild
          size="xs"
          variant="ghost"
          className="ml-auto font-mono text-[11px] text-muted-foreground"
        >
          <Link href={chatRoute(item.id)} title="Open full chat">
            Open
            <ExternalLink className="size-3" aria-hidden />
          </Link>
        </Button>
      </div>
    </li>
  );
}

function RunGroup({
  title,
  count,
  signal = false,
  children,
}: {
  title: string;
  count: number;
  signal?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3
        className={cn(
          "font-mono text-[11px] tracking-wider uppercase",
          signal ? "font-semibold text-signal-text" : "text-muted-foreground",
        )}
      >
        {title}
        <span className="ml-1.5 text-muted-foreground tabular-nums">{count}</span>
      </h3>
      <ul className="space-y-2">{children}</ul>
    </section>
  );
}

export function WorkspaceRunsPanel({
  items,
  inspectedId,
  isSampleMode,
  canWrite,
  onInspect,
  onStop,
}: {
  items: RequestItem[];
  inspectedId: string | null;
  isSampleMode: boolean;
  canWrite: boolean;
  onInspect: (id: string) => void;
  onStop: (item: RequestItem) => void;
}) {
  const nowMs = useLiveClock(!isSampleMode, 30_000);

  const needsYou = items.filter((item) => isNeedsYouState(item.state));
  const working = items.filter((item) => !isNeedsYouState(item.state) && isActiveState(item.state));
  const done = items.filter((item) => !isNeedsYouState(item.state) && !isActiveState(item.state));

  if (items.length === 0) {
    return (
      <div className="p-4">
        <div className="rounded-[2px] border border-dashed border-border p-4 font-mono text-xs text-muted-foreground">
          No worker or Blueprint runs in this workspace yet. Send a message to the Factory Manager to dispatch background work, or move an existing run here from its chat page.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 p-4">
      {needsYou.length > 0 && (
        <RunGroup title="Needs you" count={needsYou.length} signal>
          {needsYou.map((item) => (
            <RunCard
              key={item.id}
              item={item}
              isInspected={inspectedId === item.id}
              isSampleMode={isSampleMode}
              nowMs={nowMs}
              canWrite={canWrite}
              onInspect={onInspect}
              onStop={onStop}
            />
          ))}
        </RunGroup>
      )}
      {working.length > 0 && (
        <RunGroup title="Working" count={working.length}>
          {working.map((item) => (
            <RunCard
              key={item.id}
              item={item}
              isInspected={inspectedId === item.id}
              isSampleMode={isSampleMode}
              nowMs={nowMs}
              canWrite={canWrite}
              onInspect={onInspect}
              onStop={onStop}
            />
          ))}
        </RunGroup>
      )}
      {done.length > 0 && (
        <RunGroup title="Done" count={done.length}>
          {done.map((item) => (
            <RunCard
              key={item.id}
              item={item}
              isInspected={inspectedId === item.id}
              isSampleMode={isSampleMode}
              nowMs={nowMs}
              canWrite={canWrite}
              onInspect={onInspect}
              onStop={onStop}
            />
          ))}
        </RunGroup>
      )}
    </div>
  );
}
