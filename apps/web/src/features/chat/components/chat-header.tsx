import { ArrowLeft, ChevronDown, FileCode2, FileDiff, FolderInput, Info, Workflow } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useWorkspaceView } from "@/components/workspace-view";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import type { RequestState } from "@/lib/requests";
import { cn } from "@/lib/utils";
import { type Chat, repoName } from "../utils/build-chat";

const STATUS: Record<RequestState, string> = {
  approval: "Needs you",
  stalled: "Stalled",
  failed: "Failed",
  pr: "PR ready",
  working: "Working",
  stopping: "Stopping",
  queued: "Queued",
  stopped: "Stopped",
  done: "Done",
};

export type ChatPanel = "changes" | "details" | "stages" | "factory";

export function ChatHeader({
  chat,
  headerStart,
  workflow,
  map,
  panel,
  changes,
  onFactory,
  onMove,
  onToggle,
}: {
  chat: Chat;
  headerStart?: ReactNode;
  workflow: boolean;
  map?: ReactNode;
  panel: ChatPanel | null;
  changes: { files: number; additions: number; deletions: number };
  onFactory?: () => void;
  onMove?: () => void;
  onToggle: (panel: ChatPanel) => void;
}) {
  const { simple, docked } = useWorkspaceView();
  const { request, repoSpec } = chat;
  const { title, agents, state, stages } = request;
  const repo = repoName(repoSpec);
  const kind = chat.blueprintRunId ? "Blueprint" : workflow ? "Workflow" : "Agent Run";
  const back = (
    <Button
      asChild
      size="icon"
      variant="ghost"
      className={cn("text-muted-foreground", docked && "hidden")}
    >
      <Link href={HOME_ROUTE} aria-label="All runs">
        <ArrowLeft />
      </Link>
    </Button>
  );
  const tools = (
    <div className="ml-auto flex shrink-0 items-center gap-0.5 @lg:gap-1">
      {map}
      {!simple && onFactory && (
        <Button
          variant="ghost"
          className="px-2 text-xs text-muted-foreground"
          aria-expanded={panel === "factory"}
          title={stages ? "Blueprint and factory files" : "Factory files and Blueprint"}
          onClick={onFactory}
        >
          {stages ? <Workflow /> : <FileCode2 />}
          <span className="@max-lg:sr-only">{stages ? "Blueprint" : "Factory"}</span>
        </Button>
      )}
      <Button
        variant={simple ? "outline" : "ghost"}
        className={cn(
          "px-2 text-xs",
          simple && "font-sans @max-lg:border-transparent",
          !changes.files && "text-muted-foreground",
        )}
        aria-expanded={panel === "changes"}
        title="Changes"
        onClick={() => onToggle("changes")}
      >
        <FileDiff className={simple ? undefined : "@lg:hidden"} />
        <span className="@max-lg:sr-only">Changes</span>
        {simple ? (
          changes.files > 0 && (
            <span className="rounded-sm bg-secondary px-1 font-mono text-[11px] @max-lg:sr-only">
              {changes.files}
            </span>
          )
        ) : (
          <>
            {changes.additions > 0 && (
              <span className="font-mono text-xs text-status-ok @max-lg:sr-only">
                +{changes.additions.toLocaleString()}
              </span>
            )}
            {changes.deletions > 0 && (
              <span className="font-mono text-xs text-status-fail @max-lg:sr-only">
                −{changes.deletions.toLocaleString()}
              </span>
            )}
          </>
        )}
      </Button>
      {!simple && onMove && (
        <Button
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="Move run to factory"
          title="Move run to factory"
          onClick={onMove}
        >
          <FolderInput />
        </Button>
      )}
      <Button
        size="icon"
        variant="ghost"
        className="text-muted-foreground"
        aria-label="Details"
        title="Details"
        aria-expanded={panel === "details"}
        onClick={() => onToggle("details")}
      >
        <Info />
      </Button>
    </div>
  );
  if (simple) {
    const statusLabel = request.isOpeningPr ? "Opening PR" : STATUS[state];
    const status = (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium",
          state === "approval" || state === "stalled"
            ? "text-status-warn"
            : state === "failed"
              ? "text-status-fail"
              : state === "done" || state === "pr"
                ? "text-status-ok"
                : "text-muted-foreground",
        )}
      >
        <span aria-hidden className="size-1.5 rounded-full bg-current" />
        {statusLabel}
      </span>
    );
    return (
      <header className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 border-b border-border px-2 pt-1 pb-2.5 @2xl:gap-x-3 @2xl:px-5 @2xl:py-4 [@media(max-height:40rem)]:py-1 [@media(max-height:30rem)]:flex">
        <div className="@2xl:row-span-2">{back}</div>
        <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground [@media(max-height:30rem)]:hidden">
          <span className="shrink-0">{kind}</span>
          {repo && (
            <span className="truncate" title={repo}>
              / {repo}
            </span>
          )}
        </p>
        <div className="flex justify-end @2xl:row-span-2 [@media(max-height:30rem)]:order-last [@media(max-height:30rem)]:ml-auto">
          {tools}
        </div>
        <div className="col-span-full flex min-w-0 items-center gap-3 px-2 @2xl:col-span-1 @2xl:px-0">
          <h1
            className="min-w-0 line-clamp-2 text-base font-semibold tracking-tight break-words @2xl:text-xl [@media(max-height:40rem)]:line-clamp-1"
            title={title}
          >
            {title}
          </h1>
          {stages ? (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto px-1 font-sans @2xl:ml-0"
              aria-label={`${statusLabel}, All stages`}
              title="All stages"
              aria-expanded={panel === "stages"}
              onClick={() => onToggle("stages")}
            >
              {status}
              <ChevronDown className="text-muted-foreground" />
            </Button>
          ) : (
            <span className="ml-auto shrink-0 @2xl:ml-0 [@media(max-height:30rem)]:sr-only">
              {status}
            </span>
          )}
        </div>
      </header>
    );
  }
  return (
    <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 sm:gap-2 sm:px-3">
      {headerStart}
      {back}
      <div className="flex min-w-0 flex-col lg:pl-1 @3xl:flex-row @3xl:items-baseline @3xl:gap-3">
        <h1 className="min-w-0 truncate font-sans leading-5 font-medium text-foreground" title={title}>
          {title}
        </h1>
        <p className="flex min-w-0 gap-3 font-mono text-[11px] leading-4 text-muted-foreground @3xl:shrink-0 @3xl:text-xs">
          {repo && <span className="hidden shrink-0 @lg:inline">{repo}</span>}
          {agents && (
            <span className="truncate" title={agents}>
              <span className="sr-only">Agent: </span>
              {agents}
            </span>
          )}
        </p>
      </div>
      {tools}
    </header>
  );
}
