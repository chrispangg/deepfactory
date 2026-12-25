import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { StageIcon } from "@/components/stage-track";
import { describeOwnAgent, summarizeAgents } from "@/lib/agents";
import { formatDuration } from "@/lib/format-duration";
import {
  describeGroupState,
  describeStep,
  describeVisit,
  getCurrentSteps,
  getLeafSteps,
  type StageStep,
} from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type { RunRecord } from "@/types/api";

const ROW_CLASS = "flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left";
const BUTTON_CLASS =
  "outline-none hover:bg-zinc-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-500";

interface OutlineContext {
  /** How long each stage's runs took, by stage name. */
  durations: ReadonlyMap<string, number>;
  /** The agent of each stage's latest run, by run ID. Empty when they are all the same. */
  agents: ReadonlyMap<string, string>;
  nowMs?: number;
  canSelect: (step: StageStep) => boolean;
  onSelect: (step: StageStep) => void;
}

function Label({ step }: { step: StageStep }) {
  const isCurrent = getCurrentSteps([step]).length > 0;
  return (
    <span
      className={cn(
        "min-w-0 break-words",
        isCurrent
          ? "font-medium text-zinc-50"
          : step.state === "done"
            ? "text-zinc-300"
            : "text-zinc-500",
      )}
    >
      {step.label}
      {step.state === "done" && <span className="sr-only"> done</span>}
      {step.state === "todo" && <span className="sr-only"> still to come</span>}
    </span>
  );
}

function Note({ children }: { children: string }) {
  return (
    <span className="ml-auto shrink-0 pl-2 text-right text-xs text-zinc-400 tabular-nums">
      {children}
    </span>
  );
}

function Stage({ step, context }: { step: StageStep; context: OutlineContext }) {
  const { durations, agents, nowMs, canSelect, onSelect } = context;
  const agent = step.runId && agents.get(step.runId);
  const isCurrent = getCurrentSteps([step]).length > 0;
  const worked =
    step.state === "working"
      ? step.startedAt && nowMs !== undefined && nowMs - Date.parse(step.startedAt)
      : step.state === "done" && durations.get(step.name);
  const note = [
    describeStep(step) || (step.visits > 1 ? `ran ${step.visits} times` : ""),
    worked && worked >= 1000 ? formatDuration(worked) : "",
  ]
    .filter(Boolean)
    .join(", ");
  const content = (
    <>
      <StageIcon state={step.state} />
      <span className="min-w-0">
        <Label step={step} />
        {isCurrent && step.sentBackBy && (
          <span className="block text-xs text-zinc-400">Sent back by {step.sentBackBy}</span>
        )}
        {agent && <span className="block text-xs break-words text-zinc-400">{agent}</span>}
      </span>
      {note && <Note>{note}</Note>}
    </>
  );
  const rowClass = cn(ROW_CLASS, isCurrent && "bg-zinc-900");
  return (
    <li aria-current={isCurrent ? "step" : undefined}>
      {canSelect(step) ? (
        <button
          type="button"
          onClick={() => onSelect(step)}
          className={cn(rowClass, BUTTON_CLASS)}
        >
          {content}
        </button>
      ) : (
        <div className={rowClass}>{content}</div>
      )}
    </li>
  );
}

function describeGroup(leaves: StageStep[], durations: OutlineContext["durations"]): string {
  const ran = leaves.filter((leaf) => leaf.state === "done").length;
  const count = ran > 0 && ran < leaves.length ? `${ran} of ${leaves.length}` : `${leaves.length}`;
  const worked = leaves.reduce((total, leaf) => total + (durations.get(leaf.name) ?? 0), 0);
  return `${count} ${leaves.length === 1 ? "stage" : "stages"}${
    worked >= 1000 ? `, ${formatDuration(worked)}` : ""
  }`;
}

function Group({ step, context }: { step: StageStep; context: OutlineContext }) {
  const listId = useId();
  const isCurrent = getCurrentSteps([step]).length > 0;
  /** Follows the work until someone opens or closes the group. */
  const [choice, setChoice] = useState<boolean>();
  const isOpen = choice ?? isCurrent;
  const ownState = describeGroupState(step);
  return (
    <li aria-current={ownState ? "step" : undefined}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={listId}
        onClick={() => setChoice(!isOpen)}
        className={cn(ROW_CLASS, BUTTON_CLASS, ownState && "bg-zinc-900")}
      >
        {isOpen && isCurrent && !ownState ? null : <StageIcon state={step.state} />}
        <Label step={step} />
        <ChevronRight
          className={cn("size-3.5 shrink-0 text-zinc-500", isOpen && "rotate-90")}
          aria-hidden
        />
        {(ownState || !isOpen) && (
          <Note>{ownState || describeGroup(getLeafSteps([step]), context.durations)}</Note>
        )}
      </button>
      <ul
        id={listId}
        hidden={!isOpen}
        aria-label={step.label}
        className="ml-3.5 border-l border-zinc-800 pl-2"
      >
        <OutlineItems steps={step.children ?? []} context={context} />
      </ul>
    </li>
  );
}

function OutlineItems({ steps, context }: { steps: StageStep[]; context: OutlineContext }) {
  return steps.map((step) =>
    step.children ? (
      <Group key={step.name} step={step} context={context} />
    ) : (
      <Stage key={step.name} step={step} context={context} />
    ),
  );
}

/** Every stage of a Blueprint, grouped the way the factory groups them. */
export function StageOutline({
  steps,
  runs,
  isTimed,
  canSelect = () => true,
  onSelect,
}: {
  steps: StageStep[];
  runs: RunRecord[];
  /** False for sample data, whose clock stopped long ago. */
  isTimed: boolean;
  canSelect?: (step: StageStep) => boolean;
  onSelect: (step: StageStep) => void;
}) {
  const isWorking = getCurrentSteps(steps).some((step) => step.state === "working");
  const nowMs = useLiveClock(isTimed && isWorking);
  const durations = new Map<string, number>();
  for (const { stageName, startedAt, finishedAt } of runs) {
    if (!stageName || !finishedAt) continue;
    const ms = Date.parse(finishedAt) - Date.parse(startedAt);
    durations.set(stageName, (durations.get(stageName) ?? 0) + ms);
  }
  const summary = summarizeAgents(runs);
  const agents = new Map(
    runs.flatMap((run) => {
      const agent = describeOwnAgent(run, summary);
      return agent ? [[run.id, agent] as const] : [];
    }),
  );
  const context = { durations, agents, nowMs: isTimed ? nowMs : undefined, canSelect, onSelect };
  return (
    <ul aria-label="All stages" className="p-2 text-[13px]">
      <OutlineItems steps={steps} context={context} />
    </ul>
  );
}
