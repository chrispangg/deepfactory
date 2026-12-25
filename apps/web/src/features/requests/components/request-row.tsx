import {
  Check,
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
import { chatRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestItem, type RequestState } from "@/lib/requests";
import { describePlace, describeVisit, type StageStep, withAnswerSent } from "@/lib/stages";
import { cn } from "@/lib/utils";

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

function describe(request: RequestItem, isApproving: boolean, nowMs: number | undefined): string {
  const [stage, ...otherStages] = request.currentStages;
  switch (request.state) {
    case "approval":
      return isApproving ? "Approving" : (request.gate?.prompt ?? "Waiting for approval");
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
      if (otherStages.length > 0) return request.currentStages.map(describePlace).join(", ");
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
  isApproving,
}: {
  request: RequestItem;
  isDone: boolean;
  isApproving: boolean;
}) {
  const { stages, subAgents, currentStages, agents } = request;
  // Once everything is over, how it was split up is only of interest in the chat.
  const showSubAgents = subAgents && (!isDone || subAgents.active.length > 0);
  const place = !stages && !showSubAgents && !isDone && currentStages.map(describePlace).join(", ");
  return (
    <>
      {stages && <StageTrack steps={isApproving ? withAnswerSent(stages) : stages} />}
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
  isApproving,
  onApprove,
}: {
  request: RequestItem;
  hasProgressColumn: boolean;
  isDone?: boolean;
  isSampleMode: boolean;
  nowMs: number;
  canApprove: boolean;
  isApproving: boolean;
  onApprove: (request: RequestItem) => void;
}) {
  const { icon: Icon, className } = isApproving
    ? REQUEST_ICONS.working
    : REQUEST_ICONS[request.state];
  const href = chatRoute(request.id);
  // Agents write these in Markdown, and a row shows plain text.
  const description = isDone
    ? ""
    : // How long sample data has been working is made up.
      describe(request, isApproving, isSampleMode ? undefined : nowMs).replaceAll("`", "");
  const action = isDone ? undefined : ACTIONS[request.state];
  const isWaiting = request.state === "approval" && !isApproving;
  const showApprove = isWaiting && canApprove && request.gate !== undefined;
  const waitingAt = isWaiting ? request.currentStages.find((stage) => stage.path.length > 0) : undefined;

  return (
    <li
      className={cn(
        "relative grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-3 border-b border-border py-3.5 last:border-b-0",
        isWaiting && "border-l-2 border-l-signal bg-signal-surface px-3",
        !isDone && "sm:grid-cols-[1rem_minmax(0,1fr)_auto_auto]",
        hasProgressColumn &&
          "lg:grid-cols-[1rem_minmax(0,1fr)_18.75rem_4.5rem_5.25rem] lg:grid-rows-[auto_auto_1fr]",
      )}
    >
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
        <RowProgress request={request} isDone={isDone} isApproving={isApproving} />
      </div>
      {description && (
        <div className="col-start-2 row-start-3 mt-0.5 text-[13px] leading-relaxed break-words text-muted-foreground">
          <p className="line-clamp-2">{description}</p>
          {waitingAt && <p className="font-mono text-xs">{describePlace(waitingAt)}</p>}
        </div>
      )}
      <span
        className={cn(
          "col-start-3 row-start-1 flex justify-end gap-2 pt-px font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums",
          (action || isWaiting) && "sm:row-span-3 sm:self-center",
          hasProgressColumn && "lg:col-start-4 lg:row-span-3 lg:self-center",
          hasProgressColumn && isDone && "lg:col-span-2",
        )}
      >
        {isDone && <DoneNote request={request} />}
        {formatAge(request.since, nowMs)}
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
              onClick={() => onApprove(request)}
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
    </li>
  );
}
