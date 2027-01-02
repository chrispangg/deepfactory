import { Bot, Sparkles, UserRound, Workflow } from "lucide-react";
import { cn } from "@/lib/utils";

const icons = { user: UserRound, agent: Bot, main: Workflow, manager: Sparkles };

/** A shared byline for run transcripts and the private Factory Manager conversation. */
export function MessageSpeaker({
  name,
  at,
  kind,
  note,
}: {
  name: string;
  at: string;
  kind: keyof typeof icons;
  note?: string;
}) {
  const Icon = icons[kind];
  const date = new Date(at);
  return (
    <h3 className="flex items-center gap-2 text-[13px] font-semibold">
      <span
        className={cn(
          "shrink-0 rounded-md p-1",
          kind === "main" || kind === "manager" ? "bg-signal-surface text-signal-text" : "bg-secondary",
        )}
      >
        <Icon aria-hidden className="size-4" />
      </span>
      <span className="min-w-0 truncate" title={name}>
        {name}
      </span>
      {Number.isFinite(date.getTime()) && (
        <time
          dateTime={at}
          title={date.toLocaleString()}
          className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground"
        >
          {date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
        </time>
      )}
      {note && <span className="text-xs font-normal text-muted-foreground">{note}</span>}
    </h3>
  );
}
