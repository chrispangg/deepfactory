import {
  ArrowDown,
  ArrowRight,
  CircleAlert,
  CircleX,
  ExternalLink,
  FileCode2,
  FolderInput,
  GitPullRequest,
  LockKeyhole,
  Maximize2,
  Minimize2,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApprovalList } from "@/components/approval-list";
import { appendComposerDraft, Composer, type ComposerTarget } from "@/components/composer";
import { Markdown } from "@/components/markdown";
import { type QuestionAnswerInput, QuestionList } from "@/components/question-list";
import { ResizeHandle } from "@/components/resize-handle";
import { StageOutline } from "@/components/stage-outline";
import { Button } from "@/components/ui/button";
import { useWorkspaceView } from "@/components/workspace-view";
import { chatRoute, managerRoute } from "@/lib/control-plane-routes";
import { formatAge, type RequestState } from "@/lib/requests";
import { fitsBlueprint, getAllSteps, stageLabel, type StageStep, withAnswerSent } from "@/lib/stages";
import { useSessionFollowOutput } from "@/lib/use-follow-output";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  GateRecord,
  UserQuestionRecord,
} from "@/types/api";
import type { ChatActions } from "../hooks/use-chat-actions";
import { useRunFactory } from "../hooks/use-run-factory";
import type { useChatSessions } from "../hooks/use-chat-sessions";
import type { Chat } from "../utils/build-chat";
import type { ChatSource } from "../utils/chat-source";
import { describeContinue } from "../utils/continue-run";
import { sessionRoute } from "../utils/session-navigation";
import { getRaisedLimit } from "../utils/retry-task";
import { ChatHeader, type ChatPanel as Panel } from "./chat-header";
import { DetailsPanel } from "./details-panel";
import { type RunFactoryGraphProps, RunFactoryPanel, type RunFactoryTab } from "./run-factory-panel";
import { StageStrip } from "./stage-strip";
import { SessionDestinations, SessionNavigator } from "./session-navigator";
import { LiveLine, stageHeadingId, TurnList, UserBubble } from "./turn-list";
import { WorkflowJobsPanel } from "./workflow-jobs";
import { WorkflowSessionInfo, WorkflowTranscriptView } from "./workflow-transcript";

const STATE_LABELS: Record<RequestState, string> = {
  approval: "Waiting for your approval",
  stalled: "Stopped responding",
  failed: "The run failed",
  pr: "The PR is ready",
  working: "Working",
  stopping: "Stopping",
  queued: "Waiting to start",
  stopped: "Stopped",
  done: "Finished",
};

const MIN_PANEL_WIDTH = 300;
const MIN_READER_WIDTH = 360;
const RESIZE_HANDLE_WIDTH = 8;
const MIN_SPLIT_WIDTH = MIN_PANEL_WIDTH + MIN_READER_WIDTH + RESIZE_HANDLE_WIDTH;

const REVIEW_PANELS = [
  { id: "changes", label: "Changes", action: "Show file changes" },
  { id: "stages", label: "Blueprint", action: "Show Blueprint stages" },
  { id: "details", label: "Details", action: "Show session details" },
] as const;

const PANEL_LABELS: Record<Panel, string> = {
  changes: "Changes panel",
  details: "Details panel",
  stages: "Stages panel",
  factory: "Factory panel",
};

export interface ChatAnswer {
  answer: "approved" | "revise";
  note?: string;
}

interface ChatViewProps {
  chat: Chat;
  source: ChatSource;
  sessions: ReturnType<typeof useChatSessions>;
  /** The step to show first under Details, when the address names one. */
  linkedRunId?: string;
  isSampleMode: boolean;
  /** The agent a new run from here would use. */
  nextAgent?: string;
  /** False for viewers/approvers, who can read a chat but not act on runs. */
  canWrite: boolean;
  /** True for roles that can answer human approval gates. */
  canApproveGate?: boolean;
  /** True for roles that can attach this run to a factory. */
  canManageFactory?: boolean;
  /** Answers on their way to the server, by approval. */
  answering: ReadonlyMap<string, ChatAnswer>;
  changes: { files: number; additions: number; deletions: number };
  showingChildChanges: boolean;
  /** Whose changes those are, while stages that run at the same time each have their own. */
  changesBranch?: string;
  onChangesBranch: (name: string) => void;
  renderChanges: (picker: ReactNode) => ReactNode;
  /** Renders the interactive Blueprint graph inside the Factory panel. */
  renderGraph?: (props: RunFactoryGraphProps) => ReactNode;
  /** Initial Blueprint graph known before the run's full factory bundle loads. */
  fallbackGraph?: BlueprintGraphPayload;
  fallbackFactoryName?: string;
  runtime?: ControlPlaneRuntimeInfo;
  /** Shown first in the header, such as a button that brings the sidebar back. */
  headerStart?: ReactNode;
  /** Factory this run or Blueprint belongs to, when attached. */
  factory?: { id: string; name: string };
  /** Opens the "Move run to factory" dialog when the Factory Manager is enabled and the user can move work. */
  onMoveToFactory?: () => void;
  error: string | null;
  /** The last reload failed, so what's shown may be out of date. */
  isStale: boolean;
  onDismissError: () => void;
  actions: ChatActions;
  onAnswer: (gate: GateRecord, answer: ChatAnswer) => Promise<boolean>;
  /** Answers an agent's AskUserQuestion record. */
  onAnswerQuestion?: (question: UserQuestionRecord, answers: QuestionAnswerInput[]) => Promise<boolean>;
  /** IDs of questions whose answer is on its way to the server. */
  answeringQuestions?: ReadonlySet<string>;
  /** Starts a new run that carries on from a finished Blueprint. */
  onContinue: (text: string) => Promise<boolean>;
}

