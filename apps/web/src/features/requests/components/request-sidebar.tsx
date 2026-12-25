import { BookOpen, PanelLeftClose, Plus, Search, Settings, Workflow } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useId, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { chatRoute, HOME_ROUTE, SETTINGS_ROUTE } from "@/lib/control-plane-routes";
import { describeSubAgents, groupRequests, type RequestItem } from "@/lib/requests";
import { describeStep } from "@/lib/stages";
import { cn } from "@/lib/utils";
import { useOpenedRequests } from "../hooks/use-opened-requests";
import { REQUEST_ICONS } from "./request-row";

const RECENT_DONE = 15;
const LINK_CLASS =
  "flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] text-zinc-300 outline-none hover:bg-zinc-900 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-500";

/** Where the work is, for what is still going on or waiting for someone. */
function describeProgress(request: RequestItem): string {
  const { state, currentStages, subAgents, pr } = request;
  if (request.isOpeningPr) return "Opening the PR";
  if (state === "stalled") return "Stopped responding";
  if (state === "pr" && pr?.number) return `PR #${pr.number}`;
  if (state === "working" && subAgents?.active.length) return describeSubAgents(subAgents);
  const stage = currentStages[0];
  return stage ? [stage.label, describeStep(stage)].filter(Boolean).join(", ") : "";
}

function Group({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="px-2 pb-1 text-xs text-zinc-400">
        {title}
        {count !== undefined && <span className="ml-1.5 text-zinc-500 tabular-nums">{count}</span>}
      </h2>
      <ul>{children}</ul>
    </section>
  );
}

/** The home page's list, narrowed to one line each so it fits beside a chat. */
export function RequestSidebar({
  requests,
  currentId,
  isSampleMode,
  user,
  onCollapse,
}: {
  requests: RequestItem[];
  /** The open chat's task or run ID. */
  currentId: string | null;
  isSampleMode: boolean;
  user: string | null;
  onCollapse: () => void;
}) {
  const isOpened = useOpenedRequests(requests, isSampleMode, currentId);
  const groups = useMemo(() => groupRequests(requests, isOpened), [requests, isOpened]);

  const renderItem = (request: RequestItem, showProgress = false) => {
    const progress = showProgress ? describeProgress(request) : "";
    const { icon: Icon, className } = REQUEST_ICONS[request.state];
    const isCurrent =
      currentId !== null && (request.id === currentId || request.runIds.includes(currentId));
    return (
      <li key={request.id}>
        <Link
          href={chatRoute(request.id)}
          title={request.title}
          aria-current={isCurrent ? "page" : undefined}
          className={cn(
            LINK_CLASS,
            progress && "h-auto items-start py-1.5",
            isCurrent && "bg-zinc-800/80 text-zinc-100 hover:bg-zinc-800",
          )}
        >
          <Icon className={cn("size-3.5 shrink-0", progress && "mt-0.75", className)} aria-hidden />
          <span className="min-w-0">
            <span className="block truncate">{request.title}</span>
            {progress && <span className="block truncate text-xs text-zinc-400">{progress}</span>}
          </span>
        </Link>
      </li>
    );
  };

  return (
    <aside
      aria-label="Runs"
      className="hidden w-60 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950 lg:flex"
    >
      <div className="flex h-12 shrink-0 items-center justify-between pr-2 pl-4">
        <Link href={HOME_ROUTE} className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <Workflow className="size-4 text-emerald-400" aria-hidden />
          DeepFactory
        </Link>
        <Button
          size="icon"
          variant="ghost"
          className="text-zinc-400"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={onCollapse}
        >
          <PanelLeftClose />
        </Button>
      </div>
      <nav aria-label="Runs" className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pb-3">
          <Link href={HOME_ROUTE} className={LINK_CLASS}>
            <Plus className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
            New run
          </Link>
          <Link href="/?q=" className={LINK_CLASS}>
            <Search className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
            Search
          </Link>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-2 pb-4">
          {groups.needsYou.length > 0 && (
            <Group title="Needs you" count={groups.needsYou.length}>
              {groups.needsYou.map((request) => renderItem(request, true))}
            </Group>
          )}
          {groups.working.length > 0 && (
            <Group title="Working" count={groups.working.length}>
              {groups.working.map((request) => renderItem(request, true))}
            </Group>
          )}
          {groups.done.length > 0 && (
            <Group title="Done">{groups.done.slice(0, RECENT_DONE).map((request) => renderItem(request))}</Group>
          )}
        </div>
      </nav>
      <div className="flex shrink-0 items-center gap-1 border-t border-zinc-800 p-2">
        {user && (
          <Link
            href={SETTINGS_ROUTE}
            aria-label={`Account: ${user}`}
            title={user}
            className="mx-1 flex size-7 items-center justify-center rounded-full bg-zinc-800 text-[11px] font-medium text-zinc-200 uppercase hover:bg-zinc-700"
          >
            {user.slice(0, 2)}
          </Link>
        )}
        <Link href="/docs" className={LINK_CLASS}>
          <BookOpen className="size-3.5 text-zinc-400" aria-hidden />
          Docs
        </Link>
        <Button asChild size="icon" variant="ghost" className="ml-auto text-zinc-400">
          <Link href={SETTINGS_ROUTE} aria-label="Settings" title="Settings">
            <Settings />
          </Link>
        </Button>
      </div>
    </aside>
  );
}
