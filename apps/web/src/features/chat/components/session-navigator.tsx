"use client";

import { ArrowRight, ChevronsRight, History, ListTree, Workflow } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceView } from "@/components/workspace-view";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type { ChatSession, SessionNavigation } from "../utils/session-navigation";
import { sessionDuration, SessionList, type SessionMode } from "./session-list";
import { SessionStatusIcon } from "./session-status";
import { WorkflowMap } from "./workflow-graph";

function SessionElapsed({ item, isTimed }: { item: ChatSession; isTimed: boolean }) {
  const now = useLiveClock(isTimed && item.status === "running");
  const duration = sessionDuration(item, isTimed ? now : undefined);
  return duration ? (
    <span className="shrink-0 font-mono text-xs text-muted-foreground">{duration}</span>
  ) : null;
}

/** One reader for workflow and Blueprint sessions. Only navigation changes in the compact layout. */
export function SessionNavigator({
  navigation,
  current,
  isTimed,
  renderHeader,
  children,
}: {
  navigation?: SessionNavigation;
  current?: ChatSession;
  isTimed: boolean;
  renderHeader: (map: ReactNode) => ReactNode;
  children: (handoffs: ReactNode) => ReactNode;
}) {
  const router = useRouter();
  const { simple } = useWorkspaceView();
  const container = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [compact, setCompact] = useState(false);
  const [mode, setMode] = useState<SessionMode>("sessions");
  const [focusHref, setFocusHref] = useState<string>();
  const [dialog, setDialog] = useState<"list" | "map">("list");
  const [open, setOpen] = useState(false);
  const enabled = !!navigation && !!current;
  const inlineHandoffs = simple && !!current?.transcript;
  const showCompactTitle =
    compact && enabled && current !== navigation.root && (inlineHandoffs || !current.inputs.length);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element || !enabled) return;
    // The Runs sidebar is resizable. An open diff also reduces the room for navigation.
    const measure = () => setCompact(element.clientWidth < 650);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled]);

  const show = (next: "list" | "map") => {
    opener.current = document.activeElement as HTMLElement;
    setDialog(next);
    setOpen(true);
  };
  const changeMode = (next: SessionMode, focus?: ChatSession) => {
    setMode(next);
    setFocusHref(focus?.href);
  };
  const openList = (next: SessionMode, focus?: ChatSession) => {
    changeMode(next, focus);
    if (compact) show("list");
  };
  const focus = navigation?.items.find((item) => item.href === focusHref);
  const choose = (item: ChatSession) => {
    setOpen(false);
    if (focus && focus !== item && !focus.inputs.includes(item.href)) setFocusHref(undefined);
  };
  const navigate = (item: ChatSession) => {
    choose(item);
    if (item !== current) router.push(item.href, { scroll: false });
  };
  const list = enabled && (
    <SessionList
      navigation={navigation}
      current={current}
      mode={mode}
      focus={focus}
      isTimed={isTimed}
      onMode={changeMode}
      onNavigate={choose}
    />
  );
  const handoffs = enabled && current.inputs.length > 0 && (
    <Button
      size="sm"
      variant="ghost"
      className={cn(
        "px-1.5 font-sans",
        inlineHandoffs ? "-ml-1.5 text-muted-foreground" : "text-signal-text",
      )}
      onClick={() => openList("timeline", current)}
    >
      <ChevronsRight />
      {current.inputs.length} {current.inputs.length === 1 ? "handoff" : "handoffs"}
    </Button>
  );
  const mapButton = (
    <Button
      variant={compact ? "ghost" : "outline"}
      size="sm"
      className="font-sans"
      aria-label="Workflow map"
      aria-haspopup="dialog"
      onClick={() => show("map")}
    >
      <Workflow />
      {compact ? "Map" : "Workflow map"}
    </Button>
  );
  return (
    <>
      {renderHeader(simple && enabled && !compact && mapButton)}
      <div ref={container} className="flex min-h-0 flex-1">
        {enabled && !compact && !(open && dialog === "list") && (
          <div
            className={cn(
              "shrink-0 border-r border-border",
              simple ? "w-[clamp(14rem,26vw,20rem)]" : "w-64",
            )}
          >
            {list}
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          {enabled && compact && (
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-1">
              <Button
                size="sm"
                variant="ghost"
                className="min-w-0 shrink font-sans"
                aria-haspopup="dialog"
                onClick={() => openList("sessions")}
              >
                <ListTree />
                <span className={cn(showCompactTitle && "[@media(max-height:40rem)]:sr-only")}>
                  Sessions
                </span>
                {showCompactTitle && (
                  <span className="hidden truncate [@media(max-height:40rem)]:block">
                    {current.label}
                  </span>
                )}
                <span
                  className={cn(
                    "text-muted-foreground",
                    showCompactTitle && "[@media(max-height:40rem)]:sr-only",
                  )}
                >
                  {navigation.items.indexOf(current) + 1}/{navigation.items.length}
                </span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="font-sans"
                aria-haspopup="dialog"
                onClick={() => openList("timeline")}
              >
                <History />
                Timeline
              </Button>
              {mapButton}
            </div>
          )}
          {enabled && (!compact || current !== navigation.root) && (
            <div
              className={cn(
                "flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5",
                showCompactTitle && "[@media(max-height:40rem)]:hidden",
                simple &&
                  "mx-auto min-h-12 w-full max-w-[44rem] border-none px-4 py-0 text-[15px] relative after:absolute after:inset-x-4 after:bottom-0 after:h-px after:bg-border sm:min-h-16 sm:text-lg",
                "[@media(max-height:30rem)]:min-h-9 [@media(max-height:30rem)]:py-0",
              )}
            >
              <h2
                aria-live="polite"
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-2.5 font-medium",
                  simple && "font-semibold tracking-tight",
                )}
              >
                <span className="min-w-0 truncate" title={current.label}>
                  {current.label}
                </span>
                {current !== navigation.root && (
                  <SessionStatusIcon status={current.status} withLabel={simple || !compact} />
                )}
              </h2>
              {simple && current !== navigation.root && (
                <SessionElapsed item={current} isTimed={isTimed} />
              )}
              {!inlineHandoffs && handoffs}
              {!simple && !compact && mapButton}
            </div>
          )}
          {/* Size the composer relative to the space left after the run and session controls. */}
          <div className="flex min-h-0 flex-1 flex-col [container-type:size]">
            {children(inlineHandoffs ? handoffs : null)}
          </div>
        </div>
        {enabled && (
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogContent
              className={cn(
                "grid max-h-[90dvh] min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-3",
                dialog === "map"
                  ? "sm:max-w-[min(92vw,70rem)]"
                  : "h-[80dvh] bg-card p-0 pt-4 sm:max-w-md",
              )}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                opener.current?.focus({ preventScroll: true });
              }}
            >
              <DialogTitle
                className={cn("pr-10 font-sans text-base font-medium", dialog !== "map" && "pl-4")}
              >
                {dialog === "map" ? "Workflow map" : "Choose a session"}
              </DialogTitle>
              <DialogDescription className="sr-only">
                Select a session to open its conversation.
              </DialogDescription>
              {dialog === "map" ? (
                <WorkflowMap maps={navigation.maps} current={current} onSelect={navigate} />
              ) : (
                <div className="min-h-0 overflow-hidden rounded-b-lg border-t border-border">
                  {list}
                </div>
              )}
            </DialogContent>
          </Dialog>
        )}
      </div>
    </>
  );
}

/** Link the outcome to its recipients, and surface the next actionable step in the main chat. */
export function SessionDestinations({
  navigation,
  current,
}: {
  navigation: SessionNavigation;
  current: ChatSession;
}) {
  const { root, items } = navigation;
  if (current === root && navigation.maps[0]?.source === "blueprint") return null;
  const actionable =
    items.slice(1).find((item) => item.status === "approval" || item.status === "failed") ??
    items.slice(1).find((item) => item.status === "running");
  const targets =
    current === root
      ? actionable
        ? [actionable]
        : []
      : items.filter((item) => item.inputs.includes(current.href));
  if (!targets.length) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {targets.map((target) => (
        <Link
          key={target.href}
          href={target.href}
          scroll={false}
          prefetch={false}
          className="inline-flex min-w-0 items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-signal"
        >
          <SessionStatusIcon status={target.status} />
          <span className="min-w-0 truncate">
            {current !== root && "Next · "}
            {target.label}
          </span>
          <ArrowRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        </Link>
      ))}
    </div>
  );
}
