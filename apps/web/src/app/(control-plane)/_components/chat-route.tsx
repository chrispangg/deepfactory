"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { MoveToFactoryDialog } from "@/components/move-to-factory-dialog";
import { Button } from "@/components/ui/button";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { ChangesView } from "@/features/changes/components/changes-view";
import { buildFileChanges, countChanges } from "@/features/changes/utils/run-changes";
import { ChatView } from "@/features/chat/components/chat-view";
import { useAnswerQuestion } from "@/features/chat/hooks/use-answer-question";
import { useChanges, useChat } from "@/features/chat/hooks/use-chat";
import { useChatSessions } from "@/features/chat/hooks/use-chat-sessions";
import { useChatActions } from "@/features/chat/hooks/use-chat-actions";
import { buildContinuePayload } from "@/features/chat/utils/continue-run";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { useMarkOpened } from "@/features/requests/hooks/use-opened-requests";
import { getAgentNameInText, planAgent } from "@/lib/agents";
import { authCapabilities } from "@/lib/auth-roles";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import { useWorkspace } from "./workspace-frame";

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
  const {
    chat,
    source,
    error: loadError,
    reload,
  } = useChat(id, isSampleMode, factoryData?.blueprintGraph, sessionId);
  const sessions = useChatSessions(source, isSampleMode);
  const [mainDiffFor, setMainDiffFor] = useState<string>();
  const selected = sessions.current?.transcript;
  const showChildChanges = !!selected && mainDiffFor !== sessions.current?.href;
  useEffect(() => setMainDiffFor(undefined), [sessions.current?.href]);
  const [chosenBranch, setChosenBranch] = useState<string>();
  const [moveDialogOpen, setMoveDialogOpen] = useState(false);

  /** Whose changes to show while stages that run at the same time each have their own. */
  const changesBranch =
    chat?.branches.find(({ name }) => name === chosenBranch) ??
    chat?.branches.find(({ run }) => run.id === chat.request.gate?.runId) ??
    chat?.branches.find(({ changesRun }) => changesRun.id === chat.changesRun?.id) ??
    chat?.branches[0];
  const {
    diff,
    files,
    loading,
    error: changesError,
  } = useChanges(
    showChildChanges ? sessions.transcript.data?.run : (changesBranch?.changesRun ?? chat?.changesRun),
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
    source.kind === "task" ? source.detail.task.factoryId : source.detail.run.factoryId;
  const currentFactory = currentWorkspaceId
    ? {
        id: currentWorkspaceId,
        name:
          workspaces.find((w) => w.factory.id === currentWorkspaceId)?.factory.name ??
          currentWorkspaceId,
      }
    : undefined;
  const capabilities = authCapabilities(authState);

  // The page doesn't have the factory of a repo that brought its own.
  const nextAgent =
    factoryData && !chat.usesRepoFactory
      ? planAgent({ factory: factoryData.factory, runtime: healthData?.runtime })
      : undefined;

  return (
    <>
      <ChatView
        chat={chat}
        sessions={sessions}
        source={source}
        linkedRunId={id === chat.id ? undefined : id}
        isSampleMode={isSampleMode}
        nextAgent={nextAgent && getAgentNameInText(nextAgent.harnessType)}
        canWrite={capabilities.canWrite}
        canApproveGate={capabilities.canApproveGate}
        canManageFactory={capabilities.canManageFactory}
        answering={answering}
        changes={totals}
        showingChildChanges={showChildChanges}
        changesBranch={changesBranch?.name}
        onChangesBranch={setChosenBranch}
        renderChanges={(picker) => (
          <ChangesView
            diff={diff}
            files={files}
            key={
              showChildChanges
                ? sessions.current?.href
                : (changesBranch?.name ?? chat.changesRun?.id ?? id)
            }
            loading={loading || (showChildChanges && sessions.transcript.status === "loading")}
            showHeading={false}
            error={
              showChildChanges && sessions.transcript.status === "error"
                ? "Couldn’t load the child run. Retry from the session."
                : showChildChanges && !selected?.childRunId
                  ? "This step has no child run yet."
                  : changesError
            }
            picker={
              selected ? (
                <label className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
                  <span className="shrink-0">Changes for</span>
                  <select
                    className="h-7 min-w-0 rounded-md border border-border bg-card px-1.5 text-foreground"
                    value={showChildChanges ? (selected.childRunId ?? "") : chat.id}
                    onChange={(event) =>
                      setMainDiffFor(
                        event.target.value === chat.id ? sessions.current?.href : undefined,
                      )
                    }
                  >
                    <option value={selected.childRunId ?? ""}>{sessions.current?.label}</option>
                    <option value={chat.id}>Main chat</option>
                  </select>
                </label>
              ) : (
                picker
              )
            }
          />
        )}
        renderGraph={(props) => <BlueprintGraph {...props} />}
        fallbackGraph={graph}
        fallbackFactoryName={factoryData?.factory.name}
        runtime={healthData?.runtime}
        headerStart={headerStart}
        factory={currentFactory}
        onMoveToFactory={
          coordinatorEnabled && !process.env.NEXT_PUBLIC_DEMO_REQUEST && capabilities.canManageFactory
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
      <MoveToFactoryDialog
        open={moveDialogOpen}
        onOpenChange={setMoveDialogOpen}
        factories={workspaces}
        currentFactoryId={currentWorkspaceId}
        itemLabel={chat.request.title}
        onNewFactory={onNewWorkspace}
        onMove={async (targetFactoryId) => {
          if (isSampleMode) {
            showSampleNotice();
            return false;
          }
          const target =
            source.kind === "task"
              ? { blueprintRunId: source.detail.task.id }
              : { runId: source.detail.run.id };
          const ok = await handleAttachToWorkspace(targetFactoryId, target);
          if (ok) {
            await reload({ fresh: true });
            const factoryName =
              workspaces.find((w) => w.factory.id === targetFactoryId)?.factory.name ?? targetFactoryId;
            setBanner(`Moved to factory '${factoryName}'.`);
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
  const { headerStart, openNewFactory } = useWorkspace();

  useEffect(() => {
    if (!id) router.replace(HOME_ROUTE);
  }, [id, router]);

  if (!id) return null;
  return (
    <ChatLoader
      key={id}
      id={id}
      sessionId={sessionId}
      onNewWorkspace={openNewFactory}
      headerStart={headerStart}
    />
  );
}
