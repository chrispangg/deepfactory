import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  History,
  MessageSquare,
  Search,
  X,
} from "lucide-react";
import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatDuration } from "@/lib/format-duration";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type { ChatSession, SessionNavigation } from "../utils/session-navigation";
import { SessionStatusIcon, sessionStatusLabel } from "./session-status";

export type SessionMode = "sessions" | "timeline";

export function sessionDuration(item: ChatSession, now?: number) {
  const duration =
    item.durationMs ??
    (now !== undefined && item.startedAt && item.status === "running"
      ? now - Date.parse(item.startedAt)
      : undefined);
  return duration !== undefined && Number.isFinite(duration) ? formatDuration(duration) : undefined;
}

function moment(item: ChatSession) {
  if (item.status === "running") return "Live";
  if (!item.at) return "";
  const date = new Date(item.at);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : "";
}

function groupSessions(items: ChatSession[]) {
  const groups: Array<{ label: string; items: ChatSession[] }> = [];
  for (const item of items) {
    const label = item.group ?? "Sessions";
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

export function SessionList({
  navigation,
  current,
  mode,
  focus,
  isTimed,
  onMode,
  onNavigate,
}: {
  navigation: SessionNavigation;
  current: ChatSession;
  mode: SessionMode;
  focus?: ChatSession;
  isTimed: boolean;
  onMode: (mode: SessionMode) => void;
  onNavigate: (item: ChatSession) => void;
}) {
  const { items, root } = navigation;
  const [search, setSearch] = useState<string>();
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const list = useRef<HTMLDivElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const index = items.indexOf(current);
  const timeline = mode === "timeline";
  const query = timeline ? undefined : search?.toLowerCase().trim();
  const matches = (item: ChatSession) =>
    !query ||
    [item.label, item.subtitle, item.group, item.hint, sessionStatusLabel(item.status)].some((value) =>
      value?.toLowerCase().includes(query),
    );
  const visible = items.slice(1).filter(matches);
  const matchCount = visible.length + Number(matches(root));
  const now = useLiveClock(isTimed && items.some((s) => s.status === "running"), 1000);
  const moments = !timeline
    ? []
    : focus
      ? [...items.filter((item) => focus.inputs.includes(item.href)), focus]
      : [
          root,
          ...items
            .slice(1)
            .sort(
              (a, b) => (a.at ? Date.parse(a.at) : Infinity) - (b.at ? Date.parse(b.at) : Infinity),
            ),
        ];

  useLayoutEffect(() => {
    if (!list.current) return;
    if (focus && current === focus) list.current.scrollTop = 0;
    else list.current.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [mode, current.href, focus?.href]);

  const closeSearch = () => {
    setSearch(undefined);
    searchButton.current?.focus();
  };
  const select = (item: ChatSession) => {
    setSearch(undefined);
    onNavigate(item);
  };
  const row = (item: ChatSession) => {
    const active = current === item;
    const duration = sessionDuration(item, isTimed ? now : undefined);
    const secondary = [item.subtitle, duration].filter(Boolean).join(" · ");
    return (
      <Link
        key={item.href}
        href={item.href}
        scroll={false}
        prefetch={false}
        onNavigate={() => select(item)}
        aria-current={active ? "page" : undefined}
        title={[item.label, item.hint, sessionStatusLabel(item.status), timeline && item.summary]
          .filter(Boolean)
          .join(" · ")}
        className={cn(
          "relative flex min-w-0 items-start gap-2.5 rounded-md px-2 py-2 text-left text-[13px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-signal focus-visible:ring-inset",
          active ? "bg-signal-surface text-foreground" : "text-foreground/85 hover:bg-muted",
          item === root && !timeline && "items-center",
        )}
        style={
          !timeline && item.depth && item.depth > 1
            ? { marginLeft: Math.min(3, item.depth - 1) * 12 }
            : undefined
        }
      >
        <span
          className={cn(
            "relative z-10 flex shrink-0 items-center rounded-full",
            timeline && (active ? "bg-signal-surface" : "bg-card"),
            (item !== root || timeline) && "mt-0.5",
          )}
        >
          {item === root ? (
            <MessageSquare className="size-4" aria-hidden />
          ) : (
            <SessionStatusIcon status={item.status} />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 font-medium", timeline ? "break-words" : "truncate")}>
              {item.label}
            </span>
            {timeline && (
              <time dateTime={item.at} className="shrink-0 font-mono text-[10px] text-muted-foreground">
                {moment(item)}
              </time>
            )}
          </span>
          {timeline ? (
            <span className="mt-0.5 line-clamp-3 text-xs leading-[1.125rem] break-words text-muted-foreground">
              {item === root
                ? item.summary
                : [item.subtitle, item.summary || sessionStatusLabel(item.status)].join(" · ")}
            </span>
          ) : (
            <span
              className={cn("block truncate text-xs text-muted-foreground", item === root && "sr-only")}
            >
              {secondary}
            </span>
          )}
        </span>
        {active && !timeline && (
          <ChevronRight className="size-3.5 shrink-0 self-center text-signal-text" aria-hidden />
        )}
      </Link>
    );
  };

  return (
    <nav aria-label="Workflow sessions" className="flex h-full min-h-0 min-w-0 flex-col bg-card">
      <div
        role="group"
        aria-label="Session navigation"
        className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2"
      >
        {(["sessions", "timeline"] as const).map((key) => (
          <Button
            key={key}
            size="sm"
            variant="ghost"
            className={cn(
              "h-full rounded-none px-2 font-sans",
              mode === key ? "border-b-2 border-b-signal" : "text-muted-foreground",
            )}
            aria-pressed={mode === key}
            onClick={() => {
              setSearch(undefined);
              onMode(key);
            }}
          >
            {key === "sessions" ? (
              <>
                Sessions <span className="text-muted-foreground">{items.length}</span>
              </>
            ) : (
              <>
                <History />
                Timeline
              </>
            )}
          </Button>
        ))}
        <Button
          ref={searchButton}
          variant="ghost"
          size="icon-sm"
          className="ml-auto text-muted-foreground"
          aria-label="Find a session"
          title="Find a session"
          aria-expanded={search !== undefined}
          onClick={() => {
            if (search !== undefined) return closeSearch();
            onMode("sessions");
            setSearch("");
          }}
        >
          <Search />
        </Button>
      </div>
      {!timeline && search !== undefined && (
        <div className="mx-2 mt-2 flex shrink-0 items-center gap-1 rounded-md border border-border bg-background pl-2 focus-within:border-signal">
          <input
            autoFocus
            aria-label="Search sessions"
            placeholder="Session, agent or status"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-xs outline-none"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                closeSearch();
              }
            }}
          />
          <Button size="icon-sm" variant="ghost" aria-label="Close search" onClick={closeSearch}>
            <X />
          </Button>
        </div>
      )}
      {!timeline && matches(root) && (
        <div className="shrink-0 border-b border-border p-2">{row(root)}</div>
      )}
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {timeline ? (
          <>
            {focus && (
              <div className="mb-1 px-2 py-1 text-xs break-words text-muted-foreground">
                Handoffs to <strong className="font-medium text-foreground">{focus.label}</strong>
              </div>
            )}
            <ol
              aria-label="Run timeline"
              className="relative space-y-1 before:absolute before:inset-y-5 before:left-[15px] before:border-l before:border-border-strong"
            >
              {moments.map((item) => (
                <li key={item.href}>{row(item)}</li>
              ))}
            </ol>
          </>
        ) : (
          <>
            {groupSessions(visible).map(({ label, items: group }) => {
              const key = group[0]!.href;
              const canToggle = !query && group.length > 1;
              const hidden = canToggle && collapsed.has(key);
              const heading = (
                <span className="min-w-0 truncate" title={label}>
                  {label}
                </span>
              );
              return (
                <div key={key} className="mb-3">
                  <div className="px-2 py-1 font-mono text-[11px] font-medium text-muted-foreground">
                    {canToggle ? (
                      <button
                        type="button"
                        aria-expanded={!hidden}
                        className="flex w-full items-center gap-1.5 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
                        onClick={() => {
                          const next = new Set(collapsed);
                          if (hidden) next.delete(key);
                          else next.add(key);
                          setCollapsed(next);
                        }}
                      >
                        {heading}
                        <span className="ml-auto">{group.length}</span>
                        {hidden ? (
                          <ChevronRight className="size-3" />
                        ) : (
                          <ChevronDown className="size-3" />
                        )}
                      </button>
                    ) : (
                      <div className="flex">{heading}</div>
                    )}
                  </div>
                  {group.filter((item) => !hidden || item === current).map(row)}
                </div>
              );
            })}
            {!visible.length && !matches(root) && (
              <p role="status" className="px-2 py-4 text-xs text-muted-foreground">
                No matching sessions
              </p>
            )}
            {items.length === 1 && !query && (
              <p className="px-2 py-3 text-xs text-muted-foreground">No steps recorded yet.</p>
            )}
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-border px-2 py-1.5 text-muted-foreground">
        {!query &&
          ([-1, 1] as const).map((direction) => {
            const target = items[index + direction];
            const label = direction === -1 ? "Previous session" : "Next session";
            const arrow = direction === -1 ? <ChevronUp /> : <ChevronDown />;
            return target ? (
              <Button key={direction} asChild size="icon" variant="ghost">
                <Link
                  href={target.href}
                  scroll={false}
                  prefetch={false}
                  onNavigate={() => select(target)}
                  aria-label={label}
                  title={`${label} · ${target.label}`}
                >
                  {arrow}
                </Link>
              </Button>
            ) : (
              <Button key={direction} size="icon" variant="ghost" disabled aria-label={label}>
                {arrow}
              </Button>
            );
          })}
        {query ? (
          <span role="status" className="p-2 text-xs">
            {matchCount} {matchCount === 1 ? "match" : "matches"}
          </span>
        ) : focus && timeline ? (
          <Button
            variant="link"
            size="sm"
            className="ml-auto px-1 font-sans text-signal-text"
            onClick={() => onMode("timeline")}
          >
            Show full timeline
          </Button>
        ) : (
          <span className="ml-auto pr-1 font-mono text-[11px]">
            {index + 1} of {items.length}
          </span>
        )}
      </div>
    </nav>
  );
}
