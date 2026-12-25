import {
  ArrowDown,
  ArrowLeft,
  CircleAlert,
  CircleX,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitPullRequest,
  Info,
  Maximize2,
  MessageSquare,
  Minimize2,
  SquareTerminal,
  Workflow,
  X,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StageOutline } from "@/components/stage-outline";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { browserStorage } from "@/lib/browser-storage";
import { chatRoute, HOME_ROUTE } from "@/lib/control-plane-routes";
import { formatAge, type RequestState } from "@/lib/requests";
import { fitsBlueprint, type StageStep, withAnswerSent } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  GateRecord,
} from "@/types/api";
import type { ChatActions } from "../hooks/use-chat-actions";
import { useFollowOutput } from "../hooks/use-follow-output";
import { useRunFactory } from "../hooks/use-run-factory";
import { type Chat, repoName } from "../utils/build-chat";
import type { ChatSource } from "../utils/chat-source";
import { describeContinue } from "../utils/continue-run";
import { getRaisedLimit } from "../utils/retry-task";
import { Composer } from "./composer";
import { DetailsPanel } from "./details-panel";
import { Markdown } from "./markdown";
import {
  type RunFactoryGraphProps,
  RunFactoryPanel,
  type RunFactoryTab,
} from "./run-factory-panel";
import { StageStrip } from "./stage-strip";
import { TerminalList } from "./terminal-list";
import { LiveLine, stageHeadingId, TurnList, UserBubble } from "./turn-list";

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

const TERMINAL_KEY = "deepfactory:chat-terminal";

type Panel = "changes" | "details" | "stages" | "factory";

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
  /** The step to show first under Details, when the address names one. */
  linkedRunId?: string;
  isSampleMode: boolean;
  /** The agent a new run from here would use. */
  nextAgent?: string;
  /** False for viewers, who can read a chat but not act on it. */
  canWrite: boolean;
  /** An answer on its way to the server. */
  pendingAnswer?: ChatAnswer;
  changes: { files: number; additions: number; deletions: number };
  renderChanges: (actions: ReactNode) => ReactNode;
  /** Renders the interactive Blueprint graph inside the Factory panel. */
  renderGraph?: (props: RunFactoryGraphProps) => ReactNode;
  /** Initial Blueprint graph known before the run's full factory bundle loads. */
  fallbackGraph?: BlueprintGraphPayload;
  fallbackFactoryName?: string;
  runtime?: ControlPlaneRuntimeInfo;
  /** Shown first in the header, such as a button that brings the sidebar back. */
  headerStart?: ReactNode;
  error: string | null;
  /** The last reload failed, so what's shown may be out of date. */
  isStale: boolean;
  onDismissError: () => void;
  actions: ChatActions;
  onAnswer: (gate: GateRecord, answer: ChatAnswer) => Promise<boolean>;
  /** Starts a new run that carries on from a finished Blueprint. */
  onContinue: (text: string) => Promise<boolean>;
}

function retryMessage(chat: Chat): string {
  const { errorMessage } = chat.request;
  return errorMessage
    ? `The previous turn failed with: "${errorMessage}". Please diagnose the root cause and fix it.`
    : "Please retry the previous step, verify all checks pass, and summarize the result.";
}

function isGitHub(url: string): boolean {
  return new URL(url).hostname === "github.com";
}

