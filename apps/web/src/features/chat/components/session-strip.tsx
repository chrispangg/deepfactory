"use client";

import { Layers } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import type { TaskSessionSummary } from "@/types/api";

/**
 * A Blueprint task's worker conversations: the foreman's root session first, then each worker's
 * session. The task overview stays one click away, and each session opens its own transcript.
 */
export function SessionStrip({
  taskId,
  sessions,
  activeSessionId,
}: {
  taskId: string;
  sessions: TaskSessionSummary[];
  activeSessionId?: string;
}) {
  if (sessions.length === 0) return null;
  const ordered = [...sessions].sort(
    (a, b) => Number(Boolean(b.isRoot)) - Number(Boolean(a.isRoot)) || a.startedAt.localeCompare(b.startedAt),
  );
  const overviewHref = `/chat?id=${encodeURIComponent(taskId)}`;
  const hrefOf = (sessionId: string) => `${overviewHref}&session=${encodeURIComponent(sessionId)}`;

  return (
    <nav
      aria-label="Sessions"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-card/40 px-4 py-1.5 font-mono text-xs"
    >
      <Link
        href={overviewHref}
        aria-current={activeSessionId ? undefined : "page"}
        className={cn(
          "rounded-[2px] border px-2 py-0.5",
          activeSessionId
            ? "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
            : "border-signal/60 bg-secondary text-foreground",
        )}
      >
        Overview
      </Link>
      {ordered.map((session) => {
        const active = session.id === activeSessionId;
        const stages = session.stageNames.join(" › ");
        return (
          <Link
            key={session.id}
            href={hrefOf(session.id)}
            aria-current={active ? "page" : undefined}
            title={[session.workerName, stages, session.model].filter(Boolean).join(" · ")}
            className={cn(
              "flex max-w-full min-w-0 items-center gap-1.5 rounded-[2px] border px-2 py-0.5",
              active
                ? "border-signal/60 bg-secondary text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {session.isRoot && <Layers className="size-3 shrink-0" aria-hidden />}
            <span className="truncate">
              {session.workerName}
              {session.isRoot ? " · foreman" : ""}
            </span>
            {stages && <span className="hidden truncate opacity-70 sm:inline">{stages}</span>}
            {session.status === "running" && (
              <span className="text-signal-text" aria-label="working">
                ●
              </span>
            )}
            {session.status === "waiting_on_gate" && (
              <span className="text-status-warn" aria-label="waiting for you">
                ●
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
