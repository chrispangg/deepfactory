import { describeSubAgents, type SubAgentProgress } from "@/lib/requests";
import { cn } from "@/lib/utils";

export function SubAgentProgressBar({
  progress,
  className,
}: {
  progress: SubAgentProgress;
  className?: string;
}) {
  return (
    <span
      className={cn("flex min-w-0 items-center gap-2.5 font-mono text-xs text-muted-foreground", className)}
    >
      <span aria-hidden className="h-1 w-20 shrink-0 overflow-hidden bg-border">
        <span
          className="block h-full bg-foreground"
          style={{ width: `${(progress.finished / progress.total) * 100}%` }}
        />
      </span>
      <span className="min-w-0 tabular-nums">{describeSubAgents(progress)}</span>
    </span>
  );
}
