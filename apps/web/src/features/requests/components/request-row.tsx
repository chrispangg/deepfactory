import {
  ArchiveRestore,
  Check,
  CheckCheck,
  CircleAlert,
  CircleDot,
  CircleX,
  Clock,
  GitPullRequest,
  Loader2,
  type LucideIcon,
  Square,
} from "lucide-react";
import Link from "next/link";
import { StageTrack } from "@/components/stage-track";
import { SubAgentProgressBar } from "@/components/sub-agent-progress";
import { Button } from "@/components/ui/button";
import { useWorkspaceView } from "@/components/workspace-view";
import { chatRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestItem, type RequestState } from "@/lib/requests";
import { describePlace, describeVisit, type StageStep, withAnswerSent } from "@/lib/stages";
import { useSwipeAction } from "@/lib/use-swipe-action";
import { cn } from "@/lib/utils";
import type { GateRecord } from "@/types/api";
import { InboxItem } from "./inbox-item";

export const REQUEST_ICONS: Record<RequestState, { icon: LucideIcon; className: string }> = {
  approval: { icon: CircleDot, className: "text-signal-text" },
  stalled: { icon: CircleAlert, className: "text-status-warn" },
  failed: { icon: CircleX, className: "text-status-fail" },
  pr: { icon: GitPullRequest, className: "text-status-ok" },
  working: { icon: Loader2, className: "text-foreground motion-safe:animate-spin" },
  stopping: { icon: Loader2, className: "text-muted-foreground motion-safe:animate-spin" },
  queued: { icon: Clock, className: "text-muted-foreground" },
  stopped: { icon: Square, className: "text-muted-foreground" },
  done: { icon: Check, className: "text-muted-foreground" },
};

const ACTIONS: Partial<Record<RequestState, string>> = {
  pr: "Review",
  failed: "Open",
  stalled: "Open",
};

function describeWork(stage: StageStep | undefined, nowMs: number | undefined): string {
  if (!stage) return "Working";
  const place = stage.path.length > 0 ? describePlace(stage) : "";
  const visit = [place, describeVisit(stage.visits)].filter(Boolean).join(", ");
  if (stage.sentBackBy) return `${visit}. Sent back by ${stage.sentBackBy}.`;
  if (visit) return visit;
  const age = stage.startedAt && nowMs !== undefined ? formatAge(stage.startedAt, nowMs) : "";
  return age && age !== "now" ? `Working for ${age}` : "Working";
}

/** With more stages at work than this, the rest are only counted. */
const MAX_NAMED = 2;

function listPlaces(stages: StageStep[]): string {
  const named = stages.slice(0, stages.length > MAX_NAMED + 1 ? MAX_NAMED : undefined);
  const places = named.map((stage) => describePlace(stage, stages)).join(", ");
  return named.length < stages.length ? `${places} and ${stages.length - named.length} more` : places;
}

/** What else is going on while a stage waits for approval. */
function describeOthers(stages: StageStep[]): string {
  const working = stages.filter((stage) => stage.state === "working").length;
  if (working === 0) return "";
  return working === 1
    ? "1 other stage is still working."
    : `${working} other stages are still working.`;
}

/** Agents write in Markdown, and a row shows plain text. */
function toPlainText(markdown: string): string {
  return markdown.replaceAll(/`|\*\*/g, "");
}

function describe(
  request: RequestItem,
  isApproving: boolean,
  question: string | undefined,
  nowMs: number | undefined,
): string {
  const [stage, ...otherStages] = request.currentStages;
  switch (request.state) {
    case "approval":
      return isApproving ? "Approving" : (question ?? "Waiting for approval");
    case "stalled": {
      const age = request.lastSeenAt && nowMs !== undefined ? formatAge(request.lastSeenAt, nowMs) : "";
      const place = stage ? ` at ${describePlace(stage)}` : "";
      return `Stopped responding${age && ` ${age} ago`}${place}`;
    }
    case "failed": {
      if (request.hasTaskError || !stage) return request.errorMessage ?? "The run failed";
      const place = describePlace(stage);
      const failed = stage.neverStarted ? `Failed before ${place} started` : `Failed at ${place}`;
      return request.errorMessage ? `${failed}: ${request.errorMessage}` : failed;
    }
    case "pr": {
      const name = request.pr?.number ? `PR #${request.pr.number}` : "The PR";
      const files = request.filesChanged;
      return files > 0
        ? `${name} is ready. ${files} ${files === 1 ? "file" : "files"} changed.`
        : `${name} is ready.`;
    }
    case "working": {
      if (request.isOpeningPr) return "Opening the pull request";
      const [subAgent, ...others] = request.subAgents?.active ?? [];
      if (subAgent) {
        return `Working on ${subAgent}${others.length > 0 ? ` and ${others.length} more` : ""}`;
      }
      if (otherStages.length > 0) return listPlaces(request.currentStages);
      return describeWork(stage, nowMs);
    }
    case "stopping":
      return "Stopping";
    case "queued":
      return "Waiting to start";
    default:
      return "";
  }
}

