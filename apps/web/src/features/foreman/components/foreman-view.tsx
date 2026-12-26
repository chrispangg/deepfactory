"use client";

import {
  ArrowDown,
  ArrowLeft,
  BookOpen,
  FolderGit2,
  Kanban,
  Layers,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApprovalList } from "@/components/approval-list";
import { Composer, type ComposerTarget } from "@/components/composer";
import { Markdown } from "@/components/markdown";
import { formatWorkspaceRepoLabel } from "@/components/new-workspace-dialog";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import type { RequestItem } from "@/lib/requests";
import { stageLabel } from "@/lib/stages";
import { useFollowOutput } from "@/lib/use-follow-output";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type {
  CreateProjectTaskRequest,
  FactoryInfo,
  GateRecord,
  ProjectDocumentContentResponse,
  ProjectDocumentRecord,
  ProjectDocumentRevisionRecord,
  ProjectTaskRecord,
  PromoteWorkspaceFactoryPrRequest,
  PromoteWorkspaceFactoryPrResponse,
  RollbackProjectDocumentRequest,
  UpdateProjectTaskRequest,
  UpdateWorkspaceRequest,
  UpsertProjectDocumentRequest,
  WorkspaceDetailResponse,
} from "@/types/api";
import type {
  DocumentMutationResult,
  PendingWorkspaceMessage,
  TaskMutationResult,
} from "../hooks/use-foreman-workspace";
import { WorkerInspectorDrawer } from "./worker-inspector-drawer";
import { WorkspaceLibraryPanel } from "./workspace-library-panel";
import { WorkspaceMessageList } from "./workspace-message-list";
import { WorkspaceRunsPanel } from "./workspace-runs-panel";
import { WorkspaceSettingsPanel } from "./workspace-settings-panel";
import { type TaskBoardViewMode, WorkspaceTasksPanel } from "./workspace-tasks-panel";

const FOREMAN_TARGET_KEY = "__foreman__";

export interface ForemanGateAnswer {
  answer: "approved" | "revise";
  note?: string;
}

export type WorkerInspectorTab = "transcript" | "changes";

type PrimaryPanelTab = "workers" | "tasks" | "library";
type RightPanelMode = PrimaryPanelTab | "settings" | "inspector";

