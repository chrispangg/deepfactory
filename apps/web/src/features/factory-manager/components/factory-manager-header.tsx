import { ArrowLeft, FolderGit2, Lock, PanelRightOpen, Plus, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { formatFactoryRepoLabel } from "@/components/new-factory-dialog";
import { Button } from "@/components/ui/button";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type { FactoryDetailResponse, FactoryRole } from "@/types/api";

/** Keep the private conversation and the shared Factory context distinct on small screens. */
export function FactoryManagerHeader({
  detail,
  headerStart,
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
  organizationName?: string;
  teamName?: string;
  factoryRole?: FactoryRole | null;
  accessHref?: string;
  /** Sample data has no stream. */
  streamConnected?: boolean;
  onNewFactory?: () => void;
  /** Omitted when the panels are already beside the conversation. */
  onOpenPanels?: () => void;
}) {
  const { factory: workspace } = detail;
  const shortScreen = useMediaQuery("(max-height: 30rem)");
  const shortHeader = !!onOpenPanels && shortScreen;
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
          </div>
        </header>
      )}
      <div
        className={cn(
          "flex min-h-10 min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 overflow-y-auto border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-[11px]",
          shortHeader ? "flex-1 flex-nowrap overflow-x-auto" : "max-h-[25dvh]",
        )}
      >
        {headerStart && <div className="flex items-center">{headerStart}</div>}
        <nav
          aria-label="Factory breadcrumb"
          className={cn(
            "flex min-w-0 items-center gap-1 truncate",
            shortHeader ? "shrink-0" : "max-md:max-w-[calc(100%-7rem)]",
          )}
        >
          {organizationName && (
            <span className="hidden items-center gap-1 sm:inline-flex">
              <span className="truncate text-muted-foreground">{organizationName}</span>
              <span className="text-muted-foreground">/</span>
            </span>
          )}
          {teamName && (
            <span className="hidden items-center gap-1 sm:inline-flex">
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
        <span
          data-testid="private-manager-context"
          title="Your Factory Manager chat is private. Tasks, Library, Repos, and Runs are shared with Factory members."
          className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-border px-1 py-0.5 text-[10px] text-muted-foreground"
        >
          <Lock className="size-3 text-signal-text" aria-hidden />
          Private to you
        </span>
        <div
          className={cn(
            "contents",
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
                shortHeader ? "shrink-0" : "max-md:shrink-0 md:flex-wrap",
              )}
            >
              {workspace.repos.map((repo, idx) => (
                <li
                  key={`${formatFactoryRepoLabel(repo)}-${idx}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-foreground"
                >
                  <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="max-w-[16rem] truncate">{formatFactoryRepoLabel(repo)}</span>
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
    </div>
  );
}
