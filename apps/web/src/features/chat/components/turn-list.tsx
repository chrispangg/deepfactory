import { ChevronRight, Loader2, TriangleAlert } from "lucide-react";
import { memo, type ReactNode } from "react";
import { describeVisit } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { formatDuration } from "@/lib/format-duration";
import { cn } from "@/lib/utils";
import {
  type Activity,
  splitTurn,
  type Turn,
  type TurnLead,
  type TurnStage,
} from "../utils/build-chat";
import {
  describeRunningStep,
  describeSteps,
  summarizeInput,
  type ToolStep,
} from "../utils/describe-steps";
import { InlineCode, Markdown } from "./markdown";

const SUMMARY_CLASS =
  "flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded text-[13px] text-zinc-400 outline-none hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-500 [&::-webkit-details-marker]:hidden";

function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <details className="group/fold">
      <summary className={SUMMARY_CLASS}>
        <ChevronRight
          className="size-3.5 shrink-0 text-zinc-500 transition-transform group-open/fold:rotate-90"
          aria-hidden
        />
        <span className="min-w-0 truncate py-0.5">{label}</span>
      </summary>
      {children}
    </details>
  );
}

function Output({ label, text, isError }: { label: string; text: string; isError?: boolean }) {
  return (
    <div>
      <p className="mb-1 text-xs text-zinc-500">{label}</p>
      <pre
        tabIndex={0}
        aria-label={label}
        className={cn(
          "max-h-72 overflow-auto rounded-md bg-zinc-900/70 p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]",
          isError ? "text-rose-300" : "text-zinc-300",
        )}
      >
        {text}
      </pre>
    </div>
  );
}

function ToolCall({ step }: { step: ToolStep }) {
  const target = summarizeInput(step.input);
  return (
    <li>
      <details>
        <summary className={SUMMARY_CLASS}>
          <span className={cn("shrink-0", step.isError && "text-rose-300")}>
            {step.name}
            {step.isError && " failed"}
          </span>
          {target && <span className="min-w-0 truncate font-mono text-xs text-zinc-500">{target}</span>}
        </summary>
        <div className="space-y-2.5 py-2">
          <Output label="Input" text={JSON.stringify(step.input ?? {}, null, 2)} />
          {step.output !== undefined && (
            <Output label="Output" text={step.output || "(empty)"} isError={step.isError} />
          )}
        </div>
      </details>
    </li>
  );
}

function ActivityList({ items }: { items: Activity[] }) {
  return items.map((item) => {
    switch (item.kind) {
      case "text":
        return <Markdown key={item.id} text={item.text} />;
      case "error":
        return (
          <p key={item.id} className="font-mono text-xs leading-5 break-words text-rose-300">
            {item.text}
          </p>
        );
      case "warning":
        return (
          <p key={item.id} className="flex gap-2 text-[13px] leading-5 text-amber-300">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              <span className="sr-only">Warning: </span>
              {item.text}
            </span>
          </p>
        );
      default:
        return (
          <Fold key={item.id} label={<InlineCode text={describeSteps(item.steps)} />}>
            <ul className="mt-1.5 ml-[7px] space-y-1 border-l border-zinc-800 pl-3.5">
              {item.steps.map((step) => (
                <ToolCall key={step.id} step={step} />
              ))}
            </ul>
          </Fold>
        );
    }
  });
}

export function UserBubble({
  text,
  note,
  pending = false,
  children,
}: {
  text: string;
  note?: string;
  pending?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-end gap-1.5">
      <h3 className="sr-only">You said</h3>
      <p
        className={cn(
          "max-w-[85%] rounded-2xl px-3.5 py-2 whitespace-pre-wrap [overflow-wrap:anywhere]",
          pending
            ? "border border-dashed border-zinc-700 text-zinc-300"
            : "bg-zinc-800/80 text-zinc-100",
        )}
      >
        {text}
      </p>
      {(note || children) && (
        <div className="flex items-center gap-3 text-xs text-zinc-400">
          {note}
          {children}
        </div>
      )}
    </div>
  );
}

function Lead({ lead }: { lead: TurnLead }) {
  if (lead.kind === "message") {
    return <UserBubble text={lead.text} note={lead.unsent ? "Not sent" : undefined} />;
  }
  const by = lead.by ? ` by ${lead.by}` : "";
  const question = lead.question && (
    <div className="mb-4 border-l-2 border-zinc-700 pl-3 text-zinc-400">
      <Markdown text={lead.question} />
    </div>
  );
  if (lead.answer === "approved") {
    return (
      <div>
        {question}
        <p className="text-[13px] text-zinc-400">Approved{by}</p>
        {lead.note && (
          <div className="mt-3">
            <UserBubble text={lead.note} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div>
      {question}
      <UserBubble
        text={lead.note || lead.answer}
        note={lead.answer === "revise" ? `Changes requested${by}` : `Answered${by}`}
      />
    </div>
  );
}

/** Where the outline of stages sends someone who picks a run's stage. */
export function stageHeadingId(runId: string): string {
  return `stage-${runId}`;
}

export function StageHeading({ stage }: { stage: TurnStage }) {
  return (
    <div className="flex items-center gap-3 pt-1 text-xs text-zinc-400 after:h-px after:min-w-4 after:flex-1 after:bg-zinc-800">
      <h3
        id={stageHeadingId(stage.runId)}
        tabIndex={-1}
        className="scroll-mt-5 rounded outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
      >
        {[stage.label, describeVisit(stage.visit)].filter(Boolean).join(", ")}
      </h3>
      {stage.agent && <p className="min-w-0 break-words text-zinc-500">{stage.agent}</p>}
    </div>
  );
}

export const TurnList = memo(function TurnList({
  turns,
  isOpen,
}: {
  turns: Turn[];
  /** Whether the last turn still has its work in view. */
  isOpen: boolean;
}) {
  return turns.map((turn, index) => {
    const isCurrent = isOpen && index === turns.length - 1;
    const { work, closing } = isCurrent ? { work: [], closing: turn.activity } : splitTurn(turn);
    const duration = Date.parse(turn.endedAt) - Date.parse(turn.startedAt);
    return (
      <div key={turn.id} className="space-y-4">
        {turn.lead && <Lead lead={turn.lead} />}
        {turn.stage && <StageHeading stage={turn.stage} />}
        {work.length > 0 && (
          <Fold label={`Worked for ${formatDuration(duration)}`}>
            <div className="mt-3 ml-[7px] space-y-4 border-l border-zinc-800 pl-3.5">
              <ActivityList items={work} />
            </div>
          </Fold>
        )}
        <ActivityList items={closing} />
      </div>
    );
  });
});

/** What is happening now, with how long the current tool call has been going. */
export function LiveLine({
  label,
  step,
  isTimed,
}: {
  label: string;
  step?: ToolStep;
  /** False for sample data, whose clock stopped long ago. */
  isTimed: boolean;
}) {
  const nowMs = useLiveClock(isTimed && step !== undefined);
  return (
    <p className="flex min-w-0 items-center gap-2 text-[13px] text-zinc-300">
      <Loader2 className="size-3.5 shrink-0 text-zinc-400 motion-safe:animate-spin" aria-hidden />
      <span className="min-w-0 truncate">
        {step ? <InlineCode text={describeRunningStep(step)} /> : label}
      </span>
      {step && isTimed && (
        <span className="shrink-0 text-zinc-500 tabular-nums">
          {formatDuration(nowMs - Date.parse(step.startedAt))}
        </span>
      )}
    </p>
  );
}
