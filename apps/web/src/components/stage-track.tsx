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
  done: { icon: Check, className: "text-status-ok" },
  skipped: { icon: Minus, className: "text-muted-foreground/70" },
  todo: { icon: Circle, className: "text-muted-foreground/60" },
  approval: { icon: CircleDot, className: "text-signal-text" },
  failed: { icon: CircleX, className: "text-status-fail" },
  stalled: { icon: CircleAlert, className: "text-status-warn" },
  working: { icon: Loader2, className: "text-foreground motion-safe:animate-spin" },
  stopping: { icon: Loader2, className: "text-muted-foreground motion-safe:animate-spin" },
  queued: { icon: Clock, className: "text-muted-foreground" },
  stopped: { icon: Square, className: "text-muted-foreground" },
};

export function StageIcon({ state, className }: { state: StageState; className?: string }) {
  const { icon: Icon, className: color } = STAGE_ICONS[state];
  return <Icon className={cn("size-3.5 shrink-0", color, className)} aria-hidden />;
}

/** A Blueprint's top level as a line of icons that names only where the work is. */
export function StageTrack({ steps, className }: { steps: StageStep[]; className?: string }) {
  const marks = getTrackMarks(steps);
  return (
    <span className={cn("flex min-w-0 items-center font-mono text-xs", className)}>
      <span className="sr-only">Stages: {describeMarks(marks)}</span>
      {marks.map((mark, index) => (
        <span
          key={mark.key}
          aria-hidden
          title={mark.note ? `${mark.label}: ${mark.note}` : mark.label}
          className={cn("flex items-center", mark.isCurrent ? "min-w-0" : "shrink-0")}
        >
          {index > 0 && <span className="mx-1 h-px w-2.5 shrink-0 bg-border" />}
          <StageIcon state={mark.state} />
          {mark.isCurrent && (
            <span className="ml-1.5 truncate font-medium text-foreground">{mark.label}</span>
          )}
          {mark.key === "finished" && (
            <span className="ml-1.5 text-muted-foreground">{mark.label}</span>
          )}
        </span>
      ))}
    </span>
  );
}
