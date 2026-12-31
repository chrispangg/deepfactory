"use client";

import {
  FileDiff,
  FolderKanban,
  Loader2,
  MessageSquare,
  PanelLeftOpen,
  Plus,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { ApprovalList } from "@/components/approval-list";
import { Composer } from "@/components/composer";
import { NewFactoryDialog } from "@/components/new-factory-dialog";
import { QuestionList } from "@/components/question-list";
import { Button } from "@/components/ui/button";
import { ChangesView } from "@/features/changes/components/changes-view";
import { buildFileChanges, countChanges } from "@/features/changes/utils/run-changes";
import { LiveLine, TurnList, UserBubble } from "@/features/chat/components/turn-list";
import { useAnswerQuestion } from "@/features/chat/hooks/use-answer-question";
import { useChanges, useChat } from "@/features/chat/hooks/use-chat";
import { useChatActions } from "@/features/chat/hooks/use-chat-actions";
import { FactoryManagerView, type WorkerInspectorTab } from "@/features/factory-manager/components/factory-manager-view";
import { useFactoryManagerWorkspace } from "@/features/factory-manager/hooks/use-factory-manager-workspace";
import { RequestSidebar } from "@/features/requests/components/request-sidebar";
import { AppFactorySwitcher } from "./factory-switcher";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { authCapabilities } from "@/lib/auth-roles";
import { browserStorage } from "@/lib/browser-storage";
import { ACCESS_ROUTE, managerRoute, HOME_ROUTE } from "@/lib/control-plane-routes";
import { buildRequests } from "@/lib/requests";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import { stageLabel } from "@/lib/stages";
import { useFollowOutput } from "@/lib/use-follow-output";
import { cn } from "@/lib/utils";
import type { GateRecord, BlueprintRunListItem } from "@/types/api";

const SIDEBAR_KEY = "deepfactory:chat-sidebar";

function ShellMessage({
  headerStart,
  children,
}: {
  headerStart: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-12 items-center border-b border-border px-2">{headerStart}</div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-foreground">
        {children}
      </div>
    </div>
  );
}

/** Inline side-by-side worker / Blueprint inspector composed at the app layer (zero cross-feature imports). */
function InlineWorkerInspector({
  targetId,
  initialTab,
  onTabChange,
  onMutated,
}: {
  targetId: string;
  initialTab: WorkerInspectorTab;
  onTabChange: (tab: WorkerInspectorTab) => void;
  onMutated: () => Promise<void>;
}) {
  const { isSampleMode, authState, factoryData, setBanner } = useControlPlane();
  const [tab, setTab] = useState<WorkerInspectorTab>(initialTab);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, targetId]);

  const { chat, source, error: loadError, reload } = useChat(
    targetId,
    isSampleMode,
    factoryData?.blueprintGraph,
  );
  const changesRun =
    chat?.branches.find(({ run }) => run.id === chat.request.gate?.runId)?.changesRun ??
    chat?.changesRun;
  const { diff, files, loading: changesLoading } = useChanges(changesRun, isSampleMode);
  const totals = useMemo(() => countChanges(buildFileChanges(diff, files)), [diff, files]);

  const showSampleNotice = useCallback(() => setBanner(SAMPLE_MODE_WRITE_NOTICE), [setBanner]);
  const reloadAll = useCallback(
    async (options?: { fresh?: boolean }) => {
      await Promise.all([reload(options), onMutated()]);
    },
    [reload, onMutated],
  );
  const { actions, error, setError } = useChatActions({
    reload: reloadAll,
    onSampleWrite: isSampleMode ? showSampleNotice : null,
  });
  const { answering, answerGate } = useAnswerGate({
    onChanged: async () => {
      await Promise.all([reload(), onMutated()]);
    },
    onError: setError,
  });
  const { answeringQuestions, answerQuestion } = useAnswerQuestion({
    onChanged: async () => {
      await Promise.all([reload(), onMutated()]);
    },
    onError: setError,
  });

  const { onScroll } = useFollowOutput(scrollRef, chat, answering, tab);

  if (!chat || !source) {
    return (
      <div className="flex h-full items-center justify-center p-6 font-mono text-xs text-muted-foreground">
        {loadError ? (
          <div className="space-y-2 text-center">
            <p role="alert" className="text-status-fail">
              Could not load worker: {loadError.message}
            </p>
            <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>
              Try again
            </Button>
          </div>
        ) : (
          <span className="flex items-center gap-2">
            <Loader2 className="size-3.5 animate-spin text-signal-text" aria-hidden />
            Loading worker transcript...
          </span>
        )}
      </div>
    );
  }

  const capabilities = authCapabilities(authState);
  const { request, activeRuns } = chat;
  const waitingGates = request.gates.filter((gate) => !answering.has(gate.id));
  const openQuestions = chat.questions.filter((question) => question.status === "open");
  const questionLabel = (question: (typeof chat.questions)[number]) => {
    const run = question.runId ? chat.runs.find((candidate) => candidate.id === question.runId) : undefined;
    if (run?.stageName) return stageLabel(run.stageName);
    return run?.title ?? "Agent question";
  };
  const messageable = activeRuns.filter(({ status }) => status !== "cancelling");
  const isActive =
    request.state === "working" ||
    request.state === "queued" ||
    request.state === "stopping" ||
    request.state === "stalled";
  const liveLabel =
    isActive && !chat.turns.some((t) => t.live) ? "Working" : null;
  const onStop =
    chat.blueprintRunId && chat.canStopTask
      ? () => void actions.stopBlueprintRun(chat.blueprintRunId!)
      : messageable[0]
        ? () => void actions.stop(messageable[0]!.id)
        : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="tablist"
        aria-label="Worker inspector views"
        className="flex shrink-0 items-center gap-1 border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-xs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "transcript"}
          onClick={() => {
            setTab("transcript");
            onTabChange("transcript");
          }}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
            tab === "transcript"
              ? "border-foreground bg-card font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          <MessageSquare className="size-3" aria-hidden />
          Transcript
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "changes"}
          onClick={() => {
            setTab("changes");
            onTabChange("changes");
          }}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
            tab === "changes"
              ? "border-foreground bg-card font-medium text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          <FileDiff className="size-3" aria-hidden />
          Changes
          {totals.files > 0 && (
            <span className="tabular-nums text-muted-foreground">{totals.files}</span>
          )}
          {totals.additions > 0 && (
            <span className="text-status-ok tabular-nums">+{totals.additions}</span>
          )}
          {totals.deletions > 0 && (
            <span className="text-status-fail tabular-nums">−{totals.deletions}</span>
          )}
        </button>
      </div>

      {tab === "changes" ? (
        <div className="min-h-0 flex-1">
          <ChangesView diff={diff} files={files} loading={changesLoading} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            tabIndex={0}
            role="region"
            aria-label="Worker transcript"
            className="min-h-0 flex-1 overflow-y-auto px-4 py-4 outline-none focus-visible:ring-1 focus-visible:ring-signal focus-visible:ring-inset"
          >
            <div className="space-y-5 text-sm">
              <TurnList
                turns={chat.turns}
                isOpen={request.state !== "pr" && request.state !== "done"}
                isTimed={!isSampleMode}
              />
              {liveLabel && <LiveLine label={liveLabel} isTimed={!isSampleMode} />}
              {chat.queued.map((msg) => (
                <UserBubble key={msg.id} text={msg.content} pending note="Queued" />
              ))}
              {request.state === "failed" && request.errorMessage && (
                <p className="rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail">
                  {request.errorMessage}
                </p>
              )}
            </div>
          </div>

          {capabilities.canWrite ? (
            <div className="shrink-0 space-y-2 border-t border-border p-3">
              {error && (
                <p
                  role="alert"
                  className="rounded-md border border-status-fail/50 bg-status-fail-surface px-2.5 py-1.5 font-mono text-xs text-status-fail"
                >
                  {error}
                </p>
              )}
              <Composer
                chatId={`inspector:${targetId}`}
                inputRef={inputRef}
                placeholder={
                  chat.blueprintRunId &&
                  !isActive &&
                  waitingGates.length === 0 &&
                  openQuestions.length === 0
                    ? "Blueprint finished — open full chat to continue"
                    : "Send a direct follow-up to this worker..."
                }
                disabled={Boolean(
                  chat.blueprintRunId && !isActive && waitingGates.length === 0 && openQuestions.length === 0,
                )}
                approval={
                  waitingGates.length > 0 || openQuestions.length > 0 ? (
                    <>
                      <QuestionList
                        questions={openQuestions}
                        answering={answeringQuestions}
                        labelFor={questionLabel}
                        onAnswer={async (question, answers) => {
                          if (isSampleMode) {
                            showSampleNotice();
                            return false;
                          }
                          return answerQuestion(question, answers);
                        }}
                      />
                      {waitingGates.length > 0 && (
                        <ApprovalList
                          approvals={waitingGates.map((gate) => ({
                            gate,
                            label: stageLabel(gate.stageName),
                            areChangesShown: false,
                          }))}
                          canApprove={capabilities.canApproveGate}
                          canAskForChanges={capabilities.canApproveGate}
                          readOnlyNote={
                            capabilities.canApproveGate
                              ? undefined
                              : "Your account can send follow-ups but cannot approve human gates."
                          }
                          onApprove={(gate) => {
                            if (isSampleMode) {
                              showSampleNotice();
                              return;
                            }
                            void answerGate(gate, { answer: "approved" });
                          }}
                          onAskForChanges={() => inputRef.current?.focus()}
                          onToggleChanges={() => setTab("changes")}
                        />
                      )}
                    </>
                  ) : undefined
                }
                onSend={async (text) => {
                  if (waitingGates.length > 0) {
                    if (isSampleMode) {
                      showSampleNotice();
                      return false;
                    }
                    return answerGate(waitingGates[0]!, { answer: "revise", note: text });
                  }
                  const targetRunId = messageable[0]?.id ?? (!chat.blueprintRunId ? chat.id : undefined);
                  if (!targetRunId) return false;
                  return actions.send(targetRunId, text);
                }}
                onStop={onStop}
              />
            </div>
          ) : (
            <div className="shrink-0 space-y-2 border-t border-border p-3">
              {waitingGates.length > 0 && capabilities.canApproveGate && (
                <ApprovalList
                  approvals={waitingGates.map((gate) => ({
                    gate,
                    label: stageLabel(gate.stageName),
                    areChangesShown: false,
                  }))}
                  canAskForChanges={false}
                  onApprove={(gate) => {
                    if (isSampleMode) {
                      showSampleNotice();
                      return;
                    }
                    void answerGate(gate, { answer: "approved" });
                  }}
                  onAskForChanges={() => {}}
                  onToggleChanges={() => setTab("changes")}
                />
              )}
              <p className="font-mono text-xs text-muted-foreground">
                {capabilities.canApproveGate
                  ? "Your account has read-only access to this factory and can answer approval gates."
                  : "Your account has read-only access to this factory."}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FactoryManagerWorkspaceLoader({
  factoryId,
  headerStart,
  onNewFactory,
}: {
  factoryId: string;
  headerStart: ReactNode;
  onNewFactory: () => void;
}) {
  const {
    isSampleMode,
    authState,
    factoryData,
    tasks: allTasks,
    taskBlueprints,
    runsLoadedAt,
    loadSnapshot,
    refreshWorkspaces,
    organizations,
    teams,
    setBanner,
  } = useControlPlane();

  const onWorkspaceMutated = useCallback(async () => {
    await Promise.all([refreshWorkspaces(), loadSnapshot()]);
  }, [refreshWorkspaces, loadSnapshot]);

  const {
    detail,
    projectTasks,
    documents,
    documentsRevision,
    loadError,
    actionError,
    setActionError,
    streamConnected,
    pendingMessages,
    isCoordinatorWorking,
    reload,
    sendMessage,
    updateFactory,
    stopRun,
    stopBlueprintRun,
    createTask,
    updateTask,
    deleteTask,
    listTaskRuns,
    readDocumentContent,
    listDocumentRevisions,
    upsertDocument,
    deleteDocument,
    rollbackDocument,
    promoteFactoryPr,
    updateManagerContext,
  } = useFactoryManagerWorkspace(factoryId, isSampleMode, onWorkspaceMutated);

  const { answering, answerGate } = useAnswerGate({
    onChanged: async () => {
      await Promise.all([reload(), onWorkspaceMutated()]);
    },
    onError: setActionError,
  });
  const { answeringQuestions, answerQuestion } = useAnswerQuestion({
    onChanged: async () => {
      await Promise.all([reload(), onWorkspaceMutated()]);
    },
    onError: setActionError,
  });

  const showSampleNotice = useCallback(() => setBanner(SAMPLE_MODE_WRITE_NOTICE), [setBanner]);
  const permissions = authCapabilities(authState);

  // Build unified RequestItems for the factory's linked standalone runs and Blueprint Runs.
  const workspaceRequests = useMemo(() => {
    if (!detail) return [];
    const globalTaskMap = new Map(allTasks.map((item) => [item.task.id, item]));
    const taskItems: BlueprintRunListItem[] = detail.blueprintRuns.map((task) => {
      const existing = globalTaskMap.get(task.id);
      if (existing) return existing;
      const taskGates = detail.gates.filter((g) => g.blueprintRunId === task.id);
      const taskRuns = detail.runs.filter((r) => r.blueprintRunId === task.id);
      return {
        task,
        runsCount: taskRuns.length,
        openGate: taskGates[0],
        openGates: taskGates,
        scores: [],
      };
    });
    const enrichedGates = detail.gates.map((gate) => {
      const task = detail.blueprintRuns.find((t) => t.id === gate.blueprintRunId);
      return {
        gate,
        taskPrompt: task?.prompt ?? gate.stageName,
        taskStatus: task?.status ?? "waiting_on_gate",
      };
    });
    return buildRequests({
      runs: detail.runs,
      tasks: taskItems,
      openGates: enrichedGates,
      graph: factoryData?.blueprintGraph,
      blueprints: taskBlueprints,
      loadedAt: runsLoadedAt,
    });
  }, [detail, allTasks, factoryData, taskBlueprints, runsLoadedAt]);

  if (!detail) {
    if (isSampleMode || loadError?.notFound) {
      return (
        <ShellMessage headerStart={headerStart}>
          <p>There&apos;s no factory with the ID {factoryId}.</p>
          <Button asChild variant="outline">
            <Link href={HOME_ROUTE}>All runs</Link>
          </Button>
        </ShellMessage>
      );
    }
    return (
      <ShellMessage headerStart={headerStart}>
        {loadError ? (
          <>
            <p role="alert">This factory didn&apos;t load. {loadError.message}</p>
            <Button type="button" variant="outline" onClick={() => void reload()}>
              Try again
            </Button>
          </>
        ) : (
          <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
            Loading factory
          </p>
        )}
      </ShellMessage>
    );
  }

  const factoryRole =
    detail.role ??
    (authState?.role === "viewer" || authState?.role === "approver"
      ? authState.role
      : authState?.authEnabled
        ? "owner"
        : "owner");
  const organizationName = organizations.find((org) => org.id === detail.factory.organizationId)?.name;
  const teamName = teams.find((team) => team.id === detail.factory.teamId)?.name;
  const accessHref =
    detail.factory.kind === "personal"
      ? undefined
      : `${ACCESS_ROUTE}?${new URLSearchParams({ factory: detail.factory.id }).toString()}`;

  return (
    <FactoryManagerView
      detail={detail}
      workspaceRequests={workspaceRequests}
      projectTasks={projectTasks}
      documents={documents}
      documentsRevision={documentsRevision}
      factory={factoryData?.factory}
      isSampleMode={isSampleMode}
      permissions={permissions}
      factoryRole={factoryRole}
      organizationName={organizationName}
      teamName={teamName}
      accessHref={accessHref}
      onUpdateManagerContext={async (patch) => {
        if (isSampleMode) return updateManagerContext(patch);
        return updateManagerContext(patch);
      }}
      streamConnected={streamConnected}
      pendingMessages={pendingMessages}
      isCoordinatorWorking={isCoordinatorWorking}
      answering={answering}
      answeringQuestions={answeringQuestions}
      headerStart={headerStart}
      mobileHeaderStart={<AppFactorySwitcher variant="topbar" />}
      error={actionError}
      isStale={loadError !== null}
      onDismissError={() => setActionError(null)}
      onSendMessage={async (content) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        return sendMessage(content);
      }}
      onUpdateWorkspace={async (patch) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        return updateFactory(patch);
      }}
      onStopRun={async (runId) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        return stopRun(runId);
      }}
      onStopTask={async (blueprintRunId) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        return stopBlueprintRun(blueprintRunId);
      }}
      onAnswerGate={async (gate: GateRecord, answer) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        setActionError(null);
        return answerGate(gate, answer);
      }}
      onAnswerQuestion={async (question, answers) => {
        if (isSampleMode) {
          showSampleNotice();
          return false;
        }
        setActionError(null);
        return answerQuestion(question, answers);
      }}
      onCreateProjectTask={async (body) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return createTask(body);
      }}
      onUpdateProjectTask={async (blueprintRunId, patch) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return updateTask(blueprintRunId, patch);
      }}
      onLoadTaskRuns={listTaskRuns}
      onDeleteProjectTask={async (blueprintRunId, expectedVersion) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return deleteTask(blueprintRunId, expectedVersion);
      }}
      onReadDocumentContent={readDocumentContent}
      onListDocumentRevisions={listDocumentRevisions}
      onUpsertDocument={async (body) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return upsertDocument(body);
      }}
      onDeleteDocument={async (target) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return deleteDocument(target);
      }}
      onRollbackDocument={async (documentId, body) => {
        if (isSampleMode) {
          showSampleNotice();
          return { ok: false, error: SAMPLE_MODE_WRITE_NOTICE };
        }
        return rollbackDocument(documentId, body);
      }}
      onPromoteFactoryPr={async (body) => {
        if (isSampleMode) {
          showSampleNotice();
          return null;
        }
        return promoteFactoryPr(body);
      }}
      onNewFactory={onNewFactory}
      renderWorkerInspector={({ targetId, initialTab, onTabChange }) => (
        <InlineWorkerInspector
          key={targetId}
          targetId={targetId}
          initialTab={initialTab}
          onTabChange={onTabChange}
          onMutated={async () => {
            await Promise.all([reload(), onWorkspaceMutated()]);
          }}
        />
      )}
    />
  );
}

