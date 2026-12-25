"use client";

import { Search, X } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { getStageNames } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryResponse,
  GateRecord,
} from "@/types/api";
import { useOpenedRequests } from "../hooks/use-opened-requests";
import { groupRequests, matchesSearch, type RequestItem } from "@/lib/requests";
import type { StartBlueprintPayload, StartRunPayload } from "../utils/run-options";
import { PromptBox } from "./prompt-box";
import { RequestRow } from "./request-row";

const RECENT_DONE = 5;

function Section({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="flex items-baseline justify-between border-b border-zinc-800 pb-2.5">
        <h2 id={id} className="text-sm font-semibold text-zinc-100">
          {title}
          {count !== undefined && (
            <span className="ml-2 font-normal text-zinc-500 tabular-nums">{count}</span>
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
      isApproving={Boolean(request.gate && approvingGateIds.has(request.gate.id))}
      onApprove={({ gate }) => gate && onApprove(gate)}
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
            renderGraph={renderGraph}
            onStart={onStart}
            onStartBlueprint={onStartBlueprint}
          />
        ) : (
          <p className="rounded-xl border border-zinc-800 px-4 py-3.5 text-sm text-zinc-400">
            Your account can view runs, but not start or approve them.
          </p>
        )}

        {search !== null && (
          <div role="search" className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-3 h-4 w-4 text-zinc-500" />
            <input
              autoFocus
              aria-label="Search runs"
              placeholder="Search by title, repository, branch or PR number"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && onSearchChange(null)}
              className="h-9 w-full rounded-lg border border-zinc-800 bg-transparent pr-10 pl-9 text-[15px] text-zinc-100 placeholder:text-zinc-500 focus-visible:border-zinc-500 focus-visible:outline-none sm:text-sm"
            />
            <button
              type="button"
              aria-label="Close search"
              onClick={() => onSearchChange(null)}
              className="absolute top-0.5 right-0.5 flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {isEmpty && (
          <p className="text-sm text-zinc-400">
            {query
              ? `No recent runs match "${query}".`
              : canWrite
                ? "Nothing here yet. Describe a change above to start your first run."
                : "No runs yet."}
          </p>
        )}
        {groups.needsYou.length > 0 && (
          <Section title="Needs you" count={groups.needsYou.length}>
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
                  className="text-[13px] text-zinc-400 hover:text-zinc-100"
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
