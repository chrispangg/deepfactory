"use client";

import { Layers } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import type { BlueprintRunSessionSummary } from "@/types/api";

/**
 * A Blueprint task's worker conversations: the Factory Foreman's root session first, then each worker's
 * session. The task overview stays one click away, and each session opens its own transcript.
 */
export function SessionStrip({
  blueprintRunId,
  sessions,
  activeSessionId,
}: {
  blueprintRunId: string;
  sessions: BlueprintRunSessionSummary[];
  activeSessionId?: string;
}) {
  if (sessions.length === 0) return null;
  const ordered = orderSessions(sessions);
  const overviewHref = `/chat?id=${encodeURIComponent(blueprintRunId)}`;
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
          "rounded-md border px-2 py-0.5",
          activeSessionId
            ? "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
            : "border-signal/60 bg-secondary text-foreground",
        )}
      >
        Overview
      </Link>
      {ordered.map(({ session, depth }) => {
        const active = session.id === activeSessionId;
        const stages = session.stageNames.join(" › ");
        const tokens = session.tokens.toLocaleString();
        const cost = `$${session.costUsd.toFixed(session.costUsd < 0.01 && session.costUsd > 0 ? 4 : 2)}`;
        return (
          <Link
            key={session.id}
            href={hrefOf(session.id)}
            aria-current={active ? "page" : undefined}
            title={[
              session.isRoot ? `${session.workerName} (Factory Foreman)` : session.workerName,
              stages,
              session.model,
              session.tokens > 0 ? `${tokens} tokens` : undefined,
              session.costUsd > 0 ? cost : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
            style={{ marginLeft: `${depth * 0.75}rem` }}
            className={cn(
              "flex max-w-full min-w-0 items-center gap-1.5 rounded-md border px-2 py-0.5",
              active
                ? "border-signal/60 bg-secondary text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
            )}
          >
            {session.isRoot && <Layers className="size-3 shrink-0" aria-hidden />}
            <span className="truncate">
              {session.isRoot ? "Factory Foreman" : session.workerName}
            </span>
            {stages && <span className="hidden truncate opacity-70 sm:inline">{stages}</span>}
            {session.model && (
              <span className="hidden truncate opacity-60 lg:inline">{session.model}</span>
            )}
            {session.tokens > 0 && (
              <span className="hidden font-mono opacity-60 2xl:inline">
                {tokens} tok{session.costUsd > 0 ? ` · ${cost}` : ""}
              </span>
            )}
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

/** Parents first, each child indented beneath its parent, oldest first within a level. */
function orderSessions(
  sessions: BlueprintRunSessionSummary[],
): Array<{ session: BlueprintRunSessionSummary; depth: number }> {
  const byParent = new Map<string, BlueprintRunSessionSummary[]>();
  const ids = new Set(sessions.map((session) => session.id));
  for (const session of sessions) {
    const parent =
      session.parentSessionId && ids.has(session.parentSessionId) ? session.parentSessionId : "";
    byParent.set(parent, [...(byParent.get(parent) ?? []), session]);
  }
  for (const list of byParent.values()) {
    list.sort(
      (a, b) => Number(Boolean(b.isRoot)) - Number(Boolean(a.isRoot)) || a.startedAt.localeCompare(b.startedAt),
    );
  }
  const ordered: Array<{ session: BlueprintRunSessionSummary; depth: number }> = [];
  const seen = new Set<string>();
  const visit = (key: string, depth: number) => {
    for (const session of byParent.get(key) ?? []) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      ordered.push({ session, depth });
      visit(session.id, depth + 1);
    }
  };
  visit("", 0);
  for (const session of sessions) {
    if (!seen.has(session.id)) ordered.push({ session, depth: 0 });
  }
  return ordered;
}
