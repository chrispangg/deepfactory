import {
  Check,
  CircleDot,
  CircleX,
  Clock,
  GitPullRequest,
  Loader2,
  type LucideIcon,
  Square,
} from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ADMIN_ROUTES, runRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestItem, type RequestState } from "../utils/requests";

const ICONS: Record<RequestState, { icon: LucideIcon; className: string }> = {
  approval: { icon: CircleDot, className: "text-amber-400" },
  failed: { icon: CircleX, className: "text-rose-400" },
  pr: { icon: GitPullRequest, className: "text-emerald-400" },
  working: { icon: Loader2, className: "text-zinc-300 motion-safe:animate-spin" },
  stopping: { icon: Loader2, className: "text-zinc-400 motion-safe:animate-spin" },
  queued: { icon: Clock, className: "text-zinc-400" },
  stopped: { icon: Square, className: "text-zinc-500" },
  done: { icon: Check, className: "text-zinc-500" },
};

const ACTIONS: Partial<Record<RequestState, string>> = { pr: "Review", failed: "Open" };

function describe(request: RequestItem, isApproving: boolean): string {
  switch (request.state) {
    case "approval":
      return isApproving ? "Approving" : (request.gate?.prompt ?? "Waiting for approval");
    case "failed":
      return request.errorMessage ?? "The run failed";
    case "pr": {
      const name = request.pr?.number ? `PR #${request.pr.number}` : "The PR";
      const files = request.filesChanged;
      return files > 0
        ? `${name} is ready. ${files} ${files === 1 ? "file" : "files"} changed.`
        : `${name} is ready.`;
    }
    case "working":
      return request.stageName ? `Working on ${request.stageName}` : "Working";
    case "stopping":
      return "Stopping";
    case "queued":
      return "Waiting to start";
    default:
      return "";
  }
}

export function requestHref(request: RequestItem): string {
  return request.runId
    ? runRoute(request.runId)
    : `${ADMIN_ROUTES.blueprint}?task=${encodeURIComponent(request.id)}`;
}

function DoneNote({ request }: { request: RequestItem }) {
  if (request.state === "failed") return <span className="text-rose-300">Failed</span>;
  if (request.state === "stopped") return <span>Stopped</span>;
  if (!request.pr) return null;
  return (
    <a
      href={request.pr.url}
      target="_blank"
      rel="noreferrer"
      className="relative z-10 underline-offset-4 hover:text-zinc-200 hover:underline"
    >
      {request.pr.number ? `#${request.pr.number}` : "PR"}
      <span className="sr-only"> (opens the pull request)</span>
    </a>
  );
}

export function RequestRow({
  request,
  isDone = false,
  nowMs,
  canApprove,
  isApproving,
  onApprove,
}: {
  request: RequestItem;
  isDone?: boolean;
  nowMs: number;
  canApprove: boolean;
  isApproving: boolean;
  onApprove: (request: RequestItem) => void;
}) {
  const { icon: Icon, className } = isApproving ? ICONS.working : ICONS[request.state];
  const href = requestHref(request);
  // Agents write these in Markdown, and a row shows plain text.
  const description = isDone ? "" : describe(request, isApproving).replaceAll("`", "");
  const action = isDone ? undefined : ACTIONS[request.state];

  return (
    <li className="relative flex gap-3 border-b border-zinc-800/80 py-3.5 last:border-b-0">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${className}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <Link
          href={href}
          className={`text-sm break-words underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:underline focus-visible:outline-none ${
            isDone ? "text-zinc-400" : "font-medium text-zinc-100"
          }`}
        >
          {request.title}
        </Link>
        {description && (
          <p className="mt-0.5 line-clamp-2 text-[13px] leading-relaxed break-words text-zinc-400">
            {description}
          </p>
        )}
        {request.state === "approval" && !isApproving && (
          <div className="relative z-10 mt-2.5 flex w-fit gap-2">
            {canApprove && request.gate && (
              <Button
                className="bg-emerald-500 px-3 text-[13px] text-zinc-950 hover:bg-emerald-400"
                aria-label={`Approve: ${request.title}`}
                onClick={() => onApprove(request)}
              >
                Approve
              </Button>
            )}
            <Button asChild variant="outline" className="px-3 text-[13px]">
              <Link href={href} aria-label={`Open: ${request.title}`}>
                Open
              </Link>
            </Button>
          </div>
        )}
      </div>
      <div
        className={`flex shrink-0 items-start gap-3 text-[13px] text-zinc-500 ${action ? "sm:items-center" : ""}`}
      >
        <span className="flex gap-2 pt-px whitespace-nowrap tabular-nums">
          {isDone && <DoneNote request={request} />}
          {formatAge(request.since, nowMs)}
        </span>
        {action && (
          <Button asChild variant="outline" className="relative z-10 hidden px-3 text-[13px] text-zinc-200 sm:flex">
            <Link href={href} aria-label={`${action}: ${request.title}`}>
              {action}
            </Link>
          </Button>
        )}
      </div>
    </li>
  );
}
