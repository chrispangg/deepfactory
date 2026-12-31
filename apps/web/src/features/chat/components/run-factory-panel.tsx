import { ArrowLeft, FileCode2, GitBranch, Loader2, Server, Workflow } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { StageOutline } from "@/components/stage-outline";
import { Button } from "@/components/ui/button";
import {
  getAllSteps,
  getBlueprintSteps,
  getCurrentSteps,
  getLeafSteps,
  type StageStep,
} from "@/lib/stages";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphNode,
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryResolutionInfo,
  FactorySource,
  RunRecord,
} from "@/types/api";
import type { RunFactoryState } from "../hooks/use-run-factory";
import { FactoryFilesViewer } from "./factory-files-viewer";
import { RunStageInspector } from "./run-stage-inspector";

export type RunFactoryTab = "blueprint" | "files";

export interface RunFactoryGraphProps {
  graph: BlueprintGraphPayload;
  steps?: StageStep[];
  visits?: RunRecord[];
  selectedStage: string | null;
  canSelect: (stage: { id: string }) => boolean;
  onSelect: (stageName: string) => void;
}

interface RunFactoryPanelProps {
  title: string;
  tab: RunFactoryTab;
  onTabChange: (tab: RunFactoryTab) => void;
  filePath?: string;
  onFilePathChange: (path: string) => void;
  runFactory: RunFactoryState;
  fallbackGraph?: BlueprintGraphPayload;
  fallbackFactorySource?: FactorySource;
  fallbackFactoryName?: string;
  runtime?: ControlPlaneRuntimeInfo;
  /** Progress steps when viewing a Blueprint task; undefined for standalone runs. */
  taskSteps?: StageStep[];
  runs: RunRecord[];
  runIdsInChat: ReadonlySet<string>;
  canWrite: boolean;
  targetKind?: "task" | "run";
  targetId?: string;
  isSampleMode: boolean;
  isWideScreen: boolean;
  renderGraph: (props: RunFactoryGraphProps) => ReactNode;
  onShowStageInChat: (runId: string) => void;
  onClose: () => void;
}

function pickDefaultStage(
  graph: BlueprintGraphPayload | undefined,
  steps: StageStep[] | undefined,
): string | null {
  if (!graph) return null;
  if (steps && steps.length > 0) {
    const active = getCurrentSteps(steps)[0];
    if (active) return active.name;
    const visited = getLeafSteps(steps).filter((s) => s.visits > 0);
    const lastVisited = visited.at(-1);
    if (lastVisited) return lastVisited.name;
  }
  const firstLeaf = graph.nodes.find((n) => n.kind === "leaf");
  return firstLeaf?.id ?? null;
}

function PinnedBadge({
  sourceKind,
  definitionSource,
  factoryName,
  gitSha,
  resolution,
}: {
  sourceKind: "repo" | "server";
  definitionSource?: FactorySource;
  factoryName?: string;
  gitSha?: string;
  resolution?: FactoryResolutionInfo;
}) {
  if (sourceKind === "repo" && definitionSource) {
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs text-foreground"
        title={
          resolution?.reason ??
          `${definitionSource.owner}/${definitionSource.name} · ${definitionSource.branch} at ${definitionSource.commit}`
        }
      >
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate">
          {definitionSource.owner}/{definitionSource.name}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {definitionSource.branch} @ {definitionSource.commit.slice(0, 7)}
        </span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs text-foreground"
      title={
        resolution?.reason ??
        (factoryName
          ? `Server factory: ${factoryName}${gitSha ? ` at ${gitSha}` : ""}`
          : "Server factory")
      }
    >
      <Server className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate">Server factory</span>
      {factoryName && (
        <span className="hidden truncate text-muted-foreground xl:inline">· {factoryName}</span>
      )}
      {gitSha && <span className="shrink-0 text-muted-foreground">@ {gitSha.slice(0, 7)}</span>}
    </span>
  );
}