export function ForemanView({
  detail,
  workspaceRequests,
  projectTasks,
  documents,
  documentsRevision,
  factory,
  isSampleMode,
  canWrite,
  streamConnected,
  pendingMessages,
  isCoordinatorWorking,
  answering,
  headerStart,
  error,
  isStale,
  onDismissError,
  onSendMessage,
  onUpdateWorkspace,
  onStopRun,
  onStopTask,
  onAnswerGate,
  onCreateProjectTask,
  onUpdateProjectTask,
  onDeleteProjectTask,
  onReadDocumentContent,
  onListDocumentRevisions,
  onUpsertDocument,
  onDeleteDocument,
  onRollbackDocument,
  onPromoteFactoryPr,
  onNewWorkspace,
  renderWorkerInspector,
}: {
  detail: WorkspaceDetailResponse;
  workspaceRequests: RequestItem[];
  projectTasks: ProjectTaskRecord[];
  documents: ProjectDocumentRecord[];
  documentsRevision: number;
  factory: FactoryInfo | undefined;
  isSampleMode: boolean;
  canWrite: boolean;
  streamConnected: boolean;
  pendingMessages: PendingWorkspaceMessage[];
  isCoordinatorWorking: boolean;
  answering: ReadonlyMap<string, ForemanGateAnswer>;
  headerStart?: ReactNode;
  error: string | null;
  isStale: boolean;
  onDismissError: () => void;
  onSendMessage: (content: string) => Promise<boolean>;
  onUpdateWorkspace: (patch: UpdateWorkspaceRequest) => Promise<boolean>;
  onStopRun: (runId: string) => Promise<boolean>;
  onStopTask: (taskId: string) => Promise<boolean>;
  onAnswerGate: (gate: GateRecord, answer: ForemanGateAnswer) => Promise<boolean>;
  onCreateProjectTask: (body: CreateProjectTaskRequest) => Promise<TaskMutationResult>;
  onUpdateProjectTask: (
    taskId: string,
    patch: UpdateProjectTaskRequest,
  ) => Promise<TaskMutationResult>;
  onDeleteProjectTask: (taskId: string, expectedVersion?: number) => Promise<TaskMutationResult>;
  onReadDocumentContent: (target: {
    path?: string;
    id?: string;
    version?: number;
  }) => Promise<ProjectDocumentContentResponse | null>;
  onListDocumentRevisions: (documentId: string) => Promise<ProjectDocumentRevisionRecord[]>;
  onUpsertDocument: (body: UpsertProjectDocumentRequest) => Promise<DocumentMutationResult>;
  onDeleteDocument: (target: {
    id?: string;
    path?: string;
    expectedVersion?: number;
    expectedEtag?: string;
  }) => Promise<DocumentMutationResult>;
  onRollbackDocument: (
    documentId: string,
    body: RollbackProjectDocumentRequest,
  ) => Promise<DocumentMutationResult>;
  onPromoteFactoryPr: (
    body: PromoteWorkspaceFactoryPrRequest,
  ) => Promise<PromoteWorkspaceFactoryPrResponse | null>;
  onNewWorkspace?: () => void;
  renderWorkerInspector: (props: {
    targetId: string;
    initialTab: WorkerInspectorTab;
    onClose: () => void;
  }) => ReactNode;
}) {
  const isWideScreen = useMediaQuery(WIDE_SCREEN);
  const [rightPanel, setRightPanel] = useState<RightPanelMode | null>(() =>
    typeof window !== "undefined" && window.matchMedia(WIDE_SCREEN).matches ? "tasks" : null,
  );
  const [returnTab, setReturnTab] = useState<PrimaryPanelTab>("tasks");
  const [taskViewMode, setTaskViewMode] = useState<TaskBoardViewMode>("list");
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<WorkerInspectorTab>("transcript");
  const [isExpanded, setIsExpanded] = useState(false);
  const [targetKey, setTargetKey] = useState<string | undefined>(FOREMAN_TARGET_KEY);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  const { workspace, messages, runs, tasks, gates } = detail;
  const waitingGates = useMemo(
    () => gates.filter((gate) => !answering.has(gate.id)),
    [gates, answering],
  );
  const pendingAnswersCount = gates.length - waitingGates.length;

  const activeCount = useMemo(
    () =>
      workspaceRequests.filter(
        (item) =>
          item.state === "working" ||
          item.state === "queued" ||
          item.state === "stopping" ||
          item.state === "stalled",
      ).length,
    [workspaceRequests],
  );

  const openTaskCount = useMemo(
    () =>
      projectTasks.filter((t) => t.status !== "done" && t.status !== "cancelled").length,
    [projectTasks],
  );

  const { isBehind, jumpToLatest, onScroll } = useFollowOutput(
    scrollRef,
    messages,
    pendingMessages,
    isCoordinatorWorking,
    waitingGates.length,
  );

  const openInspector = useCallback(
    (id: string, tab: WorkerInspectorTab = "transcript") => {
      if (rightPanel === "workers" || rightPanel === "tasks" || rightPanel === "library") {
        setReturnTab(rightPanel);
      }
      setInspectedId(id);
      setInspectorTab(tab);
      setRightPanel("inspector");
    },
    [rightPanel],
  );

  const closePanel = useCallback(() => {
    setRightPanel(null);
    setInspectedId(null);
    setIsExpanded(false);
  }, []);

  const selectPrimaryTab = useCallback((tab: PrimaryPanelTab) => {
    setReturnTab(tab);
    setInspectedId(null);
    setRightPanel(tab);
    if (tab !== "tasks" && tab !== "library") {
      setIsExpanded(false);
    }
  }, []);

  const togglePanel = useCallback(
    (mode: PrimaryPanelTab | "settings") => {
      setIsExpanded(false);
      setRightPanel((current) => {
        if (current === mode) {
          setInspectedId(null);
          return null;
        }
        setInspectedId(null);
        if (mode !== "settings") setReturnTab(mode);
        return mode;
      });
    },
    [],
  );

  useEffect(() => {
    if (!rightPanel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      if (rightPanel === "inspector") {
        setInspectedId(null);
        setIsExpanded(false);
        setRightPanel(isWideScreen ? returnTab : null);
      } else {
        closePanel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rightPanel, isWideScreen, returnTab, closePanel]);

  const gateLabel = useCallback(
    (gate: GateRecord) => {
      const task = tasks.find((t) => t.id === gate.taskId);
      const taskTitle = task?.prompt
        ? task.prompt.length > 42
          ? `${task.prompt.slice(0, 42)}…`
          : task.prompt
        : gate.taskId;
      return `${taskTitle} › ${stageLabel(gate.stageName)}`;
    },
    [tasks],
  );

  const inspectedItemTitle = useMemo(() => {
    if (!inspectedId) return undefined;
    const req = workspaceRequests.find(
      (item) => item.id === inspectedId || item.runIds.includes(inspectedId),
    );
    if (req) return req.title;
    const run = runs.find((r) => r.id === inspectedId);
    if (run) return run.title ?? run.workerName;
    const task = tasks.find((t) => t.id === inspectedId);
    return task?.prompt;
  }, [inspectedId, workspaceRequests, runs, tasks]);

  // Keep Foreman as the default composer target even while child Blueprint gates wait for approval.
  const composerTargets: ComposerTarget[] = useMemo(() => {
    if (waitingGates.length === 0) return [];
    return [
      {
        key: FOREMAN_TARGET_KEY,
        label: `Foreman (${workspace.name})`,
        placeholder: `Message Foreman in ${workspace.name}...`,
      },
      ...waitingGates.map((gate) => ({
        key: gate.id,
        label: `Revise: ${gateLabel(gate)}`,
        placeholder: `Say what to change in ${gateLabel(gate)}`,
      })),
    ];
  }, [waitingGates, workspace.name, gateLabel]);

  const effectiveTargetKey =
    composerTargets.length === 0
      ? undefined
      : composerTargets.some((t) => t.key === targetKey)
        ? targetKey
        : FOREMAN_TARGET_KEY;

  const isArchived = workspace.status === "archived";
  const isPaused = workspace.status === "paused";

  const handleStopItem = (item: RequestItem) => {
    if (item.taskId) {
      void onStopTask(item.taskId);
    } else {
      void onStopRun(item.id);
    }
  };

  const handleTogglePause = () => {
    if (!canWrite || isArchived) return;
    void onUpdateWorkspace({ status: isPaused ? "active" : "paused" });
  };

  const composerNode = (() => {
    if (!canWrite) {
      return waitingGates.length > 0 ? (
        <div className="max-h-[45dvh] space-y-4 overflow-y-auto rounded-[2px] border border-signal bg-signal-surface px-4 py-3.5">
          {waitingGates.map((gate) => (
            <div key={gate.id}>
              <h3 className="mb-1 font-mono text-xs font-semibold text-signal-text">
                {gateLabel(gate)}
              </h3>
              <Markdown text={gate.prompt} />
            </div>
          ))}
          <p className="font-mono text-xs text-muted-foreground">
            Your account can&apos;t approve {waitingGates.length > 1 ? "these" : "this"} or send
            messages.
          </p>
        </div>
      ) : (
        <p className="rounded-[2px] border border-border bg-card px-3.5 py-2.5 font-mono text-xs text-muted-foreground">
          Your account has read-only access to this workspace.
        </p>
      );
    }

    const approvalBar =
      waitingGates.length > 0 ? (
        <ApprovalList
          alwaysShowLabels
          approvals={waitingGates.map((gate) => ({
            gate,
            label: gateLabel(gate),
            areChangesShown:
              rightPanel === "inspector" &&
              inspectorTab === "changes" &&
              (inspectedId === gate.taskId || inspectedId === gate.runId),
          }))}
          note={
            waitingGates.length > 1
              ? `${waitingGates.length} approvals waiting across this workspace. Foreman chat stays open below.`
              : "Foreman chat stays open while this Blueprint gate waits for your decision."
          }
          onApprove={(gate) => void onAnswerGate(gate, { answer: "approved" })}
          onAskForChanges={(gate) => {
            setTargetKey(gate.id);
            inputRef.current?.focus();
          }}
          onToggleChanges={(gate) => {
            const target = gate.taskId || gate.runId;
            const alreadyShowing =
              rightPanel === "inspector" &&
              inspectorTab === "changes" &&
              (inspectedId === gate.taskId || inspectedId === gate.runId);
            if (alreadyShowing) {
              setInspectedId(null);
              setRightPanel(isWideScreen ? returnTab : null);
            } else {
              openInspector(target, "changes");
            }
          }}
        />
      ) : undefined;

    return (
      <Composer
        chatId={`foreman:${workspace.id}`}
        inputRef={inputRef}
        targets={composerTargets}
        targetKey={effectiveTargetKey}
        onTargetChange={setTargetKey}
        placeholder={
          isArchived
            ? "This workspace is archived"
            : isPaused
              ? "Queue a message for when this workspace resumes..."
              : `Message Foreman in ${workspace.name}...`
        }
        disabled={isArchived}
        approval={approvalBar}
        hint={
          pendingAnswersCount > 0
            ? `Sending ${pendingAnswersCount} approval response${pendingAnswersCount === 1 ? "" : "s"}...`
            : isPaused
              ? "Workspace is paused. Messages are saved and queued until resumed."
              : undefined
        }
        onSend={async (text, chosenTarget) => {
          if (chosenTarget && chosenTarget !== FOREMAN_TARGET_KEY) {
            const gate = waitingGates.find((g) => g.id === chosenTarget);
            if (gate) {
              const ok = await onAnswerGate(gate, { answer: "revise", note: text });
              if (ok) setTargetKey(FOREMAN_TARGET_KEY);
              return ok;
            }
          }
          return onSendMessage(text);
        }}
      />
    );
  })();

  const isKanbanOpen = rightPanel === "tasks" && taskViewMode === "kanban";
  const isFullWidthPanel =
    isExpanded && (rightPanel === "inspector" || rightPanel === "tasks" || rightPanel === "library");
  const isPrimaryTabOpen =
    rightPanel === "workers" || rightPanel === "tasks" || rightPanel === "library";

  return (
    <div className="relative flex h-full min-w-0 flex-1 bg-background text-sm leading-relaxed text-foreground">
      <section
        aria-label="Foreman workspace"
        className={cn(
          "@container flex min-w-0 flex-1 flex-col",
          rightPanel && "max-lg:invisible",
          rightPanel && isFullWidthPanel && "lg:hidden",
        )}
      >
        <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 sm:gap-2 sm:px-3">
          {headerStart}
          <Button asChild size="icon" variant="ghost" className="text-foreground lg:hidden">
            <Link href={HOME_ROUTE} aria-label="All runs">
              <ArrowLeft />
            </Link>
          </Button>
          <div className="flex min-w-0 items-baseline gap-2.5 lg:pl-1">
            <h1
              className="min-w-0 truncate font-display text-[26px] text-foreground"
              title={workspace.name}
            >
              {workspace.name}
            </h1>
            <span
              className={cn(
                "hidden shrink-0 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] tracking-wider uppercase sm:inline-block",
                isPaused
                  ? "border-status-warn/50 bg-status-warn-surface text-status-warn"
                  : isArchived
                    ? "border-border bg-secondary text-muted-foreground"
                    : "border-border bg-secondary text-foreground",
              )}
            >
              {workspace.status}
            </span>
            {activeCount > 0 && (
              <span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums md:inline">
                {activeCount} active
              </span>
            )}
            {waitingGates.length > 0 && (
              <span className="hidden shrink-0 rounded-[2px] border border-signal bg-signal-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-signal-text tabular-nums sm:inline-block">
                {waitingGates.length} needs you
              </span>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
            {canWrite && onNewWorkspace && (
              <Button
                type="button"
                variant="ghost"
                className="px-1.5 text-xs text-muted-foreground lg:hidden"
                aria-label="New workspace"
                title="New workspace"
                onClick={onNewWorkspace}
              >
                <Plus />
              </Button>
            )}
            {canWrite && !isArchived && (
              <Button
                type="button"
                variant="ghost"
                className="px-1.5 text-xs text-muted-foreground sm:px-2"
                title={isPaused ? "Resume workspace" : "Pause workspace"}
                onClick={handleTogglePause}
              >
                {isPaused ? <Play /> : <Pause />}
                <span className="max-sm:sr-only">{isPaused ? "Resume" : "Pause"}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              className={cn(
                "px-1.5 text-xs sm:px-2",
                rightPanel === "tasks" ? "bg-secondary text-foreground" : "text-muted-foreground",
              )}
              aria-expanded={rightPanel === "tasks"}
              onClick={() => togglePanel("tasks")}
            >
              <Kanban />
              <span className="max-sm:sr-only">Tasks</span>
              {openTaskCount > 0 && (
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {openTaskCount}
                </span>
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={cn(
                "px-1.5 text-xs sm:px-2",
                rightPanel === "library"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground",
              )}
              aria-expanded={rightPanel === "library"}
              onClick={() => togglePanel("library")}
            >
              <BookOpen />
              <span className="max-sm:sr-only">Library</span>
              {documents.length > 0 && (
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {documents.length}
                </span>
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={cn(
                "px-1.5 text-xs sm:px-2",
                rightPanel === "workers" || rightPanel === "inspector"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground",
              )}
              aria-expanded={rightPanel === "workers" || rightPanel === "inspector"}
              onClick={() => togglePanel("workers")}
            >
              <Layers />
              <span className="max-sm:sr-only">Runs</span>
              {workspaceRequests.length > 0 && (
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {workspaceRequests.length}
                </span>
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={cn(
                "px-1.5 text-xs sm:px-2",
                rightPanel === "settings"
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground",
              )}
              aria-expanded={rightPanel === "settings"}
              title="Workspace settings"
              onClick={() => togglePanel("settings")}
            >
              <SlidersHorizontal />
              <span className="max-sm:sr-only">Settings</span>
            </Button>
            <ThemeToggle className="lg:hidden" />
          </div>
        </header>

        {/* Repo pills (0..N repos) + optional goal + SSE indicator */}
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-[11px]">
          {workspace.repos.length > 0 ? (
            <ul aria-label="Workspace repositories" className="flex flex-wrap items-center gap-1.5">
              {workspace.repos.map((repo, idx) => (
                <li
                  key={`${formatWorkspaceRepoLabel(repo)}-${idx}`}
                  className="inline-flex items-center gap-1 rounded-[2px] border border-border bg-card px-2 py-0.5 text-foreground"
                >
                  <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="max-w-[16rem] truncate">{formatWorkspaceRepoLabel(repo)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-[2px] border border-border bg-card px-2 py-0.5 text-muted-foreground">
              <FolderGit2 className="size-3 shrink-0" aria-hidden />
              No repos · Docs / research workspace
            </span>
          )}
          {workspace.goal && (
            <span
              className="hidden min-w-0 truncate text-muted-foreground md:inline"
              title={workspace.goal}
            >
              {workspace.goal}
            </span>
          )}
          {!isSampleMode && (
            <span
              className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[10px] tracking-wider text-muted-foreground uppercase"
              title={streamConnected ? "Live SSE connected" : "Reconnecting"}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  streamConnected ? "bg-status-ok" : "bg-status-warn",
                )}
              />
              {streamConnected ? "Live" : "Syncing"}
            </span>
          )}
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            tabIndex={0}
            role="region"
            aria-label="Foreman messages"
            className="relative h-full overflow-y-auto outline-none focus-visible:ring-1 focus-visible:ring-signal focus-visible:ring-inset"
          >
            <WorkspaceMessageList
              workspace={workspace}
              messages={messages}
              pendingMessages={pendingMessages}
              runs={runs}
              tasks={tasks}
              gates={gates}
              inspectedId={inspectedId}
              isCoordinatorWorking={isCoordinatorWorking}
              canWrite={canWrite}
              onInspect={(id) => openInspector(id, "transcript")}
              onQuickPrompt={(prompt) => {
                void onSendMessage(prompt);
              }}
            />
          </div>
          {isBehind && (
            <Button
              type="button"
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

        <div className="mx-auto w-full max-w-[44rem] shrink-0 space-y-2 px-3 pt-1 pb-3 sm:px-4 sm:pb-4">
          {isStale && !error && (
            <p role="alert" className="font-mono text-xs text-muted-foreground">
              Can&apos;t reach the server, so this workspace may be out of date. Trying again.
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
          {composerNode}
        </div>
      </section>

      {rightPanel && (
        <aside
          ref={panelRef}
          tabIndex={-1}
          aria-label={
            rightPanel === "inspector"
              ? "Worker inspector panel"
              : rightPanel === "settings"
                ? "Workspace settings panel"
                : rightPanel === "tasks"
                  ? "Workspace tasks panel"
                  : rightPanel === "library"
                    ? "Workspace library panel"
                    : "Workspace runs panel"
          }
          className={cn(
            "absolute inset-0 z-20 flex min-w-0 flex-col bg-background outline-none lg:static",
            isFullWidthPanel ? "lg:flex-1" : "lg:shrink-0 lg:border-l lg:border-border",
            !isFullWidthPanel &&
              (rightPanel === "inspector"
                ? "lg:w-[44%]"
                : isKanbanOpen
                  ? "lg:w-[58%] xl:w-[64%]"
                  : "lg:w-[25rem] xl:w-[28rem]"),
          )}
        >
          <div className="min-h-0 flex-1">
            {rightPanel === "inspector" && inspectedId ? (
              <WorkerInspectorDrawer
                targetId={inspectedId}
                title={inspectedItemTitle}
                isExpanded={isExpanded}
                onToggleExpand={() => setIsExpanded((v) => !v)}
                onBack={() => {
                  setInspectedId(null);
                  setIsExpanded(false);
                  setRightPanel(returnTab);
                }}
                onClose={closePanel}
              >
                {renderWorkerInspector({
                  targetId: inspectedId,
                  initialTab: inspectorTab,
                  onClose: closePanel,
                })}
              </WorkerInspectorDrawer>
            ) : rightPanel === "settings" ? (
              <section aria-label="Workspace settings" className="flex h-full flex-col">
                <div className="flex h-12 shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
                  <h2 className="font-mono text-xs font-semibold text-foreground uppercase">
                    Workspace settings
                  </h2>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="text-muted-foreground"
                    aria-label="Close settings"
                    title="Close (Esc)"
                    onClick={closePanel}
                  >
                    <X />
                  </Button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <WorkspaceSettingsPanel
                    workspace={workspace}
                    factory={factory}
                    canWrite={canWrite}
                    onSave={onUpdateWorkspace}
                    onPromoteFactoryPr={onPromoteFactoryPr}
                  />
                </div>
              </section>
            ) : isPrimaryTabOpen ? (
              <section
                aria-label="Workspace right panel"
                className="flex h-full min-h-0 flex-col"
              >
                <div className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
                  <div
                    role="tablist"
                    aria-label="Workspace panel tabs"
                    className="flex min-w-0 items-center gap-1 font-mono text-xs"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightPanel === "workers"}
                      onClick={() => selectPrimaryTab("workers")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-[2px] border px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                        rightPanel === "workers"
                          ? "border-foreground bg-card font-semibold text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Runs
                      <span className="text-[10px] text-muted-foreground tabular-nums">
                        {workspaceRequests.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightPanel === "tasks"}
                      onClick={() => selectPrimaryTab("tasks")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-[2px] border px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                        rightPanel === "tasks"
                          ? "border-foreground bg-card font-semibold text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Tasks
                      <span className="text-[10px] text-muted-foreground tabular-nums">
                        {projectTasks.length}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rightPanel === "library"}
                      onClick={() => selectPrimaryTab("library")}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-[2px] border px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                        rightPanel === "library"
                          ? "border-foreground bg-card font-semibold text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Library
                      <span className="text-[10px] text-muted-foreground tabular-nums">
                        {documents.length}
                      </span>
                    </button>
                  </div>

                  <div className="ml-auto flex shrink-0 items-center gap-0.5">
                    {(rightPanel === "tasks" || rightPanel === "library") && (
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="hidden text-muted-foreground lg:inline-flex"
                        aria-label={isExpanded ? "Restore split view" : "Expand panel"}
                        title={isExpanded ? "Restore split view" : "Expand panel"}
                        onClick={() => setIsExpanded((v) => !v)}
                      >
                        {isExpanded ? <Minimize2 /> : <Maximize2 />}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="text-muted-foreground"
                      aria-label="Close workspace panel"
                      title="Close (Esc)"
                      onClick={closePanel}
                    >
                      <X />
                    </Button>
                  </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto">
                  {rightPanel === "workers" ? (
                    <WorkspaceRunsPanel
                      items={workspaceRequests}
                      inspectedId={inspectedId}
                      isSampleMode={isSampleMode}
                      canWrite={canWrite}
                      onInspect={(id) => openInspector(id, "transcript")}
                      onStop={handleStopItem}
                    />
                  ) : rightPanel === "tasks" ? (
                    <WorkspaceTasksPanel
                      tasks={projectTasks}
                      workspaceRequests={workspaceRequests}
                      runs={runs}
                      blueprintTasks={tasks}
                      gates={waitingGates}
                      inspectedId={inspectedId}
                      canWrite={canWrite}
                      viewMode={taskViewMode}
                      onViewModeChange={setTaskViewMode}
                      onCreateTask={onCreateProjectTask}
                      onUpdateTask={onUpdateProjectTask}
                      onDeleteTask={onDeleteProjectTask}
                      onInspect={(id) => openInspector(id, "transcript")}
                      onApproveGate={(gate) => onAnswerGate(gate, { answer: "approved" })}
                      onStopRun={onStopRun}
                      onStopTask={onStopTask}
                    />
                  ) : (
                    <WorkspaceLibraryPanel
                      workspaceId={workspace.id}
                      documents={documents}
                      documentsRevision={documentsRevision}
                      isSampleMode={isSampleMode}
                      canWrite={canWrite}
                      onReadContent={onReadDocumentContent}
                      onListRevisions={onListDocumentRevisions}
                      onUpsertDocument={onUpsertDocument}
                      onDeleteDocument={onDeleteDocument}
                      onRollbackDocument={onRollbackDocument}
                    />
                  )}
                </div>
              </section>
            ) : null}
          </div>
          <div className="flex shrink-0 gap-2 border-t border-border p-3 lg:hidden">
            <Button type="button" variant="outline" className="flex-1" onClick={closePanel}>
              Back to Foreman
            </Button>
          </div>
        </aside>
      )}
    </div>
  );
}
