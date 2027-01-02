import { Bot, ChevronRight, Loader2, TriangleAlert } from "lucide-react";
import { memo, type ReactNode, useState } from "react";
import { MessageSpeaker } from "@/components/message-speaker";
import { getAgentName } from "@/lib/agents";
import { formatDuration } from "@/lib/format-duration";
import { describeVisit } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import {
  type Activity,
  type LiveWork,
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
import { InlineCode, Markdown } from "@/components/markdown";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const SUMMARY_CLASS =
  "flex w-fit max-w-full cursor-pointer list-none items-center gap-1.5 rounded-md font-mono text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal [&::-webkit-details-marker]:hidden";

function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <details className="group/fold">
      <summary className={SUMMARY_CLASS}>
        <ChevronRight
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open/fold:rotate-90"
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
      <p className="mb-1 font-mono text-[11px] text-muted-foreground">{label}</p>
      <pre
        tabIndex={0}
        aria-label={label}
        className={cn(
          "max-h-72 overflow-auto rounded-md border border-border bg-muted p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]",
          isError ? "text-status-fail" : "text-foreground",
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
          <span className={cn("shrink-0", step.isError && "text-status-fail")}>
            {step.name}
            {step.isError && " failed"}
          </span>
          {target && (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{target}</span>
          )}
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

const SUBAGENT_STATUS_LABELS = {
  running: "Working",
  succeeded: "Finished",
  failed: "Failed",
  cancelled: "Stopped",
} as const;

function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`;
}

/** Inline subagent shown as a native chat card in the parent turn. */
function SubagentCard({ item }: { item: Extract<Activity, { kind: "subagent" }> }) {
  const [isOpen, setIsOpen] = useState(false);
  const { subagent, activities } = item;
  const title = subagent.title || subagent.prompt.split("\n")[0] || subagent.id;
  const meta = [
    getAgentName(subagent.harnessType),
    subagent.model,
    subagent.usage
      ? `${subagent.usage.inputTokens.toLocaleString()} in / ${subagent.usage.outputTokens.toLocaleString()} out`
      : undefined,
    subagent.usage?.costUsd !== undefined ? formatCost(subagent.usage.costUsd) : undefined,
  ].filter(Boolean);
  const status = subagent.status;
  const hasSummaryInTranscript = activities.some(
    (activity) => activity.kind === "text" && activity.text.trim() === (subagent.summary ?? "").trim(),
  );
  const showSummaryInTranscript = Boolean(subagent.summary && !hasSummaryInTranscript);
  const latestText = [...activities]
    .reverse()
    .find((activity) => activity.kind === "text" || activity.kind === "subagent");
  const collapsedText =
    subagent.errorMessage ??
    subagent.summary ??
    (status === "running"
      ? latestText && latestText.kind === "text"
        ? latestText.text
        : "Working in the shared workspace…"
      : undefined);

  return (
    <>
      <div className="overflow-hidden rounded-md border border-border bg-card">
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setIsOpen(true)}
          className="flex w-full items-start gap-2 px-2.5 py-2 text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-signal focus-visible:ring-inset"
        >
          <Bot className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="sr-only">Inline subagent, shared workspace. </span>
            <span className="block font-sans text-[13px] leading-5 font-medium text-foreground">
              {title}
            </span>
            {collapsedText && (
              <span
                className={cn(
                  "mt-0.5 block text-xs leading-5 break-words",
                  subagent.errorMessage ? "text-status-fail" : "text-muted-foreground",
                )}
              >
                {subagent.errorMessage && subagent.errorCode
                  ? `${subagent.errorCode}: ${collapsedText}`
                  : collapsedText}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 pt-0.5 font-mono text-[11px] whitespace-nowrap">
            <span
              className={cn(
                "flex items-center gap-1",
                status === "running"
                  ? "text-foreground"
                  : status === "failed"
                    ? "text-status-fail"
                    : status === "cancelled"
                      ? "text-status-warn"
                      : "text-muted-foreground",
              )}
            >
              {status === "running" && (
                <Loader2 className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden />
              )}
              {SUBAGENT_STATUS_LABELS[status]}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </span>
        </button>
      </div>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
          <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-11">
            <DialogTitle className="font-sans text-sm leading-5 font-medium text-foreground">
              {title}
            </DialogTitle>
            <DialogDescription className="font-mono text-[11px] leading-4">
              <span
                className={cn(
                  status === "running"
                    ? "text-foreground"
                    : status === "failed"
                      ? "text-status-fail"
                      : status === "cancelled"
                        ? "text-status-warn"
                        : "text-muted-foreground",
                )}
              >
                {SUBAGENT_STATUS_LABELS[status]}
              </span>
              {meta.length > 0 ? ` · ${meta.join(" · ")}` : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto bg-background px-4 py-4">
            <div className="space-y-4">
              {subagent.prompt && (
                <div className="flex flex-col items-end gap-1">
                  <h4 className="sr-only">Subagent prompt</h4>
                  <p className="max-w-[85%] rounded-md border border-border bg-secondary px-3 py-2 font-sans text-sm leading-5 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                    {subagent.prompt}
                  </p>
                </div>
              )}
              {activities.length > 0 && (
                <div className="space-y-4">
                  <ActivityList items={activities} />
                </div>
              )}
              {showSummaryInTranscript && subagent.summary && <Markdown text={subagent.summary} />}
              {subagent.errorMessage && (
                <p className="font-mono text-xs leading-5 break-words text-status-fail">
                  {subagent.errorCode ? `${subagent.errorCode}: ` : ""}
                  {subagent.errorMessage}
                </p>
              )}
              {activities.length === 0 && !showSummaryInTranscript && !subagent.errorMessage && (
                <p className="font-mono text-xs text-muted-foreground">No transcript recorded yet.</p>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ActivityList({ items }: { items: Activity[] }) {
  return items.map((item) => {
    switch (item.kind) {
      case "text":
        return <Markdown key={item.id} text={item.text} />;
      case "error":
        return (
          <p key={item.id} className="font-mono text-xs leading-5 break-words text-status-fail">
            {item.text}
          </p>
        );
      case "warning":
        return (
          <p key={item.id} className="flex gap-2 font-mono text-xs leading-5 text-status-warn">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">
              <span className="sr-only">Warning: </span>
              {item.text}
            </span>
          </p>
        );
      case "subagent":
        return <SubagentCard key={item.id} item={item} />;
      case "tools":
        return (
          <Fold key={item.id} label={<InlineCode text={describeSteps(item.steps)} />}>
            <ul className="mt-1.5 ml-[7px] space-y-1 border-l border-border pl-3.5">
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
          "max-w-[85%] rounded-md border px-3.5 py-2 font-sans text-sm whitespace-pre-wrap [overflow-wrap:anywhere]",
          pending
            ? "border-dashed border-border bg-transparent text-muted-foreground"
            : "border-border bg-secondary text-foreground",
        )}
      >
        {text}
      </p>
      {(note || children) && (
        <div className="flex items-center gap-3 font-mono text-xs text-muted-foreground">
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
    <div className="mb-4 border-l-2 border-signal pl-3 text-muted-foreground">
      {lead.stage && <p className="font-mono text-xs text-foreground">{lead.stage}</p>}
      <Markdown text={lead.question} />
    </div>
  );
  if (lead.answer === "approved") {
    return (
      <div>
        {question}
        <p className="font-mono text-xs text-muted-foreground">Approved{by}</p>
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

export function StageHeading({ stage, simple }: { stage: TurnStage; simple?: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center gap-3 pt-1 text-muted-foreground after:h-px after:min-w-4 after:flex-1 after:bg-border",
        simple ? "text-[13px]" : "font-mono text-[11px] tracking-wider uppercase",
      )}
    >
      <h3
        id={stage.isContinued ? undefined : stageHeadingId(stage.runId)}
        tabIndex={-1}
        className="scroll-mt-5 rounded-md font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-signal"
      >
        {[stage.label, describeVisit(stage.visit)].filter(Boolean).join(", ")}
      </h3>
      {!simple && stage.agent && (
        <p className="min-w-0 break-words text-muted-foreground">{stage.agent}</p>
      )}
    </div>
  );
}

export const TurnList = memo(function TurnList({
  turns,
  isOpen,
  isTimed,
  assignment,
  simple = false,
  handoffs,
}: {
  turns: Turn[];
  /** Whether the last turn still has its work in view. */
  isOpen: boolean;
  /** False for sample data, whose clock stopped long ago. */
  isTimed: boolean;
  /** For workflow children, distinguish messages sent by the parent from human follow-ups. */
  assignment?: { parentRunId?: string; worker: string };
  simple?: boolean;
  handoffs?: ReactNode;
}) {
  return turns.map((turn, index) => {
    const isCurrent = turn.live !== undefined || (isOpen && index === turns.length - 1);
    const { work, closing } = isCurrent ? { work: [], closing: turn.activity } : splitTurn(turn);
    const duration = Date.parse(turn.endedAt) - Date.parse(turn.startedAt);
    return (
      <div key={turn.id} className={cn("space-y-4", simple && "[&>h3]:mb-2")}>
        {turn.lead?.kind === "message" &&
        assignment?.parentRunId &&
        turn.lead.author === assignment.parentRunId ? (
          <div className="space-y-2">
            <MessageSpeaker name="Main agent" at={turn.startedAt} kind="main" />
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.lead.text}</p>
          </div>
        ) : simple && turn.lead?.kind === "message" ? (
          <div className="space-y-2">
            <MessageSpeaker
              kind="user"
              name="You"
              at={turn.startedAt}
              note={turn.lead.unsent ? "Not sent" : undefined}
            />
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.lead.text}</p>
          </div>
        ) : (
          turn.lead && <Lead lead={turn.lead} />
        )}
        {index === 0 && handoffs}
        {turn.stage && <StageHeading stage={turn.stage} simple={simple} />}
        {(assignment || (simple && !turn.stage)) && (turn.activity.length > 0 || turn.live) && (
          <MessageSpeaker
            kind="agent"
            name={assignment?.worker ?? "Agent"}
            at={turn.activity[0]?.at ?? turn.startedAt}
          />
        )}
        {work.length > 0 && (
          <Fold label={`Worked for ${formatDuration(duration)}`}>
            <div className="mt-3 ml-[7px] space-y-4 border-l border-border pl-3.5">
              <ActivityList items={work} />
            </div>
          </Fold>
        )}
        <ActivityList items={closing} />
        {turn.live && <LiveTurnLine live={turn.live} isTimed={isTimed} />}
      </div>
    );
  });
});

const LIVE_LABELS: Record<LiveWork["status"], string> = {
  queued: "Waiting to start",
  running: "Working",
  cancelling: "Stopping",
};

export function LiveTurnLine({ live, isTimed }: { live: LiveWork; isTimed: boolean }) {
  return <LiveLine label={LIVE_LABELS[live.status]} step={live.step} isTimed={isTimed} />;
}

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
    <p className="flex min-w-0 items-center gap-2 font-mono text-xs text-foreground">
      <Loader2 className="size-3.5 shrink-0 text-signal-text motion-safe:animate-spin" aria-hidden />
      <span className="min-w-0 truncate">
        {step ? <InlineCode text={describeRunningStep(step)} /> : label}
      </span>
      {step && isTimed && (
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {formatDuration(nowMs - Date.parse(step.startedAt))}
        </span>
      )}
    </p>
  );
}
