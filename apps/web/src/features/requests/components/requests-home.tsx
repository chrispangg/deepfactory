"use client";

import { Search, X } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { groupRequests, matchesSearch, type RequestItem } from "@/lib/requests";
import { getStageNames } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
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
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div
        className={cn(
          "flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b pb-2",
          signal ? "border-signal" : "border-border",
        )}
      >
        <h2
          id={id}
          className={cn(
            "font-display text-[28px]",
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
        {action}
      </div>
      <ul>{children}</ul>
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
  approvingGateIds,
  search,
  onSearchChange,
  onStart,
  onStartBlueprint,
  onApprove,
}: {
  requests: RequestItem[];
  factoryData: FactoryResponse;
  /** Missing when the server didn't say how it is set up. */
  runtime: ControlPlaneRuntimeInfo | undefined;
  /** The admin's stored run defaults, when the server has any. */
  providerDefaults?: ProviderDefaults | null;
  renderGraph: (graph: BlueprintGraphPayload) => ReactNode;
  isSampleMode: boolean;
  /** False for viewers, who can look but not start or approve anything. */
  canWrite: boolean;
  approvingGateIds: ReadonlyMap<string, unknown>;
  /** Null while search is closed. */
  search: string | null;
  onSearchChange: (search: string | null) => void;
  onStart: (payload: StartRunPayload) => Promise<void>;
  onStartBlueprint: (payload: StartBlueprintPayload) => Promise<void>;
  onApprove: (gate: GateRecord) => void;
}) {
  const nowMs = useLiveClock(true, 30_000);
  const isOpened = useOpenedRequests(requests, isSampleMode);
  const [showAllDone, setShowAllDone] = useState(false);

  const query = search?.trim() ?? "";
  const groups = useMemo(
    () => groupRequests(query ? requests.filter((r) => matchesSearch(r, query)) : requests, isOpened),
    [requests, query, isOpened],
  );
  const isEmpty = groups.needsYou.length + groups.working.length + groups.done.length === 0;
  const doneLimit = showAllDone || query ? groups.done.length : RECENT_DONE;

  const hasProgressColumn = useMemo(
    () =>
      getStageNames(blueprintGraph).length > 0 ||
      requests.some((request) => request.subAgents || request.stages?.length),
    [blueprintGraph, requests],
  );

  const renderRow = (request: RequestItem, isDone = false) => (
    <RequestRow
      key={request.id}
      request={request}
      hasProgressColumn={hasProgressColumn}
      isDone={isDone}
      isSampleMode={isSampleMode}
      nowMs={nowMs}
      canApprove={canWrite}
      approvingGateIds={approvingGateIds}
      onApprove={onApprove}
    />
  );

  return (
    <div className="h-full overflow-y-auto">
      <div
        className={cn(
          "mx-auto space-y-9 px-4 py-6 sm:px-6 sm:py-9",
          hasProgressColumn ? "max-w-[67.5rem]" : "max-w-[54rem]",
        )}
      >
        <h1 className="sr-only">Runs</h1>
        {canWrite ? (
          <PromptBox
            factory={factory}
            blueprintGraph={blueprintGraph}
            runtime={runtime}
            providerDefaults={providerDefaults}
            renderGraph={renderGraph}
            onStart={onStart}
            onStartBlueprint={onStartBlueprint}
          />
        ) : (
          <p className="rounded-[2px] border border-border bg-card px-4 py-3.5 text-sm text-muted-foreground">
            Your account can view runs, but not start or approve them.
          </p>
        )}

        {search !== null && (
          <div role="search" className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-muted-foreground" />
            <input
              autoFocus
              aria-label="Search runs"
              placeholder="Search by title, repository, branch or PR number"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && onSearchChange(null)}
              className="h-9 w-full rounded-[2px] border border-border bg-card pr-10 pl-9 font-mono text-[15px] text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:outline-none sm:text-xs"
            />
            <button
              type="button"
              aria-label="Close search"
              onClick={() => onSearchChange(null)}
              className="absolute top-0.5 right-0.5 flex h-8 w-8 items-center justify-center rounded-[2px] text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {isEmpty && (
          <p className="text-sm text-muted-foreground">
            {query
              ? `No recent runs match "${query}".`
              : canWrite
                ? "Nothing here yet. Describe a change above to start your first run."
                : "No runs yet."}
          </p>
        )}
        {groups.needsYou.length > 0 && (
          <Section title="Needs you" count={groups.needsYou.length} signal>
            {groups.needsYou.map((r) => renderRow(r))}
          </Section>
        )}
        {groups.working.length > 0 && (
          <Section title="Working" count={groups.working.length}>
            {groups.working.map((r) => renderRow(r))}
          </Section>
        )}
        {groups.done.length > 0 && (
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
            {groups.done.slice(0, doneLimit).map((r) => renderRow(r, true))}
          </Section>
        )}
      </div>
    </div>
  );
}
