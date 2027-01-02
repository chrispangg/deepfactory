import {
  ArchiveRestore,
  BookOpen,
  CheckCheck,
  FolderKanban,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { BrandMark } from "@/components/brand-mark";
import { ResizeHandle } from "@/components/resize-handle";
import { ThemeToggle } from "@/components/theme-toggle";
import { useWorkspaceView, WorkspaceViewMenu } from "@/components/workspace-view";
import { browserStorage } from "@/lib/browser-storage";
import { Button } from "@/components/ui/button";
import { chatRoute, managerRoute, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";
import { describeSubAgents, groupRequests, type RequestItem } from "@/lib/requests";
import { partitionPinned } from "@/lib/pinned-requests";
import { partitionSettled } from "@/lib/settled-requests";
import { countCurrent, describeStep } from "@/lib/stages";
import { usePinnedRequests } from "@/lib/use-pinned-requests";
import { useSettledRequests, useShowSettled } from "@/lib/use-settled-requests";
import { useSwipeAction } from "@/lib/use-swipe-action";
import { cn } from "@/lib/utils";
import type { FactorySummaryItem } from "@/types/api";
import { useOpenedRequests } from "../hooks/use-opened-requests";
import { REQUEST_ICONS } from "./request-row";

const RECENT_DONE = 15;
const SIDEBAR_WIDTH_KEY = "deepfactory:sidebar-width";
const DEFAULT_SIDEBAR_WIDTH = 240;
const MIN_SIDEBAR_WIDTH = 216;
const MAX_SIDEBAR_WIDTH = 420;
const LINK_CLASS =
  "flex h-8 items-center gap-2.5 rounded-md border-l-2 border-transparent px-2 text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal";

/** Where the work is, for what is still going on or waiting for someone. */
function describeProgress(request: RequestItem): string {
  const { state, currentStages, subAgents, pr } = request;
  if (request.isOpeningPr) return "Opening the PR";
  if (state === "stalled") return "Stopped responding";
  if (state === "pr" && pr?.number) return `PR #${pr.number}`;
  if (state === "working" && subAgents?.active.length) return describeSubAgents(subAgents);
  const [stage] = currentStages;
  const [most] = countCurrent(currentStages);
  if (most && most.count > 1) return most.text;
  return stage ? [stage.label, describeStep(stage)].filter(Boolean).join(", ") : "";
}

function Group({
  title,
  count,
  signal = false,
  children,
}: {
  title: string;
  count?: number;
  signal?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id}>
      <p
        id={id}
        className={cn(
          "px-2 pb-1 font-mono text-[11px] tracking-wider uppercase",
          signal ? "text-signal-text" : "text-muted-foreground",
        )}
      >
        {title}
        {count !== undefined && (
          <span className="ml-1.5 text-muted-foreground tabular-nums">{count}</span>
        )}
      </p>
      <div>{children}</div>
    </div>
  );
}

function SidebarRequestItem({
  request,
  currentId,
  showProgress,
  isSettled = false,
  isPinned = false,
  onSettle,
  onUnsettle,
  onTogglePin,
}: {
  request: RequestItem;
  currentId: string | null;
  showProgress: boolean;
  isSettled?: boolean;
  isPinned?: boolean;
  onSettle?: () => void;
  onUnsettle?: () => void;
  onTogglePin?: () => void;
}) {
  const progress = showProgress ? describeProgress(request) : "";
  const { icon: Icon, className } = REQUEST_ICONS[request.state];
  const isCurrent =
    currentId !== null && (request.id === currentId || request.runIds.includes(currentId));
  const settleAction = isSettled ? onUnsettle : onSettle;
  const settleLabel = isSettled ? "Un-settle" : "Settle";
  const armedLabel = isSettled ? "Release to un-settle" : "Release to settle";
  const pinLabel = isPinned ? "Unpin" : "Pin";
  const armedPinLabel = isPinned ? "Release to unpin" : "Release to pin";
  const { offset, dragging, ready, handlers } = useSwipeAction({
    disabled: !settleAction && !onTogglePin,
    onSwipeLeft: settleAction,
    onSwipeRight: onTogglePin,
  });

  return (
    <div className="relative overflow-hidden rounded-md">
      {offset !== 0 && (offset < 0 ? settleAction : onTogglePin) && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center rounded-md px-2 font-mono text-[10px] font-medium",
            offset < 0 ? "justify-end" : "justify-start",
            ready
              ? offset < 0
                ? isSettled
                  ? "bg-secondary text-foreground"
                  : "bg-signal-surface text-signal-text"
                : "bg-secondary text-foreground"
              : "bg-muted text-muted-foreground",
          )}
        >
          {offset < 0 ? (
            <span className="inline-flex items-center gap-1">
              {ready ? armedLabel : settleLabel}
              {isSettled ? (
                <ArchiveRestore className="size-3" aria-hidden />
              ) : (
                <CheckCheck className="size-3" aria-hidden />
              )}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              {isPinned ? (
                <PinOff className="size-3" aria-hidden />
              ) : (
                <Pin className="size-3" aria-hidden />
              )}
              {ready ? armedPinLabel : pinLabel}
            </span>
          )}
        </div>
      )}
      <div
        {...handlers}
        style={offset ? { transform: `translateX(${offset}px)` } : undefined}
        className={cn(
          "relative flex touch-pan-y items-center gap-0.5 bg-background",
          isSettled && "bg-muted",
          isPinned && !isSettled && "bg-secondary/40",
          dragging
            ? "select-none"
            : "motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none",
        )}
      >
        <Link
          href={chatRoute(request.id)}
          title={request.title}
          aria-current={isCurrent ? "page" : undefined}
          className={cn(
            LINK_CLASS,
            "min-w-0 flex-1",
            progress && "h-auto items-start py-1.5",
            isSettled && "text-muted-foreground",
            isCurrent && "border-signal bg-secondary text-foreground hover:bg-secondary",
          )}
        >
          <Icon className={cn("size-3.5 shrink-0", progress && "mt-0.5", className)} aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-sans text-[13px]">{request.title}</span>
            {progress && (
              <span className="block truncate font-mono text-[11px] text-muted-foreground">
                {progress}
              </span>
            )}
          </span>
          {isPinned && (
            <span
              title="Pinned"
              className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-border bg-card text-muted-foreground"
            >
              <Pin className="size-2.5" aria-hidden />
              <span className="sr-only">Pinned</span>
            </span>
          )}
        </Link>
        {settleAction && (
          <button
            type="button"
            aria-label={`${settleLabel}: ${request.title}`}
            title={settleLabel}
            onClick={settleAction}
            className="relative z-10 mr-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
          >
            {isSettled ? (
              <ArchiveRestore className="size-3.5" aria-hidden />
            ) : (
              <CheckCheck className="size-3.5" aria-hidden />
            )}
          </button>
        )}
        {onTogglePin && (
          <button
            type="button"
            aria-label={`${pinLabel}: ${request.title}`}
            title={`${pinLabel}: ${request.title}`}
            aria-pressed={isPinned}
            onClick={onTogglePin}
            className={cn(
              "relative z-10 mr-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal",
              isPinned && !isSettled && "text-foreground",
            )}
          >
            {isPinned ? (
              <PinOff className="size-3.5" aria-hidden />
            ) : (
              <Pin className="size-3.5" aria-hidden />
            )}
          </button>
        )}
      </div>
    </div>
  );
}

