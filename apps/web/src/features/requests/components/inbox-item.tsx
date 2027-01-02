import { ArrowRight, ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { chatRoute } from "@/lib/control-plane-routes";
import type { RequestItem, RequestState } from "@/lib/requests";

const actions: Record<RequestState, string> = {
  approval: "Open",
  stalled: "Check run",
  failed: "Review failure",
  pr: "Open",
  working: "Follow",
  stopping: "Follow",
  queued: "Follow",
  stopped: "Open",
  done: "Open",
};

/** Keep the next action in sight. Reveal the real questions and stage controls on demand. */
export function InboxItem({
  request,
  icon,
  description,
  age,
  isDone,
  isSettled,
  progress,
  settleButton,
  waitingCount,
  decisions,
}: {
  request: RequestItem;
  icon: ReactNode;
  description: string;
  age: string;
  isDone: boolean;
  isSettled: boolean;
  progress: ReactNode;
  settleButton: ReactNode;
  waitingCount: number;
  decisions: ReactNode;
}) {
  // The public demo starts with a recorded approval and a prefilled launch form.
  const [reviewing, setReviewing] = useState(!!process.env.NEXT_PUBLIC_DEMO_REQUEST);
  const href = chatRoute(request.id);
  const stage = request.currentStages[0];
  const note =
    waitingCount > 1
      ? `${waitingCount} stages need approval`
      : description ||
        (request.state === "failed" ? "Failed" : request.state === "stopped" ? "Stopped" : "Finished");
  const context = [request.repository, request.blueprintRunId ? "Blueprint" : "Agent run", stage?.label]
    .filter(Boolean)
    .join(" · ");
  const reviewingSingle = reviewing && decisions && waitingCount === 1;
  const reviewLabel = reviewing
    ? "Close review"
    : waitingCount > 1
      ? "Review approvals"
      : "Review approval";
  const showProgress = !!(request.stages?.length || request.agents || request.subAgents);
  const meta = (
    <span className="min-w-0 truncate">
      {isSettled && (
        <>
          <span className="font-medium text-foreground">Settled</span> ·{" "}
        </>
      )}
      {context}
      {age && <span className="sm:hidden"> · {age}</span>}
    </span>
  );
  return (
    <div className="grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-3 sm:grid-cols-[1rem_minmax(0,1fr)_auto_8.25rem_2rem] sm:items-center">
      <span className="mt-1 self-start">{icon}</span>
      <div className="min-w-0">
        <Link
          href={href}
          className="line-clamp-2 text-[15px] leading-[1.4] font-medium break-words underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:underline focus-visible:outline-none"
        >
          {request.title}
        </Link>
        {!reviewingSingle && (
          <p className="mt-1 line-clamp-2 text-[13px] leading-5 break-words text-muted-foreground">
            {note}
            {isDone && request.pr && (
              <a
                href={request.pr.url}
                className="relative z-10 ml-1 text-status-ok hover:underline"
                target="_blank"
                rel="noreferrer"
              >
                {request.pr.number ? `PR #${request.pr.number}` : "Open PR"}
              </a>
            )}
          </p>
        )}
        <div className="mt-1 text-xs text-muted-foreground">
          {showProgress ? (
            <details className="group relative z-10 w-fit max-w-full">
              <summary className="flex min-h-6 cursor-pointer list-none items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal">
                {meta}
                <ChevronDown className="size-3 shrink-0 group-open:rotate-180" aria-hidden />
              </summary>
              <div className="space-y-2 overflow-hidden py-2">{progress}</div>
            </details>
          ) : (
            meta
          )}
        </div>
      </div>
      <time
        dateTime={request.since}
        className="hidden text-xs text-muted-foreground tabular-nums sm:block"
      >
        {age}
      </time>
      <div className="relative z-10 col-start-2 row-start-2 -mb-1 flex w-fit items-center text-xs font-medium sm:col-start-4 sm:row-start-1 sm:mb-0 sm:justify-self-end sm:text-[13px]">
        {decisions ? (
          <Button
            type="button"
            variant="ghost"
            aria-label={`${reviewLabel}: ${request.title}`}
            aria-expanded={reviewing}
            onClick={() => setReviewing(!reviewing)}
            className="h-9 px-0 font-sans text-xs hover:bg-transparent hover:text-signal-text sm:text-[13px]"
          >
            {reviewLabel}
            {reviewing ? <ChevronUp /> : <ArrowRight />}
          </Button>
        ) : request.pr && !isDone && request.state === "pr" ? (
          <a
            href={request.pr.url}
            target="_blank"
            rel="noreferrer"
            className="flex h-9 items-center gap-1.5 rounded-sm outline-none hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal"
          >
            Review PR <ExternalLink className="size-3.5" aria-hidden />
            <span className="sr-only">for {request.title} (opens in a new tab)</span>
          </a>
        ) : (
          <Link
            href={href}
            aria-label={`${actions[request.state]}: ${request.title}`}
            className="flex h-9 items-center gap-1.5 rounded-sm outline-none hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal"
          >
            {actions[request.state]} <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        )}
      </div>
      <div className="col-start-3 row-start-1 -mt-1.5 sm:col-start-5 sm:mt-0">{settleButton}</div>
      {reviewing && decisions && (
        <div className="relative z-10 col-span-full mt-2 rounded-md border border-border bg-card px-3 py-2 text-[13px] leading-relaxed text-foreground sm:col-start-2 [&>ul]:border-t-0">
          {decisions}
          <Link
            className="inline-flex min-h-8 items-center gap-1 font-medium text-foreground hover:underline"
            href={href}
          >
            Open conversation <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        </div>
      )}
    </div>
  );
}
