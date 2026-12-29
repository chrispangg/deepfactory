"use client";

import { Loader2, PanelLeftOpen } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { MoveToWorkspaceDialog } from "@/components/move-to-workspace-dialog";
import { NewWorkspaceDialog } from "@/components/new-workspace-dialog";
import { Button } from "@/components/ui/button";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { ChangesView } from "@/features/changes/components/changes-view";
import { buildFileChanges, countChanges } from "@/features/changes/utils/run-changes";
import { ChatView } from "@/features/chat/components/chat-view";
import { useAnswerQuestion } from "@/features/chat/hooks/use-answer-question";
import { useChanges, useChat } from "@/features/chat/hooks/use-chat";
import { useChatActions } from "@/features/chat/hooks/use-chat-actions";
import { buildContinuePayload } from "@/features/chat/utils/continue-run";
import { RequestSidebar } from "@/features/requests/components/request-sidebar";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { useMarkOpened } from "@/features/requests/hooks/use-opened-requests";
import { getAgentNameInText, planAgent } from "@/lib/agents";
import { browserStorage } from "@/lib/browser-storage";
import { managerRoute, HOME_ROUTE } from "@/lib/control-plane-routes";
import { buildRequests } from "@/lib/requests";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";

const SIDEBAR_KEY = "deepfactory:chat-sidebar";

function Message({ headerStart, children }: { headerStart: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="p-2">{headerStart}</div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-foreground">
        {children}
      </div>
    </div>
  );
}

function ChatLoader({
  id,
  sessionId,
  headerStart,
  onNewWorkspace,
}: {
  id: string;
  sessionId?: string;
  headerStart: ReactNode;
  onNewWorkspace: () => void;
}) {
  const {
    isSampleMode,
    authState,
    healthData,
    factoryData,
    workspaces,
    coordinatorEnabled,
    loadSnapshot,
    refreshCloudRuns,
    handleCreateCloudRun,
    handleAttachToWorkspace,
    setBanner,
  } = useControlPlane();
  const { chat, source, error: loadError, reload } = useChat(
    id,
    isSampleMode,
    factoryData?.blueprintGraph,
    sessionId,
  );
  const [chosenBranch, setChosenBranch] = useState<string>();
  const [moveDialogOpen, setMoveDialogOpen] = useState(false);

  /** Whose changes to show while stages that run at the same time each have their own. */
  const changesBranch =
    chat?.branches.find(({ name }) => name === chosenBranch) ??
    chat?.branches.find(({ run }) => run.id === chat.request.gate?.runId) ??
    chat?.branches.find(({ changesRun }) => changesRun.id === chat.changesRun?.id) ??
    chat?.branches[0];
  const { diff, files, loading } = useChanges(
    changesBranch?.changesRun ?? chat?.changesRun,
    isSampleMode,
  );
  const totals = useMemo(() => countChanges(buildFileChanges(diff, files)), [diff, files]);

  const showSampleNotice = useCallback(() => setBanner(SAMPLE_MODE_WRITE_NOTICE), [setBanner]);
  const reloadAll = useCallback(
    async (options?: { fresh?: boolean }) => {
      await Promise.all([reload(options), refreshCloudRuns()]);
    },
    [reload, refreshCloudRuns],
  );
  const { actions, attempt, error, setError } = useChatActions({
    reload: reloadAll,
    onSampleWrite: isSampleMode ? showSampleNotice : null,
  });
  const refreshAfterAnswer = useCallback(async () => {
    await Promise.all([reload(), loadSnapshot()]);
  }, [reload, loadSnapshot]);
  const { answering, answerGate } = useAnswerGate({
    onChanged: refreshAfterAnswer,
    onError: setError,
  });
  const { answeringQuestions, answerQuestion } = useAnswerQuestion({
    onChanged: refreshAfterAnswer,
    onError: setError,
  });
  useMarkOpened(chat?.request, isSampleMode);

  if (!chat || !source) {
    if (isSampleMode || loadError?.notFound) {
      return (
        <Message headerStart={headerStart}>
          <p>There&apos;s no run with the ID {id}.</p>
          <Button asChild variant="outline">
            <Link href={HOME_ROUTE}>All runs</Link>
          </Button>
        </Message>
      );
    }
    return (
      <Message headerStart={headerStart}>
        {loadError ? (
          <>
            <p role="alert">This run didn&apos;t load. {loadError.message}</p>
            <Button variant="outline" onClick={() => void reload()}>
              Try again
            </Button>
          </>
        ) : (
          <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
            Loading
          </p>
        )}
      </Message>
    );
  }

  const detail = source.kind === "task" ? source.detail : undefined;
  const graph = detail?.blueprintGraph ?? factoryData?.blueprintGraph;
  const currentWorkspaceId =
    source.kind === "task" ? source.detail.task.workspaceId : source.detail.run.workspaceId;
  const currentWorkspace = currentWorkspaceId
    ? {
        id: currentWorkspaceId,
        name:
          workspaces.find((w) => w.workspace.id === currentWorkspaceId)?.workspace.name ??
          currentWorkspaceId,
      }
    : undefined;

  // The page doesn't have the factory of a repo that brought its own.
  const nextAgent =
    factoryData && !chat.usesRepoFactory
      ? planAgent({ factory: factoryData.factory, runtime: healthData?.runtime })
      : undefined;

  return (
    <>
      <ChatView
        chat={chat}
        source={source}
        linkedRunId={id === chat.id ? undefined : id}
        isSampleMode={isSampleMode}
        nextAgent={nextAgent && getAgentNameInText(nextAgent.harnessType)}
        canWrite={authState?.role !== "viewer"}
        answering={answering}
        changes={totals}
        changesBranch={changesBranch?.name}
        onChangesBranch={setChosenBranch}
        renderChanges={(buttons, picker) => (
          <ChangesView
            diff={diff}
            files={files}
            loading={loading}
            actions={buttons}
            picker={picker}
          />
        )}
        renderGraph={(props) => <BlueprintGraph {...props} />}
        fallbackGraph={graph}
        fallbackFactoryName={factoryData?.factory.name}
        runtime={healthData?.runtime}
        headerStart={headerStart}
        workspace={currentWorkspace}
        onMoveToWorkspace={
          coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST
            ? () => setMoveDialogOpen(true)
            : undefined
        }
        error={error}
        isStale={loadError !== null}
        onDismissError={() => setError(null)}
        actions={actions}
        onAnswer={async (gate, answer) => {
          if (isSampleMode) {
            showSampleNotice();
            return false;
          }
          setError(null);
          return answerGate(gate, answer);
        }}
        onAnswerQuestion={async (question, answers) => {
          if (isSampleMode) {
            showSampleNotice();
            return false;
          }
          setError(null);
          return answerQuestion(question, answers);
        }}
        answeringQuestions={answeringQuestions}
        onContinue={(text) => attempt(() => handleCreateCloudRun(buildContinuePayload(chat, text)))}
      />
      <MoveToWorkspaceDialog
        open={moveDialogOpen}
        onOpenChange={setMoveDialogOpen}
        workspaces={workspaces}
        currentWorkspaceId={currentWorkspaceId}
        itemLabel={chat.request.title}
        onNewWorkspace={onNewWorkspace}
        onMove={async (targetWorkspaceId) => {
          if (isSampleMode) {
            showSampleNotice();
            return false;
          }
          const target =
            source.kind === "task"
              ? { taskId: source.detail.task.id }
              : { runId: source.detail.run.id };
          const ok = await handleAttachToWorkspace(targetWorkspaceId, target);
          if (ok) {
            await reload({ fresh: true });
            const wsName =
              workspaces.find((w) => w.workspace.id === targetWorkspaceId)?.workspace.name ??
              targetWorkspaceId;
            setBanner(`Moved to workspace '${wsName}'.`);
          }
          return ok;
        }}
      />
    </>
  );
}