export function ChatView({
  chat,
  source,
  linkedRunId,
  isSampleMode,
  nextAgent,
  canWrite,
  pendingAnswer,
  changes,
  renderChanges,
  renderGraph,
  fallbackGraph,
  fallbackFactoryName,
  runtime,
  headerStart,
  error,
  isStale,
  onDismissError,
  actions,
  onAnswer,
  onContinue,
}: ChatViewProps) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [factoryTab, setFactoryTab] = useState<RunFactoryTab>("blueprint");
  const [factoryFilePath, setFactoryFilePath] = useState<string | undefined>(undefined);
  const [isExpanded, setIsExpanded] = useState(false);
  const [detailsRunId, setDetailsRunId] = useState(linkedRunId);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isTerminal, setIsTerminal] = useState(() => browserStorage.get(TERMINAL_KEY) === "on");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const runFactory = useRunFactory(source, isSampleMode, panel === "factory");

  const { request, activeRun, gate } = chat;
  const { state, pr } = request;
  const stateLabel = request.isOpeningPr ? "Opening the pull request" : STATE_LABELS[state];
  const isStalled = state === "stalled";
  const isActive =
    state === "working" || state === "stopping" || state === "queued" || isStalled;
  const isWaiting = state === "approval" && !pendingAnswer;
  const { isBehind, jumpToLatest, scrollToElement, onScroll } = useFollowOutput(
    scrollRef,
    chat,
    pendingAnswer,
    isTerminal,
  );

  const toggleTerminal = () => {
    // The same place is at a different height in the other view, so both start at the latest output.
    jumpToLatest();
    setIsTerminal(!isTerminal);
    browserStorage.set(TERMINAL_KEY, isTerminal ? "off" : "on");
  };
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
    // The opener is hidden behind the panel on a phone until this render lands.
    window.requestAnimationFrame(() => openerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!panel) return;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      closePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panel, closePanel]);

  const isWideScreen = useMediaQuery(WIDE_SCREEN);
  const showStage = (runId: string | undefined) => {
    if (!runId) return;
    // On a phone every panel covers the chat, and on a wide screen only the factory panel does.
    if (!isWideScreen) setPanel(null);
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

  const closeButton = useMemo(
    () => (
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
    ),
    [closePanel],
  );
  const panelButtons = useMemo(
    () => (
      <>
        {pr && (
          <Button asChild variant="ghost" size="sm" className="text-foreground">
            <a href={pr.url} target="_blank" rel="noreferrer">
              {pr.number ? `PR #${pr.number}` : "PR"}
              <ExternalLink />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </Button>
        )}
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
        {closeButton}
      </>
    ),
    // The PR object is rebuilt on every event, and new buttons would redraw the whole diff.
    [pr?.url, pr?.number, isExpanded, closeButton],
  );

  const approve = () => {
    if (gate) void onAnswer(gate, { answer: "approved" });
  };
  const raisedLimit = source.kind === "task" ? getRaisedLimit(source.detail) : undefined;
  const retry = async () => {
    setIsRetrying(true);
    await (chat.taskId
      ? actions.retryTask(chat.taskId, raisedLimit?.budget)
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

  const composer = ((): ReactNode => {
    if (!canWrite) {
      return isWaiting && gate ? (
        <div className="rounded-[2px] border border-signal bg-signal-surface px-4 py-3.5">
          <Markdown text={gate.prompt} />
          <p className="mt-2 font-mono text-xs text-muted-foreground">
            Your account can&apos;t approve this.
          </p>
        </div>
      ) : null;
    }
    const shared = { chatId: chat.id, inputRef };
    const canStopRun = activeRun !== undefined && activeRun.status !== "cancelling";
    const onStop =
      chat.taskId && chat.canStopTask
        ? () => void actions.stopTask(chat.taskId!)
        : canStopRun
          ? () => void actions.stop(activeRun.id)
          : undefined;
    if (pendingAnswer || (state === "approval" && !gate)) {
      return (
        <Composer
          {...shared}
          placeholder={pendingAnswer ? "Sending your answer" : "Loading the question"}
          disabled
          onSend={async () => false}
        />
      );
    }
    if (gate && isWaiting) {
      return (
        <Composer
          {...shared}
          placeholder="Or say what to change"
          approval={
            <div className="flex flex-col gap-3 bg-signal-surface px-4 py-3.5">
              <div className="max-h-[35dvh] overflow-y-auto">
                <Markdown text={gate.prompt} />
              </div>
              <div className="flex justify-end gap-2 max-sm:[&>*]:flex-1">
                {changesToggle("See changes", undefined, "outline")}
                <Button variant="signal" className="px-3 text-xs font-semibold" onClick={approve}>
                  Approve
                </Button>
              </div>
            </div>
          }
          onSend={(note) => onAnswer(gate, { answer: "revise", note })}
          onStop={onStop}
        />
      );
    }
    if (isActive) {
      return (
        <Composer
          {...shared}
          placeholder={canStopRun ? "Send a follow-up" : stateLabel}
          disabled={!canStopRun}
          onSend={(text) => (canStopRun ? actions.send(activeRun.id, text) : Promise.resolve(false))}
          onStop={onStop}
        />
      );
    }
    if (chat.taskId) {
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

  const liveLabel = pendingAnswer
    ? pendingAnswer.answer === "approved"
      ? "Approving"
      : "Sending your changes"
    : isActive && !isStalled
      ? stateLabel
      : null;
  const stages =
    pendingAnswer && request.stages ? withAnswerSent(request.stages) : request.stages;
  // The outline is short enough for a narrow panel, and is for moving around the chat beside it.
  const isWide = panel === "factory" || (isExpanded && panel !== "stages");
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
    source.kind === "task" ? source.detail.task.factorySource : source.detail.run.factorySource;
  const runFactoryName =
    source.kind === "task"
      ? source.detail.runs.at(-1)?.factoryName ?? fallbackFactoryName
      : source.detail.run.factoryName ?? fallbackFactoryName;
  const nowMs = useLiveClock(isStalled, 30_000);
  const repo = repoName(chat.repoSpec);
  const fileCount = `${changes.files} ${changes.files === 1 ? "file" : "files"}`;

  return (
    <div className="relative flex h-full min-w-0 flex-1 bg-background text-sm leading-relaxed text-foreground">
      <section
        aria-label="Chat"
        className={cn(
          "@container flex min-w-0 flex-1 flex-col",
          panel && "max-lg:invisible",
          panel && isWide && "lg:hidden",
        )}
      >
        <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 sm:gap-2 sm:px-3">
          {headerStart}
          <Button asChild size="icon" variant="ghost" className="text-foreground lg:hidden">
            <Link href={HOME_ROUTE} aria-label="All runs">
              <ArrowLeft />
            </Link>
          </Button>
          <div className="flex min-w-0 flex-col lg:pl-1 @3xl:flex-row @3xl:items-baseline @3xl:gap-3">
            <h1
              className="min-w-0 truncate font-sans leading-5 font-medium text-foreground"
              title={request.title}
            >
              {request.title}
            </h1>
            <p className="flex min-w-0 gap-3 font-mono text-[11px] leading-4 text-muted-foreground @3xl:shrink-0 @3xl:text-xs">
              {repo && <span className="hidden shrink-0 sm:inline">{repo}</span>}
              {request.agents && (
                <span className="truncate" title={request.agents}>
                  <span className="sr-only">Agent: </span>
                  {request.agents}
                </span>
              )}
            </p>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
            <Button
              variant="ghost"
              className={cn(
                "px-2 text-xs",
                isTerminal ? "bg-secondary text-foreground" : "text-muted-foreground",
              )}
              title={isTerminal ? "Show as a chat" : "Show as terminal output"}
              onClick={toggleTerminal}
            >
              {isTerminal ? <MessageSquare /> : <SquareTerminal />}
              <span className="max-sm:sr-only">{isTerminal ? "Chat" : "Terminal"}</span>
            </Button>
            {renderGraph && (
              <Button
                variant="ghost"
                className={cn(
                  "px-2 text-xs",
                  panel === "factory" ? "bg-secondary text-foreground" : "text-muted-foreground",
                )}
                aria-expanded={panel === "factory"}
                title={stages ? "Blueprint and factory files" : "Factory files and Blueprint"}
                onClick={() =>
                  panel === "factory"
                    ? closePanel()
                    : openFactory(stages ? "blueprint" : "files")
                }
              >
                {stages ? <Workflow /> : <FileCode2 />}
                <span className="max-sm:sr-only">{stages ? "Blueprint" : "Factory"}</span>
              </Button>
            )}
            <Button
              variant="ghost"
              className={cn(
                "px-2 text-xs",
                panel === "changes"
                  ? "bg-secondary text-foreground"
                  : changes.files > 0
                    ? "text-foreground"
                    : "text-muted-foreground",
              )}
              aria-expanded={panel === "changes"}
              onClick={() => togglePanel("changes")}
            >
              <FileDiff className="sm:hidden" />
              <span className="max-sm:sr-only">Changes</span>
              {changes.additions > 0 && (
                <span className="font-mono text-xs text-status-ok max-sm:sr-only">
                  +{changes.additions.toLocaleString()}
                </span>
              )}
              {changes.deletions > 0 && (
                <span className="font-mono text-xs text-status-fail max-sm:sr-only">
                  −{changes.deletions.toLocaleString()}
                </span>
              )}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className={cn(
                panel === "details" ? "bg-secondary text-foreground" : "text-muted-foreground",
              )}
              aria-label="Details"
              title="Details"
              aria-expanded={panel === "details"}
              onClick={() => togglePanel("details")}
            >
              <Info />
            </Button>
            <ThemeToggle className="lg:hidden" />
          </div>
        </header>
        <StageStrip
          steps={stages}
          subAgents={request.subAgents}
          isTimed={!isSampleMode}
          isOutlineOpen={panel === "stages"}
          onToggleOutline={() => togglePanel("stages")}
          onShowSubAgents={() => {
            // Details opens on the newest step, which is the one the count is about.
            setDetailsRunId((activeRun ?? chat.runs.at(-1))?.id);
            if (panel !== "details") togglePanel("details");
          }}
        />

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
              {isTerminal ? (
                <TerminalList turns={chat.turns} />
              ) : (
                <TurnList turns={chat.turns} isOpen={state !== "pr" && state !== "done"} />
              )}

              {pendingAnswer?.note && <UserBubble text={pendingAnswer.note} pending />}
              {liveLabel && (
                <LiveLine
                  label={liveLabel}
                  step={pendingAnswer ? undefined : chat.turns.at(-1)?.running}
                  isTimed={!isSampleMode}
                />
              )}
              {chat.queued.map((message) => (
                <UserBubble
                  key={message.id}
                  text={message.content}
                  pending
                  note={
                    activeRun?.status === "running"
                      ? "Sends when this step finishes"
                      : "Waiting to start"
                  }
                >
                  {canWrite && activeRun?.status === "running" && (
                    <button
                      type="button"
                      title="Interrupts what the agent is doing now"
                      onClick={() => void actions.interrupt(activeRun.id)}
                      className="rounded-[2px] font-mono text-signal-text underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-signal"
                    >
                      Send now
                    </button>
                  )}
                </UserBubble>
              ))}

              {isStalled && (
                <p className="flex items-center gap-2 font-mono text-xs text-status-warn">
                  <CircleAlert className="size-4 shrink-0" aria-hidden />
                  Stopped responding
                  {request.lastSeenAt && ` ${formatAge(request.lastSeenAt, nowMs)} ago`}. The server
                  running it may have stopped.
                </p>
              )}
              {state === "stopped" && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-3 font-mono text-xs text-muted-foreground">
                  Stopped
                  {chat.taskId && retryButton("Continue")}
                </div>
              )}
              {state === "failed" && (
                <section
                  aria-label="Failure"
                  className="space-y-2.5 rounded-[2px] border border-status-fail/50 bg-status-fail-surface px-4 py-3.5"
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
                  className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[2px] border border-border bg-card px-4 py-3.5"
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
              <p role="status" className="sr-only">
                {liveLabel ?? STATE_LABELS[state]}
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

        {(composer || error || isStale) && (
          <div className="mx-auto w-full max-w-[44rem] shrink-0 space-y-2 px-3 pt-1 pb-3 sm:px-4 sm:pb-4">
            {isStale && !error && (
              <p role="alert" className="font-mono text-xs text-muted-foreground">
                Can&apos;t reach the server, so this chat may be out of date. Trying again.
              </p>
            )}
            {error && (
              <div
                role="alert"
                className="flex items-start justify-between gap-3 rounded-[2px] border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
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
            {composer}
          </div>
        )}
      </section>

      {panel && (
        <aside
          ref={panelRef}
          tabIndex={-1}
          aria-label={PANEL_LABELS[panel]}
          className={cn(
            "absolute inset-0 z-20 flex min-w-0 flex-col bg-background outline-none lg:static",
            isWide ? "lg:flex-1" : "lg:shrink-0 lg:border-l lg:border-border",
            !isWide && (panel === "stages" ? "lg:w-[25rem]" : "lg:w-[43%]"),
          )}
        >
          <div className="min-h-0 flex-1">
            {panel === "changes" ? (
              renderChanges(panelButtons)
            ) : panel === "stages" ? (
              <section aria-label="Stages" className="flex h-full flex-col">
                <div className="flex h-12 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
                  <h2 className="font-mono text-xs font-semibold text-foreground uppercase">
                    Stages
                  </h2>
                  {/* On a phone this covers the header that already says it. */}
                  <p className="mr-auto min-w-0 truncate px-3 font-mono text-xs text-muted-foreground lg:invisible">
                    {request.agents}
                  </p>
                  {renderGraph && isWideScreen && (
                    <Button
                      variant="ghost"
                      className="h-8 px-2 text-xs text-muted-foreground"
                      onClick={() => openFactory("blueprint")}
                    >
                      <Workflow aria-hidden />
                      Open graph
                    </Button>
                  )}
                  {closeButton}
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
                targetId={
                  source.kind === "task" ? source.detail.task.id : source.detail.run.id
                }
                isSampleMode={isSampleMode}
                isWideScreen={isWideScreen}
                renderGraph={renderGraph}
                onShowStageInChat={(runId) => showStage(runId)}
                onClose={closePanel}
              />
            ) : (
              <section aria-label="Details" className="flex h-full flex-col">
                <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border pr-2 pl-4">
                  <h2 className="mr-auto font-mono text-xs font-semibold text-foreground uppercase">
                    Details
                  </h2>
                  {panelButtons}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <DetailsPanel
                    source={source}
                    runId={detailsRunId}
                    onSelectRun={setDetailsRunId}
                    onOpenFactory={
                      renderGraph
                        ? () => openFactory(stages ? "blueprint" : "files")
                        : undefined
                    }
                    canWrite={canWrite}
                    isSampleMode={isSampleMode}
                    actions={actions}
                  />
                </div>
              </section>
            )}
          </div>
          <div className="flex shrink-0 gap-2 border-t border-border p-3 lg:hidden [&>*]:flex-1">
            <Button variant="outline" onClick={closePanel}>
              Back to chat
            </Button>
            {canWrite && isWaiting && gate && (
              <Button
                variant="signal"
                className="font-semibold"
                onClick={() => {
                  approve();
                  closePanel();
                }}
              >
                Approve
              </Button>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
