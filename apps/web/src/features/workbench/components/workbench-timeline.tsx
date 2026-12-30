import { Check, CircleDot, CircleX, Clock, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { StepStatus, TimelineStep } from "../utils/workbench-model";

const STEP_TONE: Record<StepStatus, string> = {
  done: "text-status-ok",
  active: "text-foreground",
  waiting: "text-signal-text",
  failed: "text-status-fail",
  upcoming: "text-muted-foreground",
};

function StepMark({ status }: { status: StepStatus }) {
  const className = cn("size-4 shrink-0", STEP_TONE[status]);
  if (status === "done") return <Check className={className} aria-hidden />;
  if (status === "active") return <Loader2 className={cn(className, "motion-safe:animate-spin")} aria-hidden />;
  if (status === "waiting") return <CircleDot className={className} aria-hidden />;
  if (status === "failed") return <CircleX className={className} aria-hidden />;
  return <Clock className={className} aria-hidden />;
}

const STATUS_TEXT: Record<StepStatus, string> = {
  done: "Done",
  active: "In progress",
  waiting: "Waiting for you",
  failed: "Failed",
  upcoming: "Not started",
};

export function WorkbenchTimeline({ steps }: { steps: TimelineStep[] }) {
  return (
    <section aria-label="Run timeline">
      <ol className="grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border sm:grid-cols-4">
        {steps.map((step, index) => (
          <li
            key={step.id}
            aria-current={step.status === "active" || step.status === "waiting" ? "step" : undefined}
            className={cn(
              "min-w-0 bg-card p-3",
              step.status === "waiting" && "bg-signal-surface",
              step.status === "failed" && "bg-status-fail-surface",
            )}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {String(index + 1).padStart(2, "0")}
              </span>
              <StepMark status={step.status} />
              <span className="truncate font-mono text-xs font-medium text-foreground">
                {step.label}
              </span>
              {step.meta && (
                <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                  {step.meta}
                </span>
              )}
            </div>
            <p className="mt-1.5 truncate pl-1 text-xs text-muted-foreground" title={step.detail}>
              {step.detail}
            </p>
            <span className="sr-only">{STATUS_TEXT[step.status]}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