export function RunFactoryPanel({
  title,
  tab,
  onTabChange,
  filePath,
  onFilePathChange,
  runFactory,
  fallbackGraph,
  fallbackFactorySource,
  fallbackFactoryName,
  runtime,
  taskSteps,
  runs,
  runIdsInChat,
  canWrite,
  targetKind,
  targetId,
  isSampleMode,
  isWideScreen,
  renderGraph,
  onShowStageInChat,
  onClose,
}: RunFactoryPanelProps) {
  const graph = runFactory.data?.blueprintGraph ?? fallbackGraph;
  const factory = runFactory.data?.factory ?? null;
  const definitionSource = runFactory.data?.definitionSource ?? fallbackFactorySource;
  const sourceKind: "repo" | "server" =
    runFactory.data?.sourceKind ?? (definitionSource ? "repo" : "server");
  const factoryName = factory?.name ?? fallbackFactoryName ?? "factory";
  const gitSha = runFactory.data?.gitSha ?? definitionSource?.commit;

  const outlineSteps = useMemo(
    () => taskSteps ?? (graph ? getBlueprintSteps(graph) : []),
    [taskSteps, graph],
  );
  const leafCount = useMemo(() => getLeafSteps(outlineSteps).length, [outlineSteps]);

  const stepByName = useMemo(
    () => new Map(getAllSteps(taskSteps ?? []).map((step) => [step.name, step])),
    [taskSteps],
  );
  const nodeById = useMemo(
    () => new Map<string, BlueprintGraphNode>((graph?.nodes ?? []).map((n) => [n.id, n])),
    [graph],
  );
  const availableFilePaths = useMemo(
    () => new Set((runFactory.data?.files ?? []).map((f) => f.path)),
    [runFactory.data?.files],
  );

  const [selectedStageId, setSelectedStageId] = useState<string | null>(() =>
    pickDefaultStage(graph, taskSteps),
  );
  const [phoneShowingInspector, setPhoneShowingInspector] = useState(false);

  useEffect(() => {
    if (!graph) return;
    if (selectedStageId && nodeById.has(selectedStageId)) return;
    setSelectedStageId(pickDefaultStage(graph, taskSteps));
  }, [graph, nodeById, selectedStageId, taskSteps]);

  const selectedStage = selectedStageId ? (nodeById.get(selectedStageId) ?? null) : null;
  const selectedStep = selectedStageId ? stepByName.get(selectedStageId) : undefined;
  const selectedStageRuns = useMemo(
    () => (selectedStageId ? runs.filter((r) => r.stageName === selectedStageId) : []),
    [runs, selectedStageId],
  );
  const selectedRunIdInChat =
    selectedStep?.runId && runIdsInChat.has(selectedStep.runId) ? selectedStep.runId : undefined;

  const handleViewInFiles = (targetPath: string) => {
    onFilePathChange(targetPath);
    onTabChange("files");
  };

  const tabClass = (isActive: boolean) =>
    cn(
      "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 font-mono text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
      isActive ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
    );

  return (
    <section aria-label="Blueprint and factory files" className="flex h-full min-h-0 flex-col">
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-2 py-2 sm:h-12 sm:flex-nowrap sm:px-3 sm:py-0">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:flex-initial sm:max-w-[36%]">
          <Button
            size="icon"
            variant="ghost"
            className="shrink-0 text-foreground"
            aria-label="Back to chat"
            title="Back to chat (Esc)"
            onClick={onClose}
          >
            <ArrowLeft />
          </Button>
          <h2 className="min-w-0 truncate font-sans text-sm font-medium text-foreground" title={title}>
            {title}
          </h2>
        </div>

        <div
          role="tablist"
          aria-label="Run factory view"
          className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-card p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "blueprint"}
            onClick={() => onTabChange("blueprint")}
            className={tabClass(tab === "blueprint")}
          >
            <Workflow className="size-3.5" aria-hidden />
            Blueprint
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            onClick={() => onTabChange("files")}
            className={tabClass(tab === "files")}
          >
            <FileCode2 className="size-3.5" aria-hidden />
            Factory files
          </button>
        </div>

        <div className="flex w-full min-w-0 items-center justify-between gap-2 px-1 sm:ml-auto sm:w-auto sm:px-0">
          <PinnedBadge
            sourceKind={sourceKind}
            definitionSource={definitionSource}
            factoryName={factoryName}
            gitSha={gitSha}
            resolution={runFactory.data?.resolution}
          />
          {runFactory.data?.resolution && (
            <span
              data-testid="run-factory-resolution"
              title={runFactory.data.resolution.reason}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-1.5 py-1 font-mono text-[10px] text-muted-foreground"
            >
              <span className="size-1.5 rounded-full bg-signal" aria-hidden />
              {runFactory.data.resolution.source} definition
            </span>
          )}
          {tab === "blueprint" && leafCount > 0 && (
            <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums sm:hidden">
              {leafCount} {leafCount === 1 ? "stage" : "stages"}
            </span>
          )}
        </div>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1">
        {tab === "blueprint" ? (
          !graph ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center font-mono text-xs text-muted-foreground">
              {runFactory.error ? (
                <>
                  <p role="alert">Couldn&apos;t load the Blueprint. {runFactory.error}</p>
                  <Button variant="outline" size="sm" onClick={() => void runFactory.reload()}>
                    Try again
                  </Button>
                </>
              ) : (
                <p className="flex items-center gap-2">
                  <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
                  Loading Blueprint
                </p>
              )}
            </div>
          ) : isWideScreen ? (
            <div className="flex h-full min-h-0 min-w-0">
              <div className="min-h-0 min-w-0 flex-1">
                {renderGraph({
                  graph,
                  steps: taskSteps,
                  visits: taskSteps ? runs : undefined,
                  selectedStage: selectedStageId,
                  canSelect: () => true,
                  onSelect: (stageName) => setSelectedStageId(stageName),
                })}
              </div>
              <div
                aria-label="Stage details"
                className="w-72 shrink-0 border-l border-border bg-background xl:w-80"
              >
                <RunStageInspector
                  stage={selectedStage}
                  graph={graph}
                  factory={factory}
                  runtime={runtime}
                  step={selectedStep}
                  stageRuns={selectedStageRuns}
                  canShowInChat={Boolean(selectedRunIdInChat)}
                  onShowInChat={
                    selectedRunIdInChat ? () => onShowStageInChat(selectedRunIdInChat) : undefined
                  }
                  onViewInFiles={availableFilePaths.size > 0 ? handleViewInFiles : undefined}
                  availableFilePaths={availableFilePaths}
                />
              </div>
            </div>
          ) : phoneShowingInspector && selectedStage ? (
            <RunStageInspector
              stage={selectedStage}
              graph={graph}
              factory={factory}
              runtime={runtime}
              step={selectedStep}
              stageRuns={selectedStageRuns}
              canShowInChat={Boolean(selectedRunIdInChat)}
              onShowInChat={
                selectedRunIdInChat ? () => onShowStageInChat(selectedRunIdInChat) : undefined
              }
              onViewInFiles={availableFilePaths.size > 0 ? handleViewInFiles : undefined}
              availableFilePaths={availableFilePaths}
              onBack={() => setPhoneShowingInspector(false)}
            />
          ) : (
            <div className="h-full overflow-y-auto">
              <StageOutline
                steps={outlineSteps}
                runs={taskSteps ? runs : []}
                isTimed={!isSampleMode}
                canSelect={() => true}
                onSelect={(step) => {
                  setSelectedStageId(step.name);
                  setPhoneShowingInspector(true);
                }}
              />
            </div>
          )
        ) : runFactory.loading && !runFactory.data ? (
          <div className="flex h-full items-center justify-center gap-2 p-6 font-mono text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
            Loading factory files
          </div>
        ) : runFactory.error && !runFactory.data ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center font-mono text-xs text-muted-foreground">
            <p role="alert">Couldn&apos;t load factory files. {runFactory.error}</p>
            <Button variant="outline" size="sm" onClick={() => void runFactory.reload()}>
              Try again
            </Button>
          </div>
        ) : (
          <FactoryFilesViewer
            files={runFactory.data?.files ?? []}
            filesAvailable={runFactory.data?.filesAvailable ?? false}
            sourceKind={sourceKind}
            factoryName={factoryName}
            definitionSource={definitionSource}
            gitSha={gitSha}
            selectedPath={filePath}
            onSelectPath={onFilePathChange}
            targetKind={targetKind}
            targetId={targetId}
            canEdit={
              sourceKind === "repo" &&
              Boolean(definitionSource) &&
              Boolean(runFactory.data?.filesAvailable) &&
              canWrite &&
              !isSampleMode &&
              runFactory.data?.edit?.canEdit !== false
            }
            readOnlyReason={
              !canWrite
                ? "Your account has read-only access to this factory."
                : runFactory.data?.edit?.canEdit === false
                  ? runFactory.data.edit.reason
                  : undefined
            }
            editRevision={runFactory.data?.edit?.editRevision}
            openPrs={runFactory.data?.edit?.openPrs}
          />
        )}
      </div>
    </section>
  );
}
