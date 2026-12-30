"use client";

import {
  ChevronRight,
  CircleDot,
  CircleX,
  Loader2,
  MessageSquare,
  Sparkles,
  Terminal,
} from "lucide-react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ActivityItem, RunScenario } from "../utils/workbench-model";

export type ActivityView = "activity" | "logs";

function ItemIcon({ item }: { item: ActivityItem }) {
  const base = "size-3.5 shrink-0";
  switch (item.kind) {
    case "user":
      return <MessageSquare className={cn(base, "text-muted-foreground")} aria-hidden />;
    case "agent":
      return <Sparkles className={cn(base, "text-signal-text")} aria-hidden />;
    case "tool":
      return <Terminal className={cn(base, "text-muted-foreground")} aria-hidden />;
    case "system":
      return <CircleDot className={cn(base, "text-signal-text")} aria-hidden />;
    case "error":
      return <CircleX className={cn(base, "text-status-fail")} aria-hidden />;
  }
}

function ActivityRow({ item }: { item: ActivityItem }) {
  const icon = (
    <span
      className={cn(
        "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-background",
        item.kind === "error" && "border-status-fail/40 bg-status-fail-surface",
        item.kind === "user" && "bg-secondary",
      )}
    >
      <ItemIcon item={item} />
    </span>
  );

  if (item.kind === "tool") {
    return (
      <li className="flex items-start gap-3">
        {icon}
        <details className="group min-w-0 flex-1 rounded-md border border-border bg-card">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal focus-visible:outline-none [&::-webkit-details-marker]:hidden">
            <ChevronRight
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
              aria-hidden
            />
            <span className="min-w-0 truncate text-foreground">{item.title}</span>
            {item.meta && (
              <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
                {item.meta}
              </span>
            )}
          </summary>
          {item.details && item.details.length > 0 && (
            <ul className="space-y-1 border-t border-border px-3 py-2 font-mono text-[11px] leading-5 text-muted-foreground">
              {item.details.map((detail, index) => (
                <li key={index} className="break-words">
                  {detail}
                </li>
              ))}
            </ul>
          )}
        </details>
      </li>
    );
  }

  if (item.kind === "system") {
    return (
      <li className="flex items-start gap-3">
        {icon}
        <div className="min-w-0 flex-1 py-0.5">
          <p className="text-xs text-muted-foreground">{item.body}</p>
          {item.meta && (
            <p className="mt-0.5 font-mono text-[10px] text-muted-foreground/80">{item.meta}</p>
          )}
        </div>
      </li>
    );
  }

  if (item.kind === "error") {
    return (
      <li className="flex items-start gap-3">
        {icon}
        <div className="min-w-0 flex-1 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2.5">
          {item.title && (
            <p className="font-mono text-xs font-semibold text-status-fail">{item.title}</p>
          )}
          {item.body && (
            <p className="mt-1 font-mono text-[11px] leading-5 break-words whitespace-pre-wrap text-foreground">
              {item.body}
            </p>
          )}
          {item.meta && (
            <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">{item.meta}</p>
          )}
        </div>
      </li>
    );
  }

  return (
    <li className="flex items-start gap-3">
      {icon}
      <div
        className={cn(
          "min-w-0 flex-1 rounded-md border border-border px-3 py-2.5",
          item.kind === "user" ? "bg-secondary/50" : "bg-card",
        )}
      >
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <span className="font-mono text-[10px] tracking-wide text-muted-foreground uppercase">
            {item.kind === "user" ? "You" : "Agent"}
          </span>
          {item.meta && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{item.meta}</span>
          )}
        </div>
        {item.body && (
          <div className="text-xs leading-relaxed">
            <Markdown text={item.body} />
          </div>
        )}
      </div>
    </li>
  );
}

export function ActivityStream({
  scenario,
  view,
  onViewChange,
}: {
  scenario: RunScenario;
  view: ActivityView;
  onViewChange: (view: ActivityView) => void;
}) {
  return (
    <section className="flex min-w-0 flex-col rounded-md border border-border bg-card">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <h2 className="font-mono text-xs font-semibold text-foreground">Activity</h2>
          <span className="font-mono text-[10px] text-muted-foreground">live stream</span>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Activity view">
          <Button
            size="xs"
            variant={view === "activity" ? "secondary" : "ghost"}
            aria-pressed={view === "activity"}
            onClick={() => onViewChange("activity")}
          >
            Conversation
          </Button>
          <Button
            size="xs"
            variant={view === "logs" ? "secondary" : "ghost"}
            aria-pressed={view === "logs"}
            onClick={() => onViewChange("logs")}
          >
            Logs
          </Button>
        </div>
      </div>

      {view === "logs" ? (
        <div className="min-w-0 p-3">
          <pre
            tabIndex={0}
            aria-label="Raw run logs"
            className="max-h-[32rem] overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-[11px] leading-5 text-foreground"
          >
            {scenario.logs.join("\n")}
          </pre>
          <p className="mt-2 font-mono text-[10px] text-muted-foreground">
            Raw normalized events for this run. Prototype preview.
          </p>
        </div>
      ) : (
        <ol className="space-y-4 p-3 sm:p-4">
          {scenario.activity.map((item) => (
            <ActivityRow key={item.id} item={item} />
          ))}
          {scenario.live && (
            <li className="flex items-center gap-3">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-background">
                <Loader2
                  className="size-3.5 text-signal-text motion-safe:animate-spin"
                  aria-hidden
                />
              </span>
              <p role="status" className="font-mono text-xs text-muted-foreground">
                {scenario.live}
              </p>
            </li>
          )}
        </ol>
      )}
    </section>
  );
}
