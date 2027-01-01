import {
  ArchiveRestore,
  Check,
  CheckCheck,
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
import { useMemo, useState } from "react";
import { StageTrack } from "@/components/stage-track";
import { Button } from "@/components/ui/button";
import { chatRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestItem, type RequestState } from "@/lib/requests";
import { partitionSettled } from "@/lib/settled-requests";
import { useLiveClock } from "@/lib/use-live-clock";
import { useSettledRequests, useShowSettled } from "@/lib/use-settled-requests";
import { useSwipeAction } from "@/lib/use-swipe-action";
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
  isSettled = false,
  onSettle,
  onUnsettle,
}: {
  item: RequestItem;
  isInspected: boolean;
  isSampleMode: boolean;
  nowMs: number;
  canWrite: boolean;
  onInspect: (id: string) => void;
  onStop: (item: RequestItem) => void;
  isSettled?: boolean;
  onSettle?: () => void;
  onUnsettle?: () => void;
}) {
  const { icon: Icon, className, label } = STATE_ICONS[item.state];
  const isWaiting = item.state === "approval";
  const canStop =
    canWrite && (item.state === "working" || item.state === "queued" || item.state === "approval");
  const settleAction = isSettled ? onUnsettle : onSettle;
  const settleLabel = isSettled ? "Un-settle" : "Settle";
  const armedLabel = isSettled ? "Release to un-settle" : "Release to settle";
  const { offset, dragging, ready, handlers } = useSwipeAction({
    disabled: !settleAction,
    onAction: () => settleAction?.(),
  });

  return (
    <li
      className={cn(
        "relative overflow-hidden rounded-md border transition-colors",
        isWaiting
          ? "border-signal/60 border-l-2 border-l-signal"
          : isInspected
            ? "border-foreground"
            : "border-border",
      )}
    >
      {settleAction && offset !== 0 && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center justify-between px-3 font-mono text-[11px] font-medium",
            ready
              ? isSettled
                ? "bg-secondary text-foreground"
                : "bg-signal-surface text-signal-text"
              : "bg-muted text-muted-foreground",
          )}
        >
          <span
            className={cn(
              "inline-flex items-center gap-1.5",
              offset >= 0 ? "opacity-100" : "opacity-0",
            )}
          >
            {isSettled ? (
              <ArchiveRestore className="size-3.5" aria-hidden />
            ) : (
              <CheckCheck className="size-3.5" aria-hidden />
            )}
            {ready && offset > 0 ? armedLabel : settleLabel}
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1.5",
              offset < 0 ? "opacity-100" : "opacity-0",
            )}
          >
            {ready && offset < 0 ? armedLabel : settleLabel}
            {isSettled ? (
              <ArchiveRestore className="size-3.5" aria-hidden />
            ) : (
              <CheckCheck className="size-3.5" aria-hidden />
            )}
          </span>
        </div>
      )}
      <div
        {...handlers}
        style={offset ? { transform: `translateX(${offset}px)` } : undefined}
        className={cn(
          "relative space-y-2 touch-pan-y bg-card p-3",
          isWaiting && "bg-signal-surface",
          isSettled && "bg-muted",
          dragging
            ? "select-none"
            : "motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none",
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
              {item.blueprintRunId && <Workflow className="size-3" aria-hidden />}
              {item.blueprintRunId ? "Blueprint Run" : "Agent run"}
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

        {settleAction && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`${settleLabel}: ${item.title}`}
            title={settleLabel}
            onClick={settleAction}
            className="ml-auto font-mono text-[11px] text-muted-foreground"
          >
            {isSettled ? (
              <ArchiveRestore className="size-3" aria-hidden />
            ) : (
              <CheckCheck className="size-3" aria-hidden />
            )}
            {settleLabel}
          </Button>
        )}

        <Button
          asChild
          size="xs"
          variant="ghost"
          className={cn(
            "font-mono text-[11px] text-muted-foreground",
            !settleAction && "ml-auto",
          )}
        >
          <Link href={chatRoute(item.id)} title="Open full chat">
            Open
            <ExternalLink className="size-3" aria-hidden />
          </Link>
        </Button>
      </div>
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
  const { state: settledState, settle, unsettle } = useSettledRequests(isSampleMode);
  const [showSettled, setShowSettled] = useShowSettled();
  const [settledNotice, setSettledNotice] = useState<RequestItem | null>(null);
  const { active, settled } = useMemo(
    () => partitionSettled(items, settledState),
    [items, settledState],
  );

  const needsYou = active.filter((item) => isNeedsYouState(item.state));
  const working = active.filter((item) => !isNeedsYouState(item.state) && isActiveState(item.state));
  const done = active.filter((item) => !isNeedsYouState(item.state) && !isActiveState(item.state));

  if (items.length === 0) {
    return (
      <div className="p-4">
        <div className="rounded-md border border-dashed border-border p-4 font-mono text-xs text-muted-foreground">
          No Agent or Blueprint Runs in this factory yet. Send a message to the Factory Manager to dispatch background work, or move an existing run here from its chat page.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 p-4">
      {settledNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-xs text-muted-foreground"
        >
          <span className="min-w-0 truncate">Settled “{settledNotice.title}”.</span>
          <button
            type="button"
            onClick={() => {
              unsettle(settledNotice.id);
              setSettledNotice(null);
            }}
            className="shrink-0 font-medium text-foreground underline underline-offset-4 outline-none hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal"
          >
            Undo
          </button>
        </div>
      )}
      {settled.length > 0 && (
        <div className="flex justify-end">
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-pressed={showSettled}
            onClick={() => setShowSettled(!showSettled)}
            className="font-mono text-[11px] text-muted-foreground"
          >
            <ArchiveRestore className="size-3" aria-hidden />
            {showSettled ? "Hide settled" : "Show settled"}
            <span className="tabular-nums">({settled.length})</span>
          </Button>
        </div>
      )}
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
              onSettle={() => {
                settle(item);
                setSettledNotice(item);
              }}
            />
          ))}
        </RunGroup>
      )}
      {showSettled && settled.length > 0 && (
        <RunGroup title="Settled" count={settled.length}>
          {settled.map((item) => (
            <RunCard
              key={item.id}
              item={item}
              isInspected={inspectedId === item.id}
              isSampleMode={isSampleMode}
              nowMs={nowMs}
              canWrite={canWrite}
              onInspect={onInspect}
              onStop={onStop}
              isSettled
              onUnsettle={() => {
                unsettle(item.id);
                setSettledNotice(null);
              }}
            />
          ))}
        </RunGroup>
      )}
      {needsYou.length + working.length + done.length === 0 &&
        !showSettled &&
        settled.length > 0 && (
          <p className="rounded-md border border-dashed border-border p-4 font-mono text-xs text-muted-foreground">
            All factory requests are settled. Show settled to view them.
          </p>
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
              onSettle={() => {
                settle(item);
                setSettledNotice(item);
              }}
            />
          ))}
        </RunGroup>
      )}
    </div>
  );
}
