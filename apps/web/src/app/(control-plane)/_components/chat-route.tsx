"use client";

import { Loader2, PanelLeftOpen } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { Button } from "@/components/ui/button";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { ChangesView } from "@/features/changes/components/changes-view";
import { buildFileChanges, countChanges } from "@/features/changes/utils/run-changes";
import { ChatView } from "@/features/chat/components/chat-view";
import { useChanges, useChat } from "@/features/chat/hooks/use-chat";
import { useChatActions } from "@/features/chat/hooks/use-chat-actions";
import { buildContinuePayload } from "@/features/chat/utils/continue-run";
import { RequestSidebar } from "@/features/requests/components/request-sidebar";
import { useAnswerGate } from "@/features/requests/hooks/use-answer-gate";
import { useMarkOpened } from "@/features/requests/hooks/use-opened-requests";
import { getAgentNameInText, planAgent } from "@/lib/agents";
import { browserStorage } from "@/lib/browser-storage";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import { buildRequests } from "@/lib/requests";
import { SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import { fitsBlueprint } from "@/lib/stages";

const SIDEBAR_KEY = "specfoundry:chat-sidebar";

function Message({ headerStart, children }: { headerStart: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="p-2">{headerStart}</div>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-zinc-300">
        {children}
      </div>
    </div>
  );
}

function ChatLoader({ id, headerStart }: { id: string; headerStart: ReactNode }) {
  const {
    isSampleMode,
    authState,
    healthData,
    factoryData,
    loadSnapshot,
    refreshCloudRuns,
    handleCreateCloudRun,
    setBanner,
  } = useControlPlane();
  const { chat, source, error: loadError, reload } = useChat(
    id,
    isSampleMode,
    factoryData?.blueprintGraph,
  );
  const { diff, files, loading } = useChanges(chat?.changesRun, isSampleMode);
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
          <p className="flex items-center gap-2 text-zinc-400">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Loading
          </p>
        )}
      </Message>
    );
  }

  const detail = source.kind === "task" ? source.detail : undefined;
  const graph = detail?.blueprintGraph ?? factoryData?.blueprintGraph;
  // The page doesn't have the factory of a repo that brought its own.
  const nextAgent =
    factoryData && !chat.usesRepoFactory
      ? planAgent({ factory: factoryData.factory, runtime: healthData?.runtime })
      : undefined;
  const ranStages = detail?.stages;
  return (
    <ChatView
      chat={chat}
      source={source}
      linkedRunId={id === chat.id ? undefined : id}
      isSampleMode={isSampleMode}
      nextAgent={nextAgent && getAgentNameInText(nextAgent.harnessType)}
      canWrite={authState?.role !== "viewer"}
      // The answer is saved long before its request ends, so stop waiting once the gate closes.
      pendingAnswer={chat.gate && answering.get(chat.gate.id)}
      changes={totals}
      renderChanges={(buttons) => (
        <ChangesView diff={diff} files={files} loading={loading} actions={buttons} />
      )}
      renderGraph={
        graph && ranStages && fitsBlueprint(graph, ranStages)
          ? (props) => <BlueprintGraph graph={graph} {...props} />
          : undefined
      }
      headerStart={headerStart}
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
      onContinue={(text) => attempt(() => handleCreateCloudRun(buildContinuePayload(chat, text)))}
    />
  );
}

export function ChatPageClient() {
  const router = useRouter();
  const id = useSearchParams().get("id");
  const { isSampleMode, authState, factoryData, cloudRuns, runsLoadedAt, tasks, taskBlueprints, gates } =
    useControlPlane();
  const [isSidebarOpen, setIsSidebarOpen] = useState(
    () => browserStorage.get(SIDEBAR_KEY) !== "closed",
  );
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

  return (
    <div className="flex h-full">
      {isSidebarOpen && (
        <RequestSidebar
          requests={requests}
          currentId={id}
          isSampleMode={isSampleMode}
          user={authState?.authenticated ? authState.user : null}
          onCollapse={() => toggleSidebar(false)}
        />
      )}
      <ChatLoader
        key={id}
        id={id}
        headerStart={
          !isSidebarOpen && (
            <Button
              size="icon"
              variant="ghost"
              className="hidden text-zinc-400 lg:inline-flex"
              aria-label="Show sidebar"
              title="Show sidebar"
              onClick={() => toggleSidebar(true)}
            >
              <PanelLeftOpen />
            </Button>
          )
        }
      />
    </div>
  );
}
