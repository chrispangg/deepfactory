import { ListTree } from "lucide-react";
import { Fragment } from "react";
import { StageIcon, StageTrack } from "@/components/stage-track";
import { SubAgentProgressBar } from "@/components/sub-agent-progress";
import { useWorkspaceView } from "@/components/workspace-view";
import { formatDuration } from "@/lib/format-duration";
import type { SubAgentProgress } from "@/lib/requests";
import {
  countCurrent,
  describePlace,
  describeStep,
  getCurrentSteps,
  getTrackMarks,
  type StageStep,
} from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";

/** With more stages at work than this, say how many. The outline names them. */
const MAX_NAMED = 3;

/** A Blueprint's top level, where the work is inside it, and how far its sub-agents are. */
export function StageStrip({
  steps,
  subAgents,
  isTimed,
  isOutlineOpen,
  onToggleOutline,
  onShowSubAgents,
}: {
  steps?: StageStep[];
  subAgents?: SubAgentProgress;
  /** False for sample data, whose clock stopped long ago. */
  isTimed: boolean;
  isOutlineOpen: boolean;
  onToggleOutline: () => void;
  onShowSubAgents: () => void;
}) {
  const { simple } = useWorkspaceView();
  const current = steps ? getCurrentSteps(steps) : [];
  const nowMs = useLiveClock(isTimed && current.some((step) => step.state === "working"));

  const nested = current.filter((step) => step.path.length > 0);
  // In Simple the run status opens All stages. Keep parallel work and sub-agents visible.
  const showTrack = steps && !simple;
  if (!showTrack && !nested.length && !subAgents) return null;

  const workedFor = (step: StageStep) =>
    isTimed && step.state === "working" && step.startedAt
      ? formatDuration(nowMs - Date.parse(step.startedAt))
      : "";
  const marks = steps ? getTrackMarks(steps) : [];
  // Few names fit beside a panel, and more of them need the whole width.
  const isNarrowOnly = marks.length <= 4 ? "@2xl:hidden" : "@4xl:hidden";
  const isWideOnly = marks.length <= 4 ? "hidden @2xl:flex" : "hidden @4xl:flex";

  return (
    <section
      aria-label="Progress"
      className="@container relative shrink-0 border-b border-border bg-card/50 px-4 font-mono text-xs"
    >
      {showTrack && (
        <div className="flex h-10 items-center gap-3">
          <StageTrack steps={steps} className={isNarrowOnly} />
          <ol
            aria-label="Stages"
            className={cn("min-w-0 items-center gap-2.5 whitespace-nowrap", isWideOnly)}
          >
            {marks.map((mark, index) => {
              const step = current.find(({ name }) => name === mark.key);
              const note = [mark.note, step && workedFor(step)].filter(Boolean).join(", ");
              return (
                <Fragment key={mark.key}>
                  {index > 0 && <li aria-hidden className="h-px w-4 shrink-0 bg-border" />}
                  <li
                    aria-current={mark.isCurrent ? "step" : undefined}
                    className={cn("flex items-center gap-1.5", mark.label.length > 12 && "min-w-0")}
                  >
                    <StageIcon state={mark.state} />
                    <span
                      title={mark.label}
                      className={cn(
                        "truncate",
                        mark.isCurrent
                          ? mark.state === "approval"
                            ? "font-semibold text-signal-text"
                            : "font-semibold text-foreground"
                          : mark.state === "done"
                            ? "text-foreground/80"
                            : "text-muted-foreground",
                      )}
                    >
                      {mark.label}
                    </span>
                    {mark.state === "done" && mark.key !== "finished" && (
                      <span className="sr-only">done</span>
                    )}
                    {mark.state === "todo" && mark.key !== "more" && (
                      <span className="sr-only">still to come</span>
                    )}
                    {note && <span className="shrink-0 text-muted-foreground tabular-nums">{note}</span>}
                  </li>
                </Fragment>
              );
            })}
          </ol>
          <button
            type="button"
            aria-expanded={isOutlineOpen}
            onClick={onToggleOutline}
            className={cn(
              "ml-auto flex h-8 shrink-0 items-center gap-1.5 rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal",
              // On a phone the whole strip opens the stages.
              "max-lg:after:absolute max-lg:after:inset-0",
            )}
          >
            <ListTree className="size-3.5" aria-hidden />
            <span className="max-lg:sr-only">All stages</span>
          </button>
        </div>
      )}
      {(nested.length > 0 || subAgents) && (
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-6 gap-y-1.5",
            showTrack ? "-mt-0.5 pb-2.5" : "py-2.5",
          )}
        >
          {nested.length > MAX_NAMED
            ? countCurrent(current).map(({ state, text }) => (
                <p key={state} className="flex items-center gap-1.5 text-foreground">
                  <StageIcon state={state} />
                  {text}
                </p>
              ))
            : nested.map((step) => {
            const note = [describeStep(step), workedFor(step)].filter(Boolean).join(", ");
            return (
              <p key={step.name} className="flex min-w-0 items-baseline gap-1.5 text-muted-foreground">
                <StageIcon state={step.state} className="self-center max-sm:mt-px max-sm:self-start" />
                <span className="min-w-0">
                  {describePlace(step, nested).slice(0, -step.label.length)}
                  <span className="font-medium text-foreground">{step.label}</span>
                  {note && <span className="tabular-nums"> {note}</span>}
                  {step.sentBackBy && `. Sent back by ${step.sentBackBy}`}
                </span>
              </p>
            );
          })}
          {subAgents && (
            <button
              type="button"
              onClick={onShowSubAgents}
              title="See the sub-agents under Details"
              className="relative z-1 flex items-center rounded-md underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-signal"
            >
              <SubAgentProgressBar progress={subAgents} className="text-foreground/85" />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
