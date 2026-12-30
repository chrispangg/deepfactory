import { BookOpen, FolderKanban, PanelLeftClose, Plus, Search, Settings } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { BrandMark } from "@/components/brand-mark";
import { ControlPlaneNav } from "@/components/control-plane-nav";
import { ResizeHandle } from "@/components/resize-handle";
import { ThemeToggle } from "@/components/theme-toggle";
import { browserStorage } from "@/lib/browser-storage";
import { Button } from "@/components/ui/button";
import { chatRoute, managerRoute, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";
import { describeSubAgents, groupRequests, type RequestItem } from "@/lib/requests";
import { countCurrent, describeStep } from "@/lib/stages";
import { cn } from "@/lib/utils";
import type { WorkspaceSummaryItem } from "@/types/api";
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
    <div aria-labelledby={id}>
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
}: {
  requests: RequestItem[];
  /** The open chat's task or run ID. */
  currentId: string | null;
  workspaces?: WorkspaceSummaryItem[];
  currentWorkspaceId?: string | null;
  showWorkspaces?: boolean;
  canCreateWorkspace?: boolean;
  onNewWorkspace?: () => void;
  isSampleMode: boolean;
  user: string | null;
  onCollapse: () => void;
}) {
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
  const groups = useMemo(() => groupRequests(requests, isOpened), [requests, isOpened]);
  const visibleWorkspaces = useMemo(
    () => (workspaces ?? []).filter((item) => item.workspace.status !== "archived"),
    [workspaces],
  );

  const renderItem = (request: RequestItem, showProgress = false) => {
    const progress = showProgress ? describeProgress(request) : "";
    const { icon: Icon, className } = REQUEST_ICONS[request.state];
    const isCurrent =
      currentId !== null && (request.id === currentId || request.runIds.includes(currentId));
    return (
      <div key={request.id}>
        <Link
          href={chatRoute(request.id)}
          title={request.title}
          aria-current={isCurrent ? "page" : undefined}
          className={cn(
            LINK_CLASS,
            progress && "h-auto items-start py-1.5",
            isCurrent && "border-signal bg-secondary text-foreground hover:bg-secondary",
          )}
        >
          <Icon className={cn("size-3.5 shrink-0", progress && "mt-0.5", className)} aria-hidden />
          <span className="min-w-0">
            <span className="block truncate font-sans text-[13px]">{request.title}</span>
            {progress && (
              <span className="block truncate font-mono text-[11px] text-muted-foreground">
                {progress}
              </span>
            )}
          </span>
        </Link>
      </div>
    );
  };

  return (
    <>
      <aside
        aria-label="Runs"
        style={{ width: `${width}px` }}
        className="hidden shrink-0 flex-col bg-background lg:flex"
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
      <nav aria-label="Runs" className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pt-2 pb-3 font-mono">
          <Link href={HOME_ROUTE} className={LINK_CLASS}>
            <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            New run
          </Link>
          <Link href="/?q=" className={LINK_CLASS} aria-label="Search runs">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            Search
          </Link>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-4">
          <Group title="Go to">
            <ControlPlaneNav
              variant="compact"
              showAdminOnly={false}
              showWorkspaces={showWorkspaces}
              groupIds={["work", "factory", "measure"]}
            />
          </Group>
          {showWorkspaces && (
            <Group
              title="Workspaces"
              count={visibleWorkspaces.length > 0 ? visibleWorkspaces.length : undefined}
              signal={visibleWorkspaces.some((item) => item.openGatesCount > 0)}
            >
              {visibleWorkspaces.map(({ workspace, activeRunsCount, activeTasksCount, openGatesCount }) => {
                const isCurrent = currentWorkspaceId === workspace.id;
                const active = activeRunsCount + activeTasksCount;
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
                    New workspace
                  </button>
                </div>
              )}
            </Group>
          )}
          {groups.needsYou.length > 0 && (
            <Group title="Needs you" count={groups.needsYou.length} signal>
              {groups.needsYou.map((request) => renderItem(request, true))}
            </Group>
          )}
          {groups.working.length > 0 && (
            <Group title="Working" count={groups.working.length}>
              {groups.working.map((request) => renderItem(request, true))}
            </Group>
          )}
          {groups.done.length > 0 && (
            <Group title="Done">
              {groups.done.slice(0, RECENT_DONE).map((request) => renderItem(request))}
            </Group>
          )}
        </div>
      </nav>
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
      <ResizeHandle
        label="Resize sidebar"
        edge="right"
        width={width}
        minWidth={MIN_SIDEBAR_WIDTH}
        maxWidth={MAX_SIDEBAR_WIDTH}
        onWidthChange={setWidth}
      />
    </>
  );
}
