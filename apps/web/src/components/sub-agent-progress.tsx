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
      className={cn("flex min-w-0 items-center gap-2.5 text-[13px] text-zinc-400", className)}
    >
      <span aria-hidden className="h-1 w-20 shrink-0 overflow-hidden rounded-full bg-zinc-700">
        <span
          className="block h-full bg-zinc-300"
          style={{ width: `${(progress.finished / progress.total) * 100}%` }}
        />
      </span>
      <span className="min-w-0 tabular-nums">{describeSubAgents(progress)}</span>
    </span>
  );
}