function DoneNote({ request }: { request: RequestItem }) {
  if (request.state === "failed") return <span className="text-status-fail">Failed</span>;
  if (request.state === "stopped") return <span>Stopped</span>;
  if (!request.pr) return null;
  return (
    <a
      href={request.pr.url}
      target="_blank"
      rel="noreferrer"
      className="relative z-10 text-status-ok underline-offset-4 hover:underline"
    >
      {request.pr.number ? `#${request.pr.number}` : "PR"}
      <span className="sr-only"> (opens the pull request)</span>
    </a>
  );
}

/** How far a request is. Wide screens give it a column of its own. */
function RowProgress({
  request,
  isDone,
  answeredStages,
}: {
  request: RequestItem;
  isDone: boolean;
  answeredStages: string[];
}) {
  const { stages, subAgents, currentStages, agents } = request;
  // Once everything is over, how it was split up is only of interest in the chat.
  const showSubAgents = subAgents && (!isDone || subAgents.active.length > 0);
  const place = !stages && !showSubAgents && !isDone && listPlaces(currentStages);
  return (
    <>
      {stages && <StageTrack steps={withAnswerSent(stages, answeredStages)} />}
      {showSubAgents && <SubAgentProgressBar progress={subAgents} />}
      {place && <p className="font-mono text-xs text-muted-foreground">{place}</p>}
      {agents && (
        <p title={agents} className="truncate font-mono text-xs text-muted-foreground">
          <span className="sr-only">Agent: </span>
          {agents}
        </p>
      )}
    </>
  );
}