function retryMessage(chat: Chat): string {
  const { errorMessage } = chat.request;
  return errorMessage
    ? `The previous turn failed with: "${errorMessage}". Please diagnose the root cause and fix it.`
    : "Please retry the previous step, verify all checks pass, and summarize the result.";
}

const listFormat = new Intl.ListFormat("en-GB");

/** Says which stages carry on while others wait for an answer. */
function describeCarryOn({ branches, activeRuns }: Chat, waiting: GateRecord[]): string | undefined {
  const working = branches.filter(({ run }) => activeRuns.includes(run)).map(({ label }) => label);
  if (working.length === 0) return undefined;
  const others = `${listFormat.format(working)} ${working.length === 1 ? "carries" : "carry"} on.`;
  const only = branches.find(({ run }) => run.id === waiting[0]?.runId);
  return waiting.length === 1 && only ? `Only ${only.label} waits for this. ${others}` : others;
}

function isGitHub(url: string): boolean {
  return new URL(url).hostname === "github.com";
}

export function ChatView({
  chat,
  source,
  sessions,
  linkedRunId,
  isSampleMode,
  nextAgent,
  canWrite,
  canApproveGate = canWrite,
  canManageFactory = canWrite,
  answering,
  changes,
  showingChildChanges,
  changesBranch,
  onChangesBranch,
  renderChanges,
  renderGraph,
  fallbackGraph,
  fallbackFactoryName,
  runtime,
  headerStart,
  factory,
  onMoveToFactory,
  error,
  isStale,
  onDismissError,
  actions,
  onAnswer,
  onAnswerQuestion,
  answeringQuestions,
  onContinue,
}: ChatViewProps) {
  const { simple, docked, wide: isWideScreen } = useWorkspaceView();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [factoryTab, setFactoryTab] = useState<RunFactoryTab>("blueprint");
  const [factoryFilePath, setFactoryFilePath] = useState<string | undefined>(undefined);
  const [isExpanded, setIsExpanded] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [requestedWidth, setRequestedWidth] = useState<number>();
  const reviewOpen = panel !== null && panel !== "factory";
  useLayoutEffect(() => {
    const element = workspace.current;
    if (!element) return;
    const update = () => setAvailableWidth(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const fitsBesideChat = docked && availableWidth >= MIN_SPLIT_WIDTH;
  const split = reviewOpen && fitsBesideChat && !isExpanded;
  const coversChat = !!panel && !split;
  const maxWidth = Math.max(MIN_PANEL_WIDTH, availableWidth - MIN_READER_WIDTH - RESIZE_HANDLE_WIDTH);
  // Leave the session list visible next to the reader on a typical laptop.
  const defaultWidth =
    sessions.navigation && availableWidth >= 1_000
      ? Math.max(366, Math.round(availableWidth / 3))
      : Math.round(availableWidth * 0.43);
  const panelWidth = Math.min(maxWidth, Math.max(MIN_PANEL_WIDTH, requestedWidth ?? defaultWidth));
  const [isRetrying, setIsRetrying] = useState(false);
  const router = useRouter();
  const {
    navigation,
    current,
    transcript: workflowTranscriptState,
    reload: reloadWorkflowTranscript,
  } = sessions;
  const resolvedWorkflow = current?.transcript;
  const draftId = chat.sessionId ? sessionRoute(chat.id, { session: chat.sessionId }) : chat.id;
  const [detailsBySession, setDetailsBySession] = useState<Record<string, string | undefined>>({});
  const detailsRunId = detailsBySession[draftId] ?? (chat.sessionId ? chat.followUpRunId : linkedRunId);
  const setDetailsRunId = (id?: string) =>
    setDetailsBySession((previous) => ({ ...previous, [draftId]: id }));
  const detailsSource = resolvedWorkflow ? workflowTranscriptState.data?.source : source;
  const [targetsByDraft, setTargetsByDraft] = useState<Record<string, string | undefined>>({});
  const targetKey = targetsByDraft[draftId];
  const setTargetKey = (key?: string) =>
    setTargetsByDraft((previous) => ({ ...previous, [draftId]: key }));
  const focusDraft = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const runFactory = useRunFactory(source, isSampleMode, panel === "factory");

  const { request, activeRuns } = chat;
  const { state, pr } = request;
  // The answer is saved before its request ends, so stop waiting once the approval closes.
  const pending = request.gates.flatMap((gate) => {
    const answer = answering.get(gate.id);
    return answer ? [{ gate, answer }] : [];
  });
  const pendingAnswer = pending[0]?.answer;
  const waiting = request.gates.filter((gate) => !answering.has(gate.id));
  const openQuestions = chat.questions.filter((question) => question.status === "open");
  const stateLabel = request.isOpeningPr
    ? "Opening the pull request"
    : state === "approval" && waiting.length > 1
      ? `${waiting.length} stages need your approval`
      : STATE_LABELS[state];
  const isStalled = state === "stalled";
  const isActive = state === "working" || state === "stopping" || state === "queued" || isStalled;
  const { isBehind, jumpToLatest, scrollToElement, onScroll } = useSessionFollowOutput(
    scrollRef,
    current?.href ?? chat.id,
    workflowTranscriptState.status !== "loading",
    chat,
    answering,
    workflowTranscriptState.data,
  );

  useEffect(() => {
    if (!resolvedWorkflow && focusDraft.current) {
      inputRef.current?.focus();
      focusDraft.current = false;
    }
  }, [resolvedWorkflow]);
  const togglePanel = (next: Panel) => {
    if (panel === null) openerRef.current = document.activeElement as HTMLElement | null;
    setPanel((current) => (current === next ? null : next));
  };
  const openFactory = (tab: RunFactoryTab) => {
    if (panel === null) openerRef.current = document.activeElement as HTMLElement | null;
    setFactoryTab(tab);
    setPanel("factory");
  };
  const closePanel = useCallback(() => {
    setPanel(null);
    // The opener may have left the screen when the user switched sessions.
    window.requestAnimationFrame(() => {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus();
      else scrollRef.current?.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => {
    if (!panel) return;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"]')
      )
        return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      closePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panel, closePanel]);

  const showStage = (runId: string | undefined) => {
    if (!runId) return;
    // Reveal the reader before focusing the chosen stage.
    setIsExpanded(false);
    if (!fitsBesideChat) setPanel(null);
    else if (panel === "factory") setPanel("stages");
    window.requestAnimationFrame(() => {
      const heading = document.getElementById(stageHeadingId(runId));
      if (!heading) return;
      scrollToElement(heading);
      heading.focus({ preventScroll: true });
    });
  };
  const runIdsInChat = useMemo(
    () => new Set(chat.turns.flatMap((turn) => turn.stage?.runId ?? [])),
    [chat.turns],
  );
  const closeButton = (
    <Button
      size="icon"
      variant="ghost"
      className="text-muted-foreground"
      aria-label="Close"
      title="Close (Esc)"
      onClick={closePanel}
    >
      <X />
    </Button>
  );
  const panelButtons = (
    <>
      {pr && (
        <Button asChild variant="ghost" size="sm" className="px-1.5 text-foreground">
          <a href={pr.url} target="_blank" rel="noreferrer">
            <span className="@max-sm:sr-only">{pr.number ? `PR #${pr.number}` : "PR"}</span>
            <ExternalLink />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </Button>
      )}
      {fitsBesideChat && (
        <Button
          size="icon"
          variant="ghost"
          className="hidden text-muted-foreground lg:inline-flex"
          aria-label={isExpanded ? "Show the chat" : "Use the full width"}
          title={isExpanded ? "Show the chat" : "Use the full width"}
          onClick={() => setIsExpanded((expanded) => !expanded)}
        >
          {isExpanded ? <Minimize2 /> : <Maximize2 />}
        </Button>
      )}
      {closeButton}
    </>
  );

  const approve = (gate: GateRecord) => void onAnswer(gate, { answer: "approved" });
  const labelOf = (stageName: string) => {
    const step = getAllSteps(request.stages ?? request.currentStages).find(
      ({ name }) => name === stageName,
    );
    return step ? [...step.path, step.label].join(" › ") : stageLabel(stageName);
  };
  const branchOf = (gate: GateRecord) => chat.branches.find(({ run }) => run.id === gate.runId);
  const sessionOfRun = (runId: string) => {
    const sessionId = chat.runs.find((run) => run.id === runId)?.sessionId;
    return sessionId ? chat.sessions?.find((session) => session.id === sessionId) : undefined;
  };
  const targetLabel = (runId: string, stageName?: string) => {
    if (stageName) return labelOf(stageName);
    const session = sessionOfRun(runId);
    return session?.workerName ?? runId;
  };
  const messageable = activeRuns.filter(({ status }) => status !== "cancelling");
  const questionLabel = (question: UserQuestionRecord) => {
    const run = question.runId
      ? chat.runs.find((candidate) => candidate.id === question.runId)
      : undefined;
    if (run?.stageName) return labelOf(run.stageName);
    return run?.title ?? "Agent question";
  };
  const foremanSession = chat.sessions?.find((session) => session.isRoot);
  const foremanTarget: ComposerTarget | undefined =
    chat.blueprintRunId &&
    chat.foremanRunId &&
    isActive &&
    foremanSession &&
    (!chat.sessionId || chat.sessionId === foremanSession.id)
      ? {
          key: chat.foremanRunId,
          label: "Factory Foreman",
          placeholder: "Message the Factory Foreman",
        }
      : undefined;
  const areSeveral = waiting.length + messageable.length + (foremanTarget ? 1 : 0) > 1;
  const targets: ComposerTarget[] = [
    // In the work-item thread an active task's message goes to the Factory Foreman session first; while
    // approvals are open, the approval stays the default target.
    ...(waiting.length === 0 && foremanTarget ? [foremanTarget] : []),
    ...waiting.map(({ id, runId, stageName }) => ({
      key: id,
      label: `${targetLabel(runId, stageName)}, what to change`,
      placeholder: areSeveral
        ? `Or say what to change in ${targetLabel(runId, stageName)}`
        : "Or say what to change",
    })),
    ...messageable
      .filter(({ id }) => id !== foremanTarget?.key)
      .map(({ id, stageName }) => ({
        key: id,
        label: targetLabel(id, stageName),
        placeholder:
          areSeveral && stageName
            ? `Send a follow-up to ${targetLabel(id, stageName)}`
            : "Send a follow-up",
      })),
    ...(waiting.length > 0 && foremanTarget ? [foremanTarget] : []),
  ];
  const raisedLimit = source.kind === "task" ? getRaisedLimit(source.detail) : undefined;
  const retry = async () => {
    setIsRetrying(true);
    await (chat.blueprintRunId
      ? actions.retryBlueprintRun(chat.blueprintRunId, raisedLimit?.budget)
      : actions.send(chat.id, retryMessage(chat)));
    setIsRetrying(false);
  };
  const retryButton = (label: string) =>
    canWrite && (
      <Button className="px-3 text-xs" disabled={isRetrying} onClick={() => void retry()}>
        {raisedLimit ? `${label} with ${raisedLimit.label}` : label}
      </Button>
    );

  const changesToggle = (
    label: string,
    className?: string,
    variant: "default" | "outline" | "signal" = "default",
  ) => (
    <Button
      variant={variant}
      className={cn("px-3 text-xs", className)}
      aria-expanded={panel === "changes"}
      onClick={() => togglePanel("changes")}
    >
      {panel === "changes" ? "Hide changes" : label}
    </Button>
  );

  // A parallel run can still have several diffs after all but one approval has closed.
  const isGateChangesShown = (gate: GateRecord) =>
    panel === "changes" &&
    (chat.branches.length > 1 ? branchOf(gate)?.name === changesBranch : waiting.length === 1);

  const composer = ((): ReactNode => {
    if (!canWrite) {
      const hasGatesOrQuestions = waiting.length > 0 || openQuestions.length > 0;
      return (
        <div className="space-y-2">
          {hasGatesOrQuestions && (
            <div className="max-h-[45dvh] space-y-4 overflow-y-auto rounded-md border border-signal bg-signal-surface px-4 py-3.5">
              {waiting.length > 0 &&
                (canApproveGate ? (
                  <ApprovalList
                    approvals={waiting.map((gate) => ({
                      gate,
                      label: labelOf(gate.stageName),
                      areChangesShown: isGateChangesShown(gate),
                    }))}
                    canAskForChanges={false}
                    onApprove={approve}
                    onAskForChanges={() => {}}
                    onToggleChanges={(gate) => {
                      const branch = branchOf(gate);
                      if (branch) onChangesBranch(branch.name);
                      if (panel !== "changes" || isGateChangesShown(gate)) togglePanel("changes");
                    }}
                  />
                ) : (
                  waiting.map((gate) => (
                    <div key={gate.id}>
                      {waiting.length > 1 && (
                        <h3 className="mb-1 font-mono text-xs font-semibold text-signal-text">
                          {labelOf(gate.stageName)}
                        </h3>
                      )}
                      <Markdown text={gate.prompt} />
                    </div>
                  ))
                ))}
              {openQuestions.map((question) => (
                <div key={question.id} className="space-y-2">
                  <h3 className="font-mono text-xs font-semibold text-signal-text">
                    {questionLabel(question)}
                  </h3>
                  {question.questions.map((item, index) => (
                    <div key={`${question.id}-${index}`}>
                      {item.header && (
                        <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                          {item.header}
                        </p>
                      )}
                      <Markdown text={item.question} />
                      <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                        {item.options.map((option) => (
                          <li key={option.label}>- {option.label}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          <p className="rounded-md border border-border bg-card px-3.5 py-2.5 font-mono text-xs text-muted-foreground">
            {canApproveGate
              ? "Your account has read-only access to this factory and can answer approval gates."
              : "Your account has read-only access to this factory. Your account can't approve this."}
          </p>
        </div>
      );
    }
    const shared = { chatId: draftId, inputRef };
    const onStop =
      chat.blueprintRunId && chat.canStopTask
        ? () => void actions.stopBlueprintRun(chat.blueprintRunId!)
        : messageable[0]
          ? () => void actions.stop(messageable[0]!.id)
          : undefined;
    if (waiting.length > 0 || messageable.length > 0 || openQuestions.length > 0 || foremanTarget) {
      const isShown = isGateChangesShown;
      return (
        <Composer
          {...shared}
          targets={targets}
          targetKey={targetKey}
          onTargetChange={setTargetKey}
          placeholder=""
          approval={
            (waiting.length > 0 || openQuestions.length > 0) && (
              <>
                <QuestionList
                  questions={openQuestions}
                  answering={answeringQuestions}
                  labelFor={questionLabel}
                  onAnswer={(question, answers) =>
                    onAnswerQuestion ? onAnswerQuestion(question, answers) : Promise.resolve(false)
                  }
                />
                {waiting.length > 0 && (
                  <ApprovalList
                    approvals={waiting.map((gate) => ({
                      gate,
                      label: labelOf(gate.stageName),
                      areChangesShown: isShown(gate),
                    }))}
                    note={describeCarryOn(chat, waiting)}
                    canApprove={canApproveGate}
                    canAskForChanges={canApproveGate}
                    readOnlyNote={
                      canApproveGate
                        ? undefined
                        : "Your account can send messages but cannot approve human gates."
                    }
                    onApprove={approve}
                    onAskForChanges={(gate) => {
                      setTargetKey(gate.id);
                      inputRef.current?.focus();
                    }}
                    onToggleChanges={(gate) => {
                      const branch = branchOf(gate);
                      if (branch) onChangesBranch(branch.name);
                      if (panel !== "changes" || isShown(gate)) togglePanel("changes");
                    }}
                  />
                )}
              </>
            )
          }
          onSend={(text, target) => {
            const gate = waiting.find(({ id }) => id === target);
            if (gate) return onAnswer(gate, { answer: "revise", note: text });
            return target ? actions.send(target, text) : Promise.resolve(false);
          }}
          onStop={onStop}
        />
      );
    }
    if (chat.sessionId && navigation && !pendingAnswer && (state === "approval" || isActive)) {
      return (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
          {state === "approval"
            ? "Another session needs approval."
            : "The Blueprint is working in another session."}
          <Button asChild size="sm" variant="ghost" className="font-sans">
            <Link href={navigation.root.href} scroll={false}>
              Overview <ArrowRight />
            </Link>
          </Button>
        </div>
      );
    }
    if (pendingAnswer || state === "approval" || isActive) {
      return (
        <Composer
          {...shared}
          placeholder={
            pendingAnswer
              ? "Sending your answer"
              : state === "approval"
                ? "Loading the question"
                : stateLabel
          }
          disabled
          onSend={async () => false}
          onStop={pendingAnswer || state === "approval" ? undefined : onStop}
        />
      );
    }
    if (chat.blueprintRunId) {
      if (chat.sessionId && chat.followUpRunId) {
        return (
          <Composer
            {...shared}
            placeholder="Continue this session"
            hint={`Sends a follow-up to ${chat.sessionWorker ?? "this worker"}'s existing conversation.`}
            onSend={(text) => actions.send(chat.followUpRunId!, text)}
          />
        );
      }
      return (
        <Composer
          {...shared}
          placeholder={
            state === "failed" || state === "stopped"
              ? "Or start a new run"
              : "Start a new run to continue"
          }
          hint={describeContinue(chat, nextAgent)}
          onSend={onContinue}
        />
      );
    }
    return (
      <Composer
        {...shared}
        placeholder={state === "failed" ? "Tell the agent what to do" : "Ask for a change"}
        onSend={(text) => actions.send(chat.id, text)}
      />
    );
  })();

  const reviewStepChanges = showingChildChanges && changes.files > 0;
  const readOnlyWorkflowComposer = resolvedWorkflow && navigation && (
    <div
      className={cn(
        "flex items-center justify-between gap-2 py-2 text-xs text-muted-foreground",
        simple ? "border-t border-border pb-0" : "rounded-md border border-border bg-card px-3",
      )}
    >
      <span className="flex items-center gap-2">
        <LockKeyhole className="size-3.5" aria-hidden />
        {resolvedWorkflow.kind === "planned" ? "Planned step" : "Read-only session"}
      </span>
      {canWrite && resolvedWorkflow.stepStatus === "failed" ? (
        <Button
          size={simple ? "default" : "sm"}
          className="font-sans text-xs"
          onClick={() => {
            const context = resolvedWorkflow.error ? `\n${resolvedWorkflow.error}` : "";
            appendComposerDraft(
              chat.id,
              `Please investigate the failed step “${resolvedWorkflow.label}” and verify the fix.${context}`,
            );
            focusDraft.current = true;
            router.push(navigation.root.href, { scroll: false });
          }}
        >
          Draft follow-up <ArrowRight />
        </Button>
      ) : (
        <Button asChild size="sm" variant="ghost" className="font-sans">
          <Link href={navigation.root.href} scroll={false}>
            Main chat <ArrowRight />
          </Link>
        </Button>
      )}
    </div>
  );

  const pendingLabel =
    pendingAnswer && (pendingAnswer.answer === "approved" ? "Approving" : "Sending your changes");
  // A stage at work says so in its own turn.
  const liveLabel =
    pendingLabel ??
    (isActive && !isStalled && !chat.turns.some((turn) => turn.live) ? stateLabel : null);
  const stages =
    request.stages &&
    withAnswerSent(
      request.stages,
      pending.map(({ gate }) => gate.stageName),
    );
  /** A full-width diff can approve only the stage whose changes are visible. */
  const panelGate =
    panel === "changes"
      ? waiting.find(isGateChangesShown)
      : waiting.length === 1
        ? waiting[0]
        : undefined;
  const hasMessages = ({ runId }: StageStep) => runId !== undefined && runIdsInChat.has(runId);
  const activeFactoryGraph = runFactory.data?.blueprintGraph ?? fallbackGraph;
  const factoryTaskSteps =
    source.kind === "task" &&
    stages &&
    activeFactoryGraph &&
    source.detail.stages &&
    fitsBlueprint(activeFactoryGraph, source.detail.stages)
      ? stages
      : undefined;
  const fallbackFactorySource =
    source.kind === "task" ? source.detail.task.definitionSource : source.detail.run.definitionSource;
  const runFactoryName =
    source.kind === "task"
      ? (source.detail.runs.at(-1)?.definitionName ?? fallbackFactoryName)
      : (source.detail.run.definitionName ?? fallbackFactoryName);
  const nowMs = useLiveClock(isStalled, 30_000);
  const showDefinition = renderGraph ? () => openFactory(stages ? "blueprint" : "files") : undefined;
  const moveRun = canManageFactory ? onMoveToFactory : undefined;
  const fileCount = `${changes.files} ${changes.files === 1 ? "file" : "files"}`;

  return (
    <div
      ref={workspace}
      className="relative flex h-full min-w-0 flex-1 bg-background text-sm leading-relaxed text-foreground"
    >
      <section
        aria-label="Chat"
        className={cn("@container flex min-w-0 flex-1 flex-col", coversChat && "invisible")}
      >
        <SessionNavigator
          navigation={navigation}
          current={current}
          isTimed={!isSampleMode}
          renderHeader={(map) => (
            <>
              <ChatHeader
                chat={chat}
                headerStart={headerStart}
                workflow={!!navigation && source.kind === "run"}
                map={map}
                panel={panel}
                changes={changes}
                onFactory={showDefinition}
                onMove={moveRun}
                onToggle={togglePanel}
              />
              <StageStrip
                steps={stages}
                subAgents={
                  resolvedWorkflow
                    ? workflowTranscriptState.data?.chat.request.subAgents
                    : request.subAgents
                }
                isTimed={!isSampleMode}
                isOutlineOpen={panel === "stages"}
                onToggleOutline={() => togglePanel("stages")}
                onShowSubAgents={() => {
                  const withSubAgents =
                    source.kind === "task"
                      ? activeRuns.find(({ id }) => source.steps.get(id)?.children?.length)
                      : undefined;
                  setDetailsRunId((withSubAgents ?? chat.activeRun ?? chat.runs.at(-1))?.id);
                  if (panel !== "details") togglePanel("details");
                }}
              />
            </>
          )}
        >
          {(handoffs) => (
            <>
              <div className="relative min-h-0 flex-1">
                <div
                  ref={scrollRef}
                  onScroll={onScroll}
                  tabIndex={0}
                  role="region"
                  aria-label="Messages"
                  className="relative h-full overflow-y-auto outline-none focus-visible:ring-1 focus-visible:ring-signal focus-visible:ring-inset"
                >
                  <div className="mx-auto max-w-[44rem] space-y-6 px-4 py-6">
                    {factory && (
                      <p className="font-mono text-xs text-muted-foreground">
                        Factory:{" "}
                        <Link
                          href={managerRoute(factory.id)}
                          className="text-signal-text underline underline-offset-4 hover:text-foreground"
                        >
                          Back to Factory Manager ({factory.name})
                        </Link>
                      </p>
                    )}
                    {chat.parentRunId && (
                      <p className="font-mono text-xs text-muted-foreground">
                        Another run started this one.{" "}
                        <Link
                          href={chatRoute(chat.parentRunId)}
                          className="text-signal-text underline underline-offset-4 hover:text-foreground"
                        >
                          Open it
                        </Link>
                      </p>
                    )}
                    {resolvedWorkflow ? (
                      <WorkflowTranscriptView
                        resolved={resolvedWorkflow}
                        simple={simple}
                        handoffs={handoffs}
                        recoveryAction={
                          simple && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="-ml-2.5 font-sans"
                              onClick={() => togglePanel(reviewStepChanges ? "changes" : "details")}
                            >
                              {reviewStepChanges ? "Review changes" : "View step details"}{" "}
                              <ArrowRight />
                            </Button>
                          )
                        }
                        state={workflowTranscriptState}
                        onRetry={reloadWorkflowTranscript}
                        isTimed={!isSampleMode}
                      />
                    ) : (
                      <>
                        <TurnList
                          turns={chat.turns}
                          simple={simple}
                          isOpen={state !== "pr" && state !== "done"}
                          isTimed={!isSampleMode}
                        />

                        {pending.map(
                          ({ gate, answer }) =>
                            answer.note && <UserBubble key={gate.id} text={answer.note} pending />,
                        )}
                        {liveLabel && <LiveLine label={liveLabel} isTimed={!isSampleMode} />}
                        {chat.queued.map((message) => {
                          const run = activeRuns.find(({ id }) => id === message.runId);
                          const isRunning = run?.status === "running";
                          const to =
                            run?.stageName && activeRuns.length > 1 ? labelOf(run.stageName) : "";
                          return (
                            <UserBubble
                              key={message.id}
                              text={message.content}
                              pending
                              note={
                                !run
                                  ? message.runId === chat.foremanRunId
                                    ? "Sends to the Factory Foreman"
                                    : "Sends when the whole task ends"
                                  : isRunning
                                    ? `Sends when ${to || "this step"} finishes`
                                    : [to, "Waiting to start"].filter(Boolean).join(": ")
                              }
                            >
                              {canWrite && isRunning && (
                                <button
                                  type="button"
                                  title="Interrupts what the agent is doing now"
                                  onClick={() => void actions.interrupt(run.id)}
                                  className="rounded-md font-mono text-signal-text underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-signal"
                                >
                                  Send now
                                </button>
                              )}
                            </UserBubble>
                          );
                        })}

                        {isStalled && (
                          <p className="flex items-center gap-2 font-mono text-xs text-status-warn">
                            <CircleAlert className="size-4 shrink-0" aria-hidden />
                            Stopped responding
                            {request.lastSeenAt && ` ${formatAge(request.lastSeenAt, nowMs)} ago`}. The
                            server running it may have stopped.
                          </p>
                        )}
                        {state === "stopped" && (
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 font-mono text-xs text-muted-foreground">
                            Stopped
                            {chat.blueprintRunId && retryButton("Continue")}
                          </div>
                        )}
                        {state === "failed" && (
                          <section
                            aria-label="Failure"
                            className="space-y-2.5 rounded-md border border-status-fail/50 bg-status-fail-surface px-4 py-3.5"
                          >
                            <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-status-fail">
                              <CircleX className="size-4 shrink-0" aria-hidden />
                              The run failed
                            </h2>
                            {request.errorMessage && (
                              <p className="max-h-60 overflow-y-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap text-foreground">
                                {request.errorMessage}
                              </p>
                            )}
                            <div className="flex flex-wrap gap-2 empty:hidden">
                              {retryButton("Try again")}
                              {changes.files > 0 &&
                                changesToggle(`See changes in ${fileCount}`, undefined, "outline")}
                            </div>
                          </section>
                        )}
                        {state === "pr" && pr && (
                          <section
                            aria-label="Pull request"
                            className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border border-border bg-card px-4 py-3.5"
                          >
                            <h2 className="flex items-center gap-2 font-mono text-xs font-semibold text-foreground">
                              <GitPullRequest className="size-4 shrink-0 text-status-ok" aria-hidden />
                              {pr.number ? `PR #${pr.number}` : "The PR"} is ready
                            </h2>
                            <div className="flex flex-wrap gap-2 sm:ml-auto">
                              <Button asChild variant="outline" className="px-3 text-xs">
                                <a href={pr.url} target="_blank" rel="noreferrer">
                                  {isGitHub(pr.url) ? "Open on GitHub" : "Open PR"}
                                </a>
                              </Button>
                              {changesToggle("Review changes", undefined, "default")}
                            </div>
                          </section>
                        )}
                      </>
                    )}
                    {navigation && current && (
                      <SessionDestinations navigation={navigation} current={current} />
                    )}
                    <p role="status" className="sr-only">
                      {resolvedWorkflow ? resolvedWorkflow.label : (pendingLabel ?? stateLabel)}
                    </p>
                  </div>
                </div>
                {isBehind && (
                  <Button
                    size="icon"
                    variant="outline"
                    aria-label="Jump to latest"
                    title="Jump to latest"
                    className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-card"
                    onClick={jumpToLatest}
                  >
                    <ArrowDown />
                  </Button>
                )}
              </div>

              {(resolvedWorkflow || composer || error || isStale) && (
                <div
                  key={draftId}
                  className={cn(
                    "mx-auto flex max-h-[75%] w-full max-w-[44rem] shrink-0 flex-col gap-2 overflow-y-auto px-3 pt-1 pb-3 sm:px-4 sm:pb-4 [&_textarea]:max-h-[min(12rem,22cqh)]",
                    simple && "px-4",
                  )}
                >
                  {isStale && !error && (
                    <p role="alert" className="font-mono text-xs text-muted-foreground">
                      Can&apos;t reach the server, so this chat may be out of date. Trying again.
                    </p>
                  )}
                  {error && (
                    <div
                      role="alert"
                      className="flex items-start justify-between gap-3 rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
                    >
                      <span className="min-w-0 break-words">{error}</span>
                      <button
                        type="button"
                        aria-label="Dismiss"
                        onClick={onDismissError}
                        className="mt-0.5 shrink-0 hover:text-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    </div>
                  )}
                  {resolvedWorkflow ? readOnlyWorkflowComposer : composer}
                </div>
              )}
            </>
          )}
        </SessionNavigator>
      </section>

      {split && (
        <ResizeHandle
          label="Resize review pane"
          edge="left"
          width={panelWidth}
          minWidth={MIN_PANEL_WIDTH}
          maxWidth={maxWidth}
          onWidthChange={setRequestedWidth}
        />
      )}
      {panel && (
        <aside
          ref={panelRef}
          tabIndex={-1}
          aria-label={PANEL_LABELS[panel]}
          style={split ? { width: panelWidth } : undefined}
          className={cn(
            "z-20 flex min-w-0 flex-col bg-background outline-none",
            split ? "shrink-0" : "absolute inset-0",
          )}
        >
          {panel !== "factory" && (
            <div className="@container shrink-0 border-b border-border">
              <div className="flex h-12 items-center gap-1 pr-1 pl-3 @sm:pr-2 @sm:pl-4">
                <div
                  className="mr-auto flex h-full items-stretch gap-3 text-xs"
                  role="group"
                  aria-label="Review panels"
                >
                  {REVIEW_PANELS.map(({ id, label, action }) => {
                    if (id === "stages" && !stages) return null;
                    return id === panel ? (
                      <h2
                        key={id}
                        className="flex items-center border-b-2 border-signal font-medium text-foreground"
                      >
                        {label}
                      </h2>
                    ) : (
                      <button
                        key={id}
                        type="button"
                        aria-label={action}
                        className="text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal"
                        onClick={() => setPanel(id)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                {panelButtons}
              </div>
            </div>
          )}
          <div className="min-h-0 flex-1">
            {panel === "changes" ? (
              renderChanges(
                chat.branches.length > 1 && (
                  <label className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 font-mono text-xs text-muted-foreground">
                    <span className="shrink-0">Not merged yet. Showing</span>
                    <select
                      value={changesBranch}
                      onChange={(e) => onChangesBranch(e.target.value)}
                      className="h-7 min-w-0 rounded-md border border-border bg-card px-1.5 text-foreground focus-visible:border-signal focus-visible:outline-none"
                    >
                      {chat.branches.map(({ name, label }) => (
                        <option key={name} value={name}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                ),
              )
            ) : panel === "stages" ? (
              <section aria-label="Stages" className="flex h-full flex-col">
                <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border pr-2 pl-4">
                  {coversChat && (
                    <p className="mr-auto min-w-0 truncate font-mono text-xs text-muted-foreground">
                      {request.agents}
                    </p>
                  )}
                  {renderGraph && isWideScreen && (
                    <Button
                      variant="ghost"
                      className="ml-auto h-8 px-2 text-xs text-muted-foreground"
                      onClick={() => openFactory("blueprint")}
                    >
                      <Workflow aria-hidden />
                      Open graph
                    </Button>
                  )}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {stages && (
                    <StageOutline
                      steps={stages}
                      runs={chat.runs}
                      isTimed={!isSampleMode}
                      canSelect={hasMessages}
                      onSelect={(step) => showStage(step.runId)}
                    />
                  )}
                </div>
              </section>
            ) : panel === "factory" && renderGraph ? (
              <RunFactoryPanel
                title={request.title}
                tab={factoryTab}
                onTabChange={setFactoryTab}
                filePath={factoryFilePath}
                onFilePathChange={setFactoryFilePath}
                runFactory={runFactory}
                fallbackGraph={fallbackGraph}
                fallbackFactorySource={fallbackFactorySource}
                fallbackFactoryName={runFactoryName}
                runtime={runtime}
                taskSteps={factoryTaskSteps}
                runs={chat.runs}
                runIdsInChat={runIdsInChat}
                canWrite={canWrite}
                targetKind={source.kind}
                targetId={source.kind === "task" ? source.detail.task.id : source.detail.run.id}
                isSampleMode={isSampleMode}
                isWideScreen={isWideScreen}
                renderGraph={renderGraph}
                onShowStageInChat={(runId) => showStage(runId)}
                onClose={closePanel}
              />
            ) : (
              <section aria-label="Details" className="flex h-full flex-col">
                <div key={current?.href} className="min-h-0 flex-1 overflow-y-auto">
                  {current && (
                    <p
                      className="truncate border-b border-border px-4 py-3 text-xs font-medium"
                      title={current.label}
                    >
                      {current.label}
                      {resolvedWorkflow && " · Read-only"}
                    </p>
                  )}
                  {simple && (resolvedWorkflow || request.agents || showDefinition || moveRun) && (
                    <div className="space-y-2 border-b border-border px-4 py-3">
                      {resolvedWorkflow ? (
                        <WorkflowSessionInfo resolved={resolvedWorkflow} showWorker />
                      ) : (
                        request.agents && (
                          <p className="text-xs text-muted-foreground">Agent: {request.agents}</p>
                        )
                      )}
                      {(showDefinition || moveRun) && (
                        <div className="flex flex-wrap gap-2">
                          {resolvedWorkflow && (
                            <span className="w-full text-xs text-muted-foreground">Main run</span>
                          )}
                          {showDefinition && (
                            <Button size="sm" variant="outline" onClick={showDefinition}>
                              {stages ? <Workflow /> : <FileCode2 />}
                              {stages ? "Blueprint" : "Factory"}
                            </Button>
                          )}
                          {moveRun && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setPanel(null);
                                moveRun();
                              }}
                            >
                              <FolderInput /> Move run to factory
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {source.kind === "run" && source.detail.workflowJobs?.length ? (
                    <details className="border-b border-border px-4 py-3">
                      <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                        Workflow details
                      </summary>
                      <WorkflowJobsPanel
                        jobs={source.detail.workflowJobs}
                        events={source.events}
                        isSampleMode={isSampleMode}
                        selection={resolvedWorkflow}
                        onSelect={(job, step) => {
                          closePanel();
                          router.push(sessionRoute(chat.id, { job, step }), { scroll: false });
                        }}
                      />
                    </details>
                  ) : null}
                  {detailsSource ? (
                    <DetailsPanel
                      source={detailsSource}
                      sessionId={chat.sessionId}
                      runId={detailsRunId}
                      onSelectRun={setDetailsRunId}
                      onOpenFactory={resolvedWorkflow ? undefined : showDefinition}
                      canWrite={canWrite && !resolvedWorkflow}
                      isSampleMode={isSampleMode}
                      actions={actions}
                    />
                  ) : (
                    <p className="p-4 text-xs text-muted-foreground">
                      {!resolvedWorkflow?.childRunId
                        ? "This step has no child run yet."
                        : workflowTranscriptState.status === "error"
                          ? "Couldn’t load the child run."
                          : "Loading session details…"}
                    </p>
                  )}
                </div>
              </section>
            )}
          </div>
          <div
            className={cn(
              "flex shrink-0 gap-2 border-t border-border p-3 [&>*]:flex-1",
              fitsBesideChat && "hidden",
            )}
          >
            <Button variant="outline" onClick={closePanel}>
              Back to chat
            </Button>
            {canApproveGate && panelGate && (
              <Button
                variant="signal"
                className="font-semibold"
                onClick={() => {
                  approve(panelGate);
                  closePanel();
                }}
              >
                {waiting.length > 1 || chat.branches.length > 1
                  ? `Approve ${branchOf(panelGate)?.label ?? labelOf(panelGate.stageName)}`
                  : "Approve"}
              </Button>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
