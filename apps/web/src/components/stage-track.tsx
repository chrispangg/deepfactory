import {
  Check,
  Circle,
  CircleAlert,
  CircleDot,
  CircleX,
  Clock,
  Loader2,
  type LucideIcon,
  Minus,
  Square,
} from "lucide-react";
import { describeMarks, getTrackMarks, type StageState, type StageStep } from "@/lib/stages";
import { cn } from "@/lib/utils";

const STAGE_ICONS: Record<StageState, { icon: LucideIcon; className: string }> = {
  done: { icon: Check, className: "text-emerald-400" },
  skipped: { icon: Minus, className: "text-zinc-500" },
  todo: { icon: Circle, className: "text-zinc-600" },
  approval: { icon: CircleDot, className: "text-amber-400" },
  failed: { icon: CircleX, className: "text-rose-400" },
  stalled: { icon: CircleAlert, className: "text-amber-400" },
  working: { icon: Loader2, className: "text-zinc-100 motion-safe:animate-spin" },
  stopping: { icon: Loader2, className: "text-zinc-400 motion-safe:animate-spin" },
  queued: { icon: Clock, className: "text-zinc-400" },
  stopped: { icon: Square, className: "text-zinc-400" },
};

export function StageIcon({ state, className }: { state: StageState; className?: string }) {
  const { icon: Icon, className: color } = STAGE_ICONS[state];
  return <Icon className={cn("size-3.5 shrink-0", color, className)} aria-hidden />;
}

/** A Blueprint's top level as a line of icons that names only where the work is. */
export function StageTrack({ steps, className }: { steps: StageStep[]; className?: string }) {
  const marks = getTrackMarks(steps);
  return (
    <span className={cn("flex min-w-0 items-center text-[13px]", className)}>
      <span className="sr-only">Stages: {describeMarks(marks)}</span>
      {marks.map((mark, index) => (
        <span
          key={mark.key}
          aria-hidden
          title={mark.note ? `${mark.label}: ${mark.note}` : mark.label}
          className={cn("flex items-center", mark.isCurrent ? "min-w-0" : "shrink-0")}
        >
          {index > 0 && <span className="mx-1 h-px w-2.5 shrink-0 bg-zinc-700" />}
          <StageIcon state={mark.state} />
          {mark.isCurrent && (
            <span className="ml-1.5 truncate font-medium text-zinc-100">{mark.label}</span>
          )}
          {mark.key === "finished" && <span className="ml-1.5 text-zinc-400">{mark.label}</span>}
        </span>
      ))}
    </span>
  );
}