/** The home page's list, narrowed to one line each so it fits beside a chat. */
export function RequestSidebar({
  requests,
  currentId,
  workspaces,
  currentWorkspaceId = null,
  showWorkspaces = true,
  canCreateWorkspace = false,
  onNewWorkspace,
  isSampleMode,
  user,
  onCollapse,
  variant = "sidebar",
  navigation,
}: {
  requests: RequestItem[];
  /** The open chat's task or run ID. */
  currentId: string | null;
  workspaces?: FactorySummaryItem[];
  currentWorkspaceId?: string | null;
  showWorkspaces?: boolean;
  canCreateWorkspace?: boolean;
  onNewWorkspace?: () => void;
  isSampleMode: boolean;
  user: string | null;
  onCollapse: () => void;
  /** `drawer` renders the same sidebar as a phone slide-over. */
  variant?: "sidebar" | "drawer";
  navigation?: ReactNode;
}) {
  const { simple } = useWorkspaceView();
  const [width, setWidth] = useState(() => {
    const stored = Number(browserStorage.get(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0
      ? Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, stored))
      : DEFAULT_SIDEBAR_WIDTH;
  });
  useEffect(() => {
    browserStorage.set(SIDEBAR_WIDTH_KEY, String(width));
  }, [width]);
  const isOpened = useOpenedRequests(requests, isSampleMode, currentId);
  const { state: settledState, settle, unsettle } = useSettledRequests(isSampleMode);
  const {
    state: pinnedState,
    pin,
    unpin,
    toggle: togglePin,
    isPinned,
  } = usePinnedRequests(isSampleMode);
  const [showSettled, setShowSettled] = useShowSettled();
  const [settledNotice, setSettledNotice] = useState<{ id: string; title: string } | null>(null);
  const [pinnedNotice, setPinnedNotice] = useState<{
    id: string;
    title: string;
    pinned: boolean;
  } | null>(null);
  const { active, settled } = useMemo(
    () => partitionSettled(requests, settledState),
    [requests, settledState],
  );
  const { pinned, others } = useMemo(
    () => partitionPinned(active, pinnedState),
    [active, pinnedState],
  );
  const settleableIds = useMemo(() => {
    const all = groupRequests(active, isOpened);
    return new Set([...all.needsYou, ...all.done].map((request) => request.id));
  }, [active, isOpened]);
  const groups = useMemo(() => groupRequests(others, isOpened), [others, isOpened]);
  const doneIds = useMemo(
    () => new Set(groupRequests(requests, isOpened).done.map((request) => request.id)),
    [requests, isOpened],
  );
  const visibleWorkspaces = useMemo(
    () => (workspaces ?? []).filter((item) => item.factory.status !== "archived"),
    [workspaces],
  );

  const handleSettle = (request: RequestItem) => {
    settle(request);
    setSettledNotice({ id: request.id, title: request.title });
  };
  const handleUnsettle = (request: RequestItem) => {
    unsettle(request.id);
    setSettledNotice((current) => (current?.id === request.id ? null : current));
  };
  const handleTogglePin = (request: RequestItem) => {
    const nextPinned = !isPinned(request.id);
    togglePin(request.id);
    setPinnedNotice({ id: request.id, title: request.title, pinned: nextPinned });
  };
  const handleUndoPin = () => {
    if (!pinnedNotice) return;
    if (pinnedNotice.pinned) unpin(pinnedNotice.id);
    else pin(pinnedNotice.id);
    setPinnedNotice(null);
  };

  return (
    <>
      <aside
        aria-label="Runs"
        style={variant === "sidebar" ? { width: `${width}px` } : undefined}
        className={cn(
          "bg-background",
          variant === "drawer"
            ? "flex h-full min-h-0 flex-col"
            : "hidden shrink-0 flex-col lg:flex",
        )}
      >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border pr-2 pl-3.5">
        <Link
          href={HOME_ROUTE}
          className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-signal"
        >
          <BrandMark size={18} />
          <span className="font-display text-[22px] text-foreground">DeepFactory</span>
        </Link>
        <Button
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={onCollapse}
        >
          <PanelLeftClose />
        </Button>
      </div>
      {navigation}
      <nav aria-label="Runs" className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pt-2 pb-3 font-mono">
          <Link href={simple ? "/?new=1" : HOME_ROUTE} className={LINK_CLASS}>
            <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            New run
          </Link>
          <Link href="/?q=" className={LINK_CLASS} aria-label="Search runs">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            Search
          </Link>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-4">
          {showWorkspaces && (
            <Group
              title="Factories"
              count={visibleWorkspaces.length > 0 ? visibleWorkspaces.length : undefined}
              signal={visibleWorkspaces.some((item) => item.openGatesCount > 0)}
            >
              {visibleWorkspaces.map(({ factory: workspace, activeRunsCount, activeBlueprintRunsCount, openGatesCount }) => {
                const isCurrent = currentWorkspaceId === workspace.id;
                const active = activeRunsCount + activeBlueprintRunsCount;
                const subtitle =
                  workspace.status === "paused"
                    ? "Paused"
                    : active > 0
                      ? `${active} running`
                      : "";
                return (
                  <div key={workspace.id}>
                    <Link
                      href={managerRoute(workspace.id)}
                      title={workspace.name}
                      aria-current={isCurrent ? "page" : undefined}
                      className={cn(
                        LINK_CLASS,
                        subtitle && "h-auto items-start py-1.5",
                        isCurrent && "border-signal bg-secondary text-foreground hover:bg-secondary",
                      )}
                    >
                      <FolderKanban
                        className={cn(
                          "size-3.5 shrink-0",
                          subtitle && "mt-0.5",
                          openGatesCount > 0 ? "text-signal-text" : "text-muted-foreground",
                        )}
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-sans text-[13px]">{workspace.name}</span>
                        {subtitle && (
                          <span className="block truncate font-mono text-[11px] text-muted-foreground">
                            {subtitle}
                          </span>
                        )}
                      </span>
                      {openGatesCount > 0 && (
                        <span
                          aria-label={`${openGatesCount} waiting for approval`}
                          className="shrink-0 rounded-md border border-signal bg-signal-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-signal-text tabular-nums"
                        >
                          {openGatesCount}
                        </span>
                      )}
                    </Link>
                  </div>
                );
              })}
              {canCreateWorkspace && onNewWorkspace && (
                <div>
                  <button
                    type="button"
                    onClick={onNewWorkspace}
                    className={cn(LINK_CLASS, "w-full font-mono text-left")}
                  >
                    <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    New factory
                  </button>
                </div>
              )}
            </Group>
          )}
          {pinned.length > 0 && (
            <Group title="Pinned" count={pinned.length}>
              {pinned.map((request) => (
                <SidebarRequestItem
                  key={request.id}
                  request={request}
                  currentId={currentId}
                  showProgress
                  isPinned
                  onSettle={
                    settleableIds.has(request.id) ? () => handleSettle(request) : undefined
                  }
                  onTogglePin={() => handleTogglePin(request)}
                />
              ))}
            </Group>
          )}
          {settledNotice && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2 py-1.5 font-mono text-[11px] text-muted-foreground"
            >
              <span className="min-w-0 truncate" title={settledNotice.title}>
                Settled “{settledNotice.title}”
              </span>
              <button
                type="button"
                onClick={() => {
                  unsettle(settledNotice.id);
                  setSettledNotice(null);
                }}
                className="shrink-0 underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
              >
                Undo
              </button>
            </div>
          )}
          {pinnedNotice && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2 py-1.5 font-mono text-[11px] text-muted-foreground"
            >
              <span className="min-w-0 truncate" title={pinnedNotice.title}>
                {pinnedNotice.pinned ? "Pinned" : "Unpinned"} “{pinnedNotice.title}”
              </span>
              <button
                type="button"
                onClick={handleUndoPin}
                className="shrink-0 underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
              >
                Undo
              </button>
            </div>
          )}
          {groups.needsYou.length > 0 && (
            <Group title="Needs you" count={groups.needsYou.length} signal>
              {groups.needsYou.map((request) => (
                <SidebarRequestItem
                  key={request.id}
                  request={request}
                  currentId={currentId}
                  showProgress
                  onSettle={() => handleSettle(request)}
                  onTogglePin={() => handleTogglePin(request)}
                />
              ))}
            </Group>
          )}
          {showSettled && settled.length > 0 && (
            <Group title="Settled" count={settled.length}>
              {settled.map((request) => (
                <SidebarRequestItem
                  key={request.id}
                  request={request}
                  currentId={currentId}
                  showProgress={!doneIds.has(request.id)}
                  isSettled
                  isPinned={isPinned(request.id)}
                  onUnsettle={() => handleUnsettle(request)}
                  onTogglePin={() => handleTogglePin(request)}
                />
              ))}
            </Group>
          )}
          {groups.working.length > 0 && (
            <Group title="Working" count={groups.working.length}>
              {groups.working.map((request) => (
                <SidebarRequestItem
                  key={request.id}
                  request={request}
                  currentId={currentId}
                  showProgress
                  onTogglePin={() => handleTogglePin(request)}
                />
              ))}
            </Group>
          )}
          {groups.done.length > 0 && (
            <Group title="Done">
              {groups.done.slice(0, RECENT_DONE).map((request) => (
                <SidebarRequestItem
                  key={request.id}
                  request={request}
                  currentId={currentId}
                  showProgress={false}
                  onSettle={() => handleSettle(request)}
                  onTogglePin={() => handleTogglePin(request)}
                />
              ))}
            </Group>
          )}
        </div>
        {settled.length > 0 && (
          <div className="shrink-0 border-t border-border px-2 py-1.5">
            <button
              type="button"
              aria-pressed={showSettled}
              onClick={() => setShowSettled(!showSettled)}
              className={cn(
                "flex h-6 w-full items-center justify-between rounded-md px-1.5 font-mono text-[11px] text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal",
                showSettled && "text-foreground",
              )}
            >
              <span className="inline-flex items-center gap-1.5">
                <ArchiveRestore className="size-3" aria-hidden />
                {showSettled ? "Hide settled" : "Show settled"}{" "}
                <span className="tabular-nums">({settled.length})</span>
              </span>
            </button>
          </div>
        )}
      </nav>
      {variant === "sidebar" && <WorkspaceViewMenu className="mx-2 mb-1 justify-start" />}
      <div className="flex shrink-0 items-center gap-1 border-t border-border p-2 font-mono">
        {user && (
          <Link
            href={SETTINGS_ROUTE}
            aria-label={`Account: ${user}`}
            title={user}
            className="mx-1 flex size-7 items-center justify-center rounded-md border border-border bg-secondary text-[11px] font-medium text-foreground uppercase hover:border-foreground"
          >
            {user.slice(0, 2)}
          </Link>
        )}
        <Link href="/docs" className={LINK_CLASS}>
          <BookOpen className="size-3.5 text-muted-foreground" aria-hidden />
          Docs
        </Link>
        <div className="ml-auto flex items-center gap-0.5">
          <ThemeToggle />
          <Button asChild size="icon" variant="ghost" className="text-muted-foreground">
            <Link href={SETTINGS_ROUTE} aria-label="Settings" title="Settings">
              <Settings />
            </Link>
          </Button>
        </div>
      </div>
      </aside>
      {variant === "sidebar" && (
        <ResizeHandle
          label="Resize sidebar"
          edge="right"
          width={width}
          minWidth={MIN_SIDEBAR_WIDTH}
          maxWidth={MAX_SIDEBAR_WIDTH}
          onWidthChange={setWidth}
        />
      )}
    </>
  );
}
