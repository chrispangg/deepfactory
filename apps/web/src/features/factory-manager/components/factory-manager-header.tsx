import { ArrowLeft, FolderGit2, Info, Lock, PanelRightOpen, Plus, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { formatFactoryRepoLabel } from "@/components/new-factory-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useWorkspaceView } from "@/components/workspace-view";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type { FactoryDetailResponse, FactoryRole } from "@/types/api";

/** Keep the private conversation and the shared Factory context distinct on small screens. */
export function FactoryManagerHeader({
  detail,
  headerStart,
  reviewToggle,
  organizationName,
  teamName,
  factoryRole,
  accessHref,
  streamConnected,
  onNewFactory,
  onOpenPanels,
}: {
  detail: Pick<FactoryDetailResponse, "factory" | "effectiveFactory">;
  headerStart?: ReactNode;
  reviewToggle?: ReactNode;
  organizationName?: string;
  teamName?: string;
  factoryRole?: FactoryRole | null;
  accessHref?: string;
  /** Sample data has no stream. */
  streamConnected?: boolean;
  onNewFactory?: () => void;
  /** Omitted when the panels are already beside the conversation, or in Simple view. */
  onOpenPanels?: () => void;
}) {
  const { factory: workspace } = detail;
  const shortScreen = useMediaQuery("(max-height: 30rem)");
  const { simple } = useWorkspaceView();
  const shortHeader = !simple && !!onOpenPanels && shortScreen;
  const privacy = (
    <span
      data-testid="private-manager-context"
      title="Your Factory Manager chat is private. Tasks, Library, Repos, and Runs are shared with Factory members."
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-muted-foreground",
        simple ? "text-xs" : "rounded-sm border border-border px-1 py-0.5 text-[10px]",
      )}
    >
      <Lock className={cn("size-3", !simple && "text-signal-text")} aria-hidden />
      Private to you
    </span>
  );
  const context = (
    <div
      className={cn(
        "flex min-w-0 shrink-0 flex-wrap gap-x-2 font-mono",
        simple
          ? "items-center gap-y-4 text-xs"
          : "min-h-10 items-center gap-y-1.5 overflow-y-auto border-b border-border bg-muted/40 px-3 py-1.5 text-[11px]",
        !simple && (shortHeader ? "flex-1 flex-nowrap overflow-x-auto" : "max-h-[25dvh]"),
      )}
    >
      {!simple && headerStart && <div className="flex items-center">{headerStart}</div>}
      <nav
        aria-label="Factory breadcrumb"
        className={cn(
          "flex min-w-0 items-center gap-1 truncate",
          simple
            ? "w-full flex-wrap whitespace-normal"
            : shortHeader
              ? "shrink-0"
              : "max-md:max-w-[calc(100%-7rem)]",
        )}
      >
        {organizationName && (
          <span
            className={cn(
              "min-w-0 items-center gap-1",
              simple ? "inline-flex" : "hidden sm:inline-flex",
            )}
          >
            <span className="truncate text-muted-foreground">{organizationName}</span>
            <span className="text-muted-foreground">/</span>
          </span>
        )}
        {teamName && (
          <span
            className={cn(
              "min-w-0 items-center gap-1",
              simple ? "inline-flex" : "hidden sm:inline-flex",
            )}
          >
            <span className="truncate text-muted-foreground">{teamName}</span>
            <span className="text-muted-foreground">/</span>
          </span>
        )}
        <span className="inline-flex items-center gap-1 truncate font-semibold text-foreground">
          {workspace.kind === "private" ? (
            <Lock className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          )}
          {workspace.name}
        </span>
        <span className="ml-1 shrink-0 rounded-sm border border-border px-1 py-0.5 text-[9px] tracking-wider text-muted-foreground uppercase">
          {workspace.kind === "private" ? "Private" : "Shared"}
        </span>
        {factoryRole && (
          <span className="shrink-0 rounded-sm border border-border px-1 py-0.5 text-[9px] tracking-wider text-muted-foreground uppercase">
            {factoryRole}
          </span>
        )}
      </nav>
      {!simple && privacy}
      <div
        className={cn(
          "contents",
          !simple &&
            !shortHeader &&
            "max-md:flex max-md:w-full max-md:items-center max-md:gap-2 max-md:overflow-x-auto",
        )}
      >
        {detail.effectiveFactory && (
          <span
            data-testid="manager-effective-factory"
            title={detail.effectiveFactory.reason}
            className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-border px-1 py-0.5 text-[10px] text-muted-foreground"
          >
            <span className="size-1.5 rounded-full bg-signal" aria-hidden />
            {detail.effectiveFactory.factoryName}
            <span className="text-muted-foreground/70">· {detail.effectiveFactory.source}</span>
          </span>
        )}
        {accessHref && (
          <Link
            href={accessHref}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-signal hover:text-foreground"
          >
            <Users className="size-3" aria-hidden />
            Members
          </Link>
        )}
        {workspace.repos.length > 0 ? (
          <ul
            aria-label="Factory repositories"
            className={cn(
              "flex items-center gap-1.5",
              simple
                ? "w-full flex-col items-start"
                : shortHeader
                  ? "shrink-0"
                  : "max-md:shrink-0 md:flex-wrap",
            )}
          >
            {workspace.repos.map((repo, idx) => (
              <li
                key={`${formatFactoryRepoLabel(repo)}-${idx}`}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-foreground"
              >
                <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                <span className={simple ? "break-all" : "max-w-[16rem] truncate"}>
                  {formatFactoryRepoLabel(repo)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-muted-foreground">
            <FolderGit2 className="size-3 shrink-0" aria-hidden />
            No repos · Docs / research factory
          </span>
        )}
        {streamConnected !== undefined && (
          <span
            className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[10px] tracking-wider text-muted-foreground uppercase"
            title={streamConnected ? "Live SSE connected" : "Reconnecting"}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                streamConnected ? "bg-status-ok" : "bg-status-warn",
              )}
            />
            {streamConnected ? "Live" : "Syncing"}
          </span>
        )}
      </div>
    </div>
  );
  const actions = (
    <div className="ml-auto flex items-center gap-0.5">
      {onNewFactory && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="New factory"
          title="New factory"
          onClick={onNewFactory}
        >
          <Plus />
        </Button>
      )}
      {simple && (
        <Dialog>
          <DialogTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className="text-muted-foreground"
              aria-label="Factory details"
              title="Factory details"
            >
              <Info />
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[85dvh] min-w-0 overflow-y-auto">
            <DialogTitle>Factory details</DialogTitle>
            <DialogDescription>
              Only you can see this conversation. Factory members share tasks, documents, repositories
              and runs.
            </DialogDescription>
            {context}
          </DialogContent>
        </Dialog>
      )}
      {!simple && onOpenPanels && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="text-muted-foreground"
          aria-label="Open panels"
          title="Open panels"
          onClick={onOpenPanels}
        >
          <PanelRightOpen />
        </Button>
      )}
    </div>
  );
  if (simple) {
    return (
      <header className="mx-auto w-full max-w-[44rem] shrink-0 px-4">
        <div className="flex items-start gap-1 border-b border-border py-5 [@media(30rem<height<=40rem)]:py-2 [@media(max-height:30rem)]:items-center [@media(max-height:30rem)]:py-1">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-[22px] font-semibold tracking-tight sm:text-[26px] [@media(max-height:40rem)]:text-lg [@media(max-height:30rem)]:sr-only">
              Factory Manager
            </h1>
            <div className="flex items-center gap-2">
              {privacy}
              {reviewToggle}
              {streamConnected === false && (
                <span role="status" className="text-xs text-status-warn">
                  Syncing
                </span>
              )}
            </div>
          </div>
          {actions}
        </div>
      </header>
    );
  }
  return (
    <div className={shortHeader ? "flex shrink-0" : "contents"}>
      {onOpenPanels && (
        <header className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 sm:gap-2 sm:px-3">
          <Button asChild size="icon" variant="ghost" className="text-foreground">
            <Link href={HOME_ROUTE} aria-label="All runs">
              <ArrowLeft />
            </Link>
          </Button>
          <span className={shortHeader ? "sr-only" : "text-[13px] font-medium"}>Factory Manager</span>
          {actions}
        </header>
      )}
      {context}
    </div>
  );
}
