"use client";

import { Plus, Search, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { WorkspaceHeading } from "@/components/workspace-heading";
import { useWorkspaceView } from "@/components/workspace-view";
import { groupRequests, matchesSearch, type RequestItem, type RequestGroups } from "@/lib/requests";
import { getStageNames } from "@/lib/stages";
import { partitionSettled } from "@/lib/settled-requests";
import { useLiveClock } from "@/lib/use-live-clock";
import { useSettledRequests, useShowSettled } from "@/lib/use-settled-requests";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryResponse,
  GateRecord,
  ProviderDefaults,
} from "@/types/api";
import { useOpenedRequests } from "../hooks/use-opened-requests";
import type { StartBlueprintPayload, StartRunPayload } from "../utils/run-options";
import { PromptBox } from "./prompt-box";
import { RequestRow } from "./request-row";

const RECENT_DONE = 5;
const FILTERS = { all: "All", needsYou: "Needs you", working: "Working", done: "Done" } as const;
type Filter = "all" | keyof RequestGroups;

function Section({
  title,
  count,
  signal = false,
  action,
  children,
}: {
  title: string;
  count?: number;
  signal?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const { simple } = useWorkspaceView();
  const id = useId();
  return (
    <section aria-labelledby={id} className={simple ? "border-b border-border" : undefined}>
      <div
        className={cn(
          simple
            ? "sr-only"
            : "flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b pb-2",
          signal ? "border-signal" : "border-border",
        )}
      >
        <h2
          id={id}
          className={cn(
            simple ? "text-sm font-semibold" : "font-display text-[28px]",
            signal ? "text-signal-text" : "text-foreground",
          )}
        >
          {title}
          {count !== undefined && (
            <span className="ml-2 font-mono text-xs font-normal text-muted-foreground tabular-nums">
              {count}
            </span>
          )}
        </h2>
        {!simple && action}
      </div>
      <ul>{children}</ul>
      {simple && action && <div className="py-3 text-center">{action}</div>}
    </section>
  );
}

export function RequestsHome({
  requests,
  factoryData: { factory, blueprintGraph },
  runtime,
  providerDefaults,
  renderGraph,
  isSampleMode,
  canWrite,
  canApprove,
  approvingGateIds,
  search,
  onSearchChange,
  launchOpen,
  onLaunchChange,
  onStart,
  onStartBlueprint,
  onApprove,
  emptyFactories,
}: {
  requests: RequestItem[];
  factoryData: FactoryResponse;
  /** Missing when the server didn't say how it is set up. */
  runtime: ControlPlaneRuntimeInfo | undefined;
  /** The admin's stored run defaults, when the server has any. */
  providerDefaults?: ProviderDefaults | null;
  renderGraph: (graph: BlueprintGraphPayload) => ReactNode;
  isSampleMode: boolean;
  /** False for viewers and approvers, who can look but not start new work. */
  canWrite: boolean;
  /** True for global operators/admins and factory owners/approvers. */
  canApprove: boolean;
  approvingGateIds: ReadonlyMap<string, unknown>;
  /** Null while search is closed. */
  search: string | null;
  onSearchChange: (search: string | null) => void;
  launchOpen: boolean;
  onLaunchChange: (open: boolean) => void;
  onStart: (payload: StartRunPayload) => Promise<void>;
  onStartBlueprint: (payload: StartBlueprintPayload) => Promise<void>;
  onApprove: (gate: GateRecord) => void;
  /** Shown above the prompt box when the caller has no Factories yet. */
  emptyFactories?: ReactNode;
}) {
  const { simple } = useWorkspaceView();
  const [filter, setFilter] = useState<Filter>("all");
  const compactLaunch = simple && !process.env.NEXT_PUBLIC_DEMO_REQUEST;
  const launch = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (compactLaunch && launchOpen) launch.current?.querySelector("textarea")?.focus();
  }, [compactLaunch, launchOpen]);
  const nowMs = useLiveClock(true, 30_000);
  const isOpened = useOpenedRequests(requests, isSampleMode);
  const { state: settledState, settle, unsettle } = useSettledRequests(isSampleMode);
  const [showSettled] = useShowSettled();
  const [settledNotice, setSettledNotice] = useState<{ id: string; title: string } | null>(null);
  const [showAllDone, setShowAllDone] = useState(false);

  const query = search?.trim() ?? "";
  const filtered = useMemo(
    () => (query ? requests.filter((r) => matchesSearch(r, query)) : requests),
    [requests, query],
  );
  const { active, settled } = useMemo(
    () => partitionSettled(filtered, settledState),
    [filtered, settledState],
  );
  const groups = useMemo(() => groupRequests(active, isOpened), [active, isOpened]);
  const show = (name: Filter) => filter === "all" || filter === name;
  const doneIds = useMemo(
    () => new Set(groupRequests(filtered, isOpened).done.map((request) => request.id)),
    [filtered, isOpened],
  );
  const isEmpty = filtered.length === 0;
  const hasVisibleGroups = groups.needsYou.length + groups.working.length + groups.done.length > 0;
  const doneLimit = simple || showAllDone || query ? groups.done.length : RECENT_DONE;

  const handleSettle = (request: RequestItem) => {
    settle(request);
    setSettledNotice({ id: request.id, title: request.title });
  };
  const handleUnsettle = (id: string) => {
    unsettle(id);
    setSettledNotice((current) => (current?.id === id ? null : current));
  };

  const hasProgressColumn = useMemo(
    () =>
      getStageNames(blueprintGraph).length > 0 ||
      requests.some((request) => request.subAgents || request.stages?.length),
    [blueprintGraph, requests],
  );

  const renderRow = (
    request: RequestItem,
    isDone = false,
    settleProps?: {
      isSettled?: boolean;
      onSettle?: () => void;
      onUnsettle?: () => void;
    },
  ) => (
    <RequestRow
      key={request.id}
      request={request}
      hasProgressColumn={!simple && hasProgressColumn}
      isDone={isDone}
      isSampleMode={isSampleMode}
      nowMs={nowMs}
      canApprove={canApprove}
      approvingGateIds={approvingGateIds}
      onApprove={onApprove}
      isSettled={settleProps?.isSettled}
      onSettle={settleProps?.onSettle}
      onUnsettle={settleProps?.onUnsettle}
    />
  );

  return (
    <div className="h-full overflow-y-auto">
      <div
        className={cn(
          "mx-auto px-4 sm:px-6",
          simple ? "max-w-[60rem] pt-5 pb-10 sm:pt-10 lg:pt-16" : "space-y-9 py-6 sm:py-9",
          !simple && (hasProgressColumn ? "max-w-[67.5rem]" : "max-w-[54rem]"),
        )}
      >
        <WorkspaceHeading title="Runs" className={simple ? "mb-4 sm:mb-6" : "sr-only"}>
          {compactLaunch && canWrite && (
            <Button
              type="button"
              size="lg"
              variant={launchOpen ? "outline" : "signal"}
              aria-expanded={launchOpen}
              onClick={() => onLaunchChange(!launchOpen)}
              className="font-sans text-[13px] font-semibold"
            >
              {launchOpen ? <X /> : <Plus />}
              New run
            </Button>
          )}
        </WorkspaceHeading>
        {emptyFactories && <div className={simple ? "mb-5" : undefined}>{emptyFactories}</div>}
        {canWrite ? (
          <div
            ref={launch}
            hidden={compactLaunch && !launchOpen}
            className={simple ? "mb-5" : undefined}
          >
            <PromptBox
              factory={factory}
              blueprintGraph={blueprintGraph}
              runtime={runtime}
              providerDefaults={providerDefaults}
              renderGraph={renderGraph}
              onStart={onStart}
              onStartBlueprint={onStartBlueprint}
            />
          </div>
        ) : (
          <p className="mb-4 rounded-md border border-border bg-card px-4 py-3.5 text-sm text-muted-foreground">
            {canApprove
              ? "Your account has read-only access and can answer approval gates, but not start runs."
              : "Your account can view runs, but not start or approve them."}
          </p>
        )}

        {search !== null && (
          <div role="search" className={simple ? "relative mb-3" : "relative"}>
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-muted-foreground" />
            <input
              autoFocus
              aria-label="Search runs"
              placeholder="Search by title, repository, branch or PR number"
              value={search}
              onChange={(e) => {
                setFilter("all");
                onSearchChange(e.target.value);
              }}
              onKeyDown={(e) => e.key === "Escape" && onSearchChange(null)}
              className="h-9 w-full rounded-md border border-border bg-card pr-10 pl-9 font-mono text-[15px] text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:outline-none sm:text-xs"
            />
            <button
              type="button"
              aria-label="Close search"
              onClick={() => onSearchChange(null)}
              className="absolute top-0.5 right-0.5 flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {(simple || filter !== "all") && !isEmpty && (
          <div
            role="group"
            aria-label="Filter runs"
            className="flex flex-wrap items-end gap-x-3 border-b border-border text-xs min-[390px]:gap-x-4 sm:gap-x-6 sm:text-[13px]"
          >
            {(Object.keys(FILTERS) as Filter[]).map((name) => (
              <button
                type="button"
                key={name}
                aria-pressed={filter === name}
                className={cn(
                  "-mb-px inline-flex h-11 items-center gap-1 border-b-2 font-medium outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal sm:gap-1.5",
                  filter === name
                    ? "border-signal text-foreground"
                    : "border-transparent text-muted-foreground",
                )}
                onClick={() => setFilter(name)}
              >
                {FILTERS[name]}
                <span className="rounded bg-secondary px-1 font-mono text-[10px] text-muted-foreground tabular-nums max-[360px]:sr-only sm:text-[11px]">
                  {name === "all"
                    ? active.length + (showSettled ? settled.length : 0)
                    : groups[name].length}
                </span>
              </button>
            ))}
          </div>
        )}
        {filter !== "all" && !isEmpty && !groups[filter].length && (
          <p className="py-6 text-sm text-muted-foreground">
            No runs in this view.{" "}
            <button
              type="button"
              className="underline underline-offset-4"
              onClick={() => setFilter("all")}
            >
              Show all runs
            </button>
          </p>
        )}
        {settledNotice && (
          <div
            role="status"
            className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-xs text-muted-foreground"
          >
            <span className="min-w-0 truncate">Settled “{settledNotice.title}”.</span>
            <button
              type="button"
              onClick={() => handleUnsettle(settledNotice.id)}
              className="shrink-0 font-medium text-foreground underline underline-offset-4 outline-none hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal"
            >
              Undo
            </button>
          </div>
        )}
        {isEmpty && (
          <p className="text-sm text-muted-foreground">
            {query ? `No recent runs match "${query}".` : "No runs yet."}
          </p>
        )}
        {show("all") && !hasVisibleGroups && !isEmpty && settled.length > 0 && !showSettled && (
          <p className="text-sm text-muted-foreground">
            {query ? `All runs matching "${query}" are settled.` : "All runs are settled."} Turn on Show
            settled at the bottom of the sidebar to view them.
          </p>
        )}
        {show("needsYou") && groups.needsYou.length > 0 && (
          <Section title="Needs you" count={groups.needsYou.length} signal>
            {groups.needsYou.map((r) => renderRow(r, false, { onSettle: () => handleSettle(r) }))}
          </Section>
        )}
        {show("all") && showSettled && settled.length > 0 && (
          <Section title="Settled" count={settled.length}>
            {settled.map((r) =>
              renderRow(r, doneIds.has(r.id), {
                isSettled: true,
                onUnsettle: () => handleUnsettle(r.id),
              }),
            )}
          </Section>
        )}
        {show("working") && groups.working.length > 0 && (
          <Section title="Working" count={groups.working.length}>
            {groups.working.map((r) => renderRow(r))}
          </Section>
        )}
        {show("done") && groups.done.length > 0 && (
          <Section
            title="Done"
            action={
              groups.done.length > doneLimit && (
                <button
                  type="button"
                  onClick={() => setShowAllDone(true)}
                  className="font-mono text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  See all
                </button>
              )
            }
          >
            {groups.done
              .slice(0, doneLimit)
              .map((r) => renderRow(r, true, { onSettle: () => handleSettle(r) }))}
          </Section>
        )}
      </div>
    </div>
  );
}