export function ChatPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const id = searchParams.get("id");
  const sessionId = searchParams.get("session") ?? undefined;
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
    coordinatorEnabled,
    handleCreateWorkspace,
  } = useControlPlane();
  const [isSidebarOpen, setIsSidebarOpen] = useState(
    () => browserStorage.get(SIDEBAR_KEY) !== "closed",
  );
  const [newWorkspaceOpen, setNewWorkspaceOpen] = useState(false);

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

  useEffect(() => {
    if (!id) router.replace(HOME_ROUTE);
  }, [id, router]);

  const toggleSidebar = (isOpen: boolean) => {
    setIsSidebarOpen(isOpen);
    browserStorage.set(SIDEBAR_KEY, isOpen ? "open" : "closed");
  };

  if (!id) return null;

  const canWrite = authState?.role !== "viewer";
  const showWorkspaces = coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST;

  return (
    <div className="flex h-full">
      {isSidebarOpen && (
        <RequestSidebar
          requests={requests}
          currentId={id}
          workspaces={workspaces}
          showWorkspaces={showWorkspaces}
          canCreateWorkspace={canWrite && showWorkspaces}
          onNewWorkspace={() => setNewWorkspaceOpen(true)}
          isSampleMode={isSampleMode}
          user={authState?.authenticated ? authState.user : null}
          onCollapse={() => toggleSidebar(false)}
        />
      )}
      <ChatLoader
        key={`${id}:${sessionId ?? ""}`}
        id={id}
        sessionId={sessionId}
        onNewWorkspace={() => setNewWorkspaceOpen(true)}
        headerStart={
          !isSidebarOpen && (
            <Button
              size="icon"
              variant="ghost"
              className="hidden text-muted-foreground lg:inline-flex"
              aria-label="Show sidebar"
              title="Show sidebar"
              onClick={() => toggleSidebar(true)}
            >
              <PanelLeftOpen />
            </Button>
          )
        }
      />
      <NewWorkspaceDialog
        open={newWorkspaceOpen}
        onOpenChange={setNewWorkspaceOpen}
        factory={factoryData?.factory}
        onCreate={async (payload) => {
          const created = await handleCreateWorkspace(payload);
          if (!created) return false;
          router.push(managerRoute(created.id));
          return true;
        }}
      />
    </div>
  );
}