export function FactoryManagerPageClient() {
  const router = useRouter();
  const id = useSearchParams().get("id");
  const {
    isSampleMode,
    authState,
    factoryData,
    cloudRuns,
    runsLoadedAt,
    tasks,
    taskBlueprints,
    gates,
    workspaces,
    organizations,
    teams,
    activeFactoryId,
    setActiveFactory,
    coordinatorEnabled,
    loading,
    handleCreateWorkspace,
  } = useControlPlane();

  const [isSidebarOpen, setIsSidebarOpen] = useState(
    () => browserStorage.get(SIDEBAR_KEY) !== "closed",
  );
  const [newFactoryOpen, setNewFactoryOpen] = useState(false);
  const createdNavigationRef = useRef(false);

  const requests = useMemo(
    () =>
      buildRequests({
        runs: cloudRuns,
        tasks,
        openGates: gates,
        graph: factoryData?.blueprintGraph,
        blueprints: taskBlueprints,
        loadedAt: runsLoadedAt,
      }),
    [cloudRuns, runsLoadedAt, tasks, taskBlueprints, gates, factoryData],
  );

  const activeWorkspaces = useMemo(
    () => workspaces.filter((item) => item.factory.status !== "archived"),
    [workspaces],
  );

  useEffect(() => {
    if (!id || !coordinatorEnabled) return;
    setActiveFactory(id);
  }, [coordinatorEnabled, id, setActiveFactory]);

  // Visiting `/manager` with no `?id=` opens the persisted, personal or most recent Factory.
  useEffect(() => {
    if (id) {
      createdNavigationRef.current = false;
      return;
    }
    if (loading || !coordinatorEnabled || newFactoryOpen || createdNavigationRef.current) return;
    const preferred =
      activeWorkspaces.find((item) => item.factory.id === activeFactoryId) ??
      activeWorkspaces.find((item) => item.factory.kind === "personal") ??
      activeWorkspaces[0];
    if (preferred) {
      router.replace(managerRoute(preferred.factory.id));
    }
  }, [id, loading, coordinatorEnabled, newFactoryOpen, activeWorkspaces, activeFactoryId, router]);

  const toggleSidebar = (isOpen: boolean) => {
    setIsSidebarOpen(isOpen);
    browserStorage.set(SIDEBAR_KEY, isOpen ? "open" : "closed");
  };

  const capabilities = authCapabilities(authState);
  const headerStart = !isSidebarOpen ? (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="hidden text-muted-foreground lg:inline-flex"
      aria-label="Show sidebar"
      title="Show sidebar"
      onClick={() => toggleSidebar(true)}
    >
      <PanelLeftOpen />
    </Button>
  ) : null;

  return (
    <div className="flex h-full">
      {isSidebarOpen && (
        <RequestSidebar
          requests={requests}
          currentId={null}
          workspaces={workspaces}
          currentWorkspaceId={id}
          topSlot={<AppFactorySwitcher variant="sidebar" />}
          showWorkspaces={coordinatorEnabled}
          canCreateWorkspace={capabilities.canCreateFactory && coordinatorEnabled}
          onNewWorkspace={() => setNewFactoryOpen(true)}
          isSampleMode={isSampleMode}
          user={authState?.authenticated ? authState.user : null}
          onCollapse={() => toggleSidebar(false)}
        />
      )}

      {!coordinatorEnabled ? (
        <ShellMessage headerStart={headerStart}>
          <h1 className="font-display text-3xl text-foreground">Factory Manager is disabled</h1>
          <p className="max-w-md text-xs text-muted-foreground">
            This server has <code>coordinator.enabled: false</code> in <code>runtime.yaml</code>.
          </p>
          <Button asChild variant="outline">
            <Link href={HOME_ROUTE}>Back to runs</Link>
          </Button>
        </ShellMessage>
      ) : id ? (
        <FactoryManagerWorkspaceLoader
          key={id}
          factoryId={id}
          headerStart={headerStart}
          onNewFactory={() => setNewFactoryOpen(true)}
        />
      ) : (
        <ShellMessage headerStart={headerStart}>
          <div className="max-w-md space-y-4 rounded-md border border-border bg-card p-6 text-left">
            <div className="flex items-center gap-2 font-mono text-xs text-signal-text uppercase">
              <FolderKanban className="size-4" aria-hidden />
              Factory Manager
            </div>
            <h1 className="font-display text-[32px] text-foreground">
              Coordinate parallel agents from one chat
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Create a factory to give the Factory Manager standing instructions and 0..N repositories. Factory Manager spawns independent Agent Runs and Blueprint Runs while chat stays open.
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              {capabilities.canCreateFactory && (
                <Button type="button" onClick={() => setNewFactoryOpen(true)}>
                  <Plus className="size-4" aria-hidden />
                  New factory
                </Button>
              )}
              <Button asChild variant="outline">
                <Link href={HOME_ROUTE}>All runs</Link>
              </Button>
            </div>
          </div>
        </ShellMessage>
      )}

      <NewFactoryDialog
        open={newFactoryOpen}
        onOpenChange={setNewFactoryOpen}
        factory={factoryData?.factory}
        organizations={organizations}
        teams={teams}
        defaultOrganizationId={
          activeFactoryId
            ? workspaces.find((item) => item.factory.id === activeFactoryId)?.factory.organizationId
            : undefined
        }
        onCreate={async (payload) => {
          createdNavigationRef.current = true;
          const created = await handleCreateWorkspace(payload);
          if (!created) {
            createdNavigationRef.current = false;
            return false;
          }
          setActiveFactory(created.id);
          router.push(managerRoute(created.id));
          return true;
        }}
      />
    </div>
  );
}