export function RequestRow({
  request,
  hasProgressColumn,
  isDone = false,
  isSampleMode,
  nowMs,
  canApprove,
  approvingGateIds,
  onApprove,
  isSettled = false,
  onSettle,
  onUnsettle,
}: {
  request: RequestItem;
  hasProgressColumn: boolean;
  isDone?: boolean;
  isSampleMode: boolean;
  nowMs: number;
  canApprove: boolean;
  approvingGateIds: ReadonlyMap<string, unknown>;
  onApprove: (gate: GateRecord) => void;
  /** Settled rows are muted and offer un-settling instead of settling. */
  isSettled?: boolean;
  onSettle?: () => void;
  onUnsettle?: () => void;
}) {
  const { simple } = useWorkspaceView();
  const waiting = request.gates.filter((gate) => !approvingGateIds.has(gate.id));
  const answeredStages = request.gates.flatMap((gate) =>
    approvingGateIds.has(gate.id) ? [gate.stageName] : [],
  );
  const isApproving = answeredStages.length > 0 && waiting.length === 0;
  const { icon: Icon, className } = isApproving ? REQUEST_ICONS.working : REQUEST_ICONS[request.state];
  const href = chatRoute(request.id);
  const description = isDone
    ? ""
    : // How long sample data has been working is made up.
      toPlainText(describe(request, isApproving, waiting[0]?.prompt, isSampleMode ? undefined : nowMs));
  const action = isDone ? undefined : ACTIONS[request.state];
  const isWaiting = request.state === "approval" && !isApproving;
  // Each question of several has a button of its own, so nobody approves one they haven't read.
  const areSeveral = isWaiting && waiting.length > 1;
  const [gate] = waiting;
  const showApprove = isWaiting && canApprove && gate !== undefined && !areSeveral;
  const placeOf = (stageName: string | undefined) => {
    const stage = request.currentStages.find(({ name }) => name === stageName);
    return stage && (areSeveral || stage.path.length > 0 || request.currentStages.length > 1)
      ? describePlace(stage, request.currentStages)
      : "";
  };
  const place = isWaiting && !areSeveral ? placeOf(gate?.stageName) : "";
  const others = isWaiting ? describeOthers(request.currentStages) : "";
  const settleAction = isSettled ? onUnsettle : onSettle;
  const settleLabel = isSettled ? "Un-settle" : "Settle";
  const armedLabel = isSettled ? "Release to un-settle" : "Release to settle";
  const { offset, dragging, ready, handlers } = useSwipeAction({
    disabled: !settleAction,
    onAction: () => settleAction?.(),
  });

  const settleButton = settleAction && (
    <button
      type="button"
      aria-label={`${settleLabel}: ${request.title}`}
      title={settleLabel}
      onClick={settleAction}
      className={cn(
        "relative z-10 inline-flex items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal",
        simple
          ? "size-8 hover:bg-secondary"
          : "size-6 border border-border bg-card hover:border-foreground",
      )}
    >
      {isSettled ? <ArchiveRestore className="size-3.5" /> : <CheckCheck className="size-3.5" />}
    </button>
  );
  const decisions = isWaiting && waiting.length > 0 && (
    <>
      <ul aria-label="Approvals" className="divide-y divide-border border-t border-border">
        {waiting.map((open) => (
          <li
            key={open.id}
            className={cn(
              "flex items-center gap-3 py-2",
              simple && "max-sm:flex-col max-sm:items-start",
            )}
          >
            <div className="min-w-0 flex-1 break-words">
              {placeOf(open.stageName) && (
                <p className="font-mono text-xs text-foreground">{placeOf(open.stageName)}</p>
              )}
              <p className={simple ? "whitespace-pre-wrap" : "line-clamp-2"}>
                {toPlainText(open.prompt)}
              </p>
            </div>
            {canApprove && (
              <Button
                variant="signal"
                className="relative z-10 px-3 text-xs font-semibold"
                aria-label={
                  areSeveral
                    ? `Approve ${placeOf(open.stageName)}: ${request.title}`
                    : `Approve: ${request.title}`
                }
                onClick={() => onApprove(open)}
              >
                Approve
              </Button>
            )}
          </li>
        ))}
      </ul>
      {others && <p className="border-t border-border pt-1.5 font-mono text-xs">{others}</p>}
    </>
  );
  const progress = <RowProgress request={request} isDone={isDone} answeredStages={answeredStages} />;

  return (
    <li
      className={cn(
        "relative overflow-hidden border-b border-border last:border-b-0",
        !simple && isWaiting && "border-l-2 border-l-signal",
        isSettled && "bg-muted/30",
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
            className={cn("inline-flex items-center gap-1.5", offset < 0 ? "opacity-100" : "opacity-0")}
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
          "relative touch-pan-y bg-background",
          simple ? "py-4 sm:px-2 sm:py-5" : "grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-3 py-3.5",
          !simple && isWaiting && "bg-signal-surface px-3",
          isSettled && "bg-muted",
          !simple && !isDone && "sm:grid-cols-[1rem_minmax(0,1fr)_auto_auto]",
          hasProgressColumn &&
            "lg:grid-cols-[1rem_minmax(0,1fr)_18.75rem_4.5rem_5.25rem] lg:grid-rows-[auto_auto_1fr]",
          dragging
            ? "select-none"
            : "motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none",
        )}
      >
        {simple ? (
          <InboxItem
            request={request}
            isDone={isDone}
            isSettled={isSettled}
            description={description}
            age={formatAge(request.since, nowMs)}
            settleButton={settleButton}
            progress={progress}
            waitingCount={waiting.length}
            decisions={canApprove && decisions}
            icon={<Icon className={cn("size-4", className)} aria-hidden />}
          />
        ) : (
          <>
            <Icon className={cn("mt-0.5 h-4 w-4", className)} aria-hidden />
            <Link
              href={href}
              className={cn(
                "text-sm break-words underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:underline focus-visible:outline-none",
                isDone ? "text-muted-foreground" : "font-medium text-foreground",
              )}
            >
              {request.title}
            </Link>
            <div
              className={cn(
                "col-start-2 row-start-2 mt-1.5 space-y-1 empty:hidden",
                hasProgressColumn &&
                  "lg:col-start-3 lg:row-span-3 lg:row-start-1 lg:mt-0 lg:self-center",
              )}
            >
              {progress}
            </div>
            {areSeveral && (
              <div className="col-start-2 col-end-4 row-start-3 mt-1.5 text-[13px] leading-relaxed text-muted-foreground sm:col-end-3">
                {decisions}
              </div>
            )}
            {description && !areSeveral && (
              <div className="col-start-2 row-start-3 mt-0.5 text-[13px] leading-relaxed break-words text-muted-foreground">
                <p className="line-clamp-2">{description}</p>
                {(place || others) && (
                  <p className="font-mono text-xs">{[place, others].filter(Boolean).join(". ")}</p>
                )}
              </div>
            )}
            <span
              className={cn(
                "col-start-3 row-start-1 flex items-center justify-end gap-2 pt-px font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums",
                (action || isWaiting) && "sm:row-span-3 sm:self-center",
                hasProgressColumn && "lg:col-start-4 lg:row-span-3 lg:self-center",
                hasProgressColumn && isDone && "lg:col-span-2",
              )}
            >
              {isDone && <DoneNote request={request} />}
              {isSettled && <span className="sr-only">Settled</span>}
              {formatAge(request.since, nowMs)}
              {settleButton}
            </span>
            {action && (
              <Button
                asChild
                variant="outline"
                className={cn(
                  "relative z-10 col-start-4 row-span-3 row-start-1 hidden self-center px-3 text-xs sm:flex",
                  hasProgressColumn && "lg:col-start-5",
                )}
              >
                <Link href={href} aria-label={`${action}: ${request.title}`}>
                  {action}
                </Link>
              </Button>
            )}
            {isWaiting && (
              <div
                className={cn(
                  "relative z-10 col-start-2 row-start-4 mt-2.5 flex w-fit gap-2 sm:col-start-4 sm:row-span-3 sm:row-start-1 sm:mt-0 sm:w-full sm:self-center sm:[&>*]:flex-1",
                  hasProgressColumn && "lg:col-start-5",
                )}
              >
                {showApprove && (
                  <Button
                    variant="signal"
                    className="px-3 text-xs font-semibold"
                    aria-label={`Approve: ${request.title}`}
                    onClick={() => onApprove(gate)}
                  >
                    Approve
                  </Button>
                )}
                <Button
                  asChild
                  variant="outline"
                  className={cn("px-3 text-xs", showApprove && "sm:hidden")}
                >
                  <Link href={href} aria-label={`Open: ${request.title}`}>
                    Open
                  </Link>
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </li>
  );
}
