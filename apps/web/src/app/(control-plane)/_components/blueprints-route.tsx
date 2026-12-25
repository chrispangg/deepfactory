"use client";

import { CheckCircle2, Cpu, Loader2, Play, ShieldAlert, XCircle } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useControlPlane } from "@/app/provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StageOutline } from "@/components/stage-outline";
import { BlueprintGraph } from "@/features/blueprints/components/blueprint-graph";
import { RunTaskDialog } from "@/features/blueprints/components/run-task-dialog";
import { StageInspector } from "@/features/blueprints/components/stage-inspector";
import { ADMIN_ROUTES, chatRoute } from "@/lib/control-plane-routes";
import { buildTaskDetailRequest } from "@/lib/requests";
import { fitsBlueprint, getBlueprintSteps } from "@/lib/stages";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import type { TaskListItem } from "@/types/api";

function TaskStatusPill({ status }: { status: TaskListItem["task"]["status"] }) {
  switch (status) {
    case "completed":
      return (
        <Badge className="bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/15 font-mono text-[10px]">
          <CheckCircle2 className="mr-1 h-2.5 w-2.5" />
          completed
        </Badge>
      );
    case "waiting_on_gate":
      return (
        <Badge className="bg-amber-500/15 text-amber-300 hover:bg-amber-500/15 font-mono text-[10px]">
          <ShieldAlert className="mr-1 h-2.5 w-2.5" />
          gate open
        </Badge>
      );
    case "running":
      return (
        <Badge className="bg-sky-500/15 text-sky-300 hover:bg-sky-500/15 font-mono text-[10px]">
          <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
          running
        </Badge>
      );
    case "failed":
      return (
        <Badge className="bg-rose-500/15 text-rose-300 hover:bg-rose-500/15 font-mono text-[10px]">
          <XCircle className="mr-1 h-2.5 w-2.5" />
          failed
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary" className="font-mono text-[10px]">
          {status}
        </Badge>
      );
  }
}

export function BlueprintsPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    healthData,
    factoryData,
    isSampleMode,
    runsLoadedAt,
    stateStoreBadge,
    stateStoreName,
    stageNames,
    tasks,
    selectedTaskId,
    taskDetail,
    selectedStageId,
    setSelectedStageId,
    selectedStageNode,
    submittingGateId,
    handleCreateTask,
    handleSelectTask,
    handleRespondGate,
    openRunDetail,
  } = useControlPlane();
  const [runDialogOpen, setRunDialogOpen] = useState(false);

  const taskParam = searchParams.get("task") || searchParams.get("taskId");
  const stageParam = searchParams.get("stage");

  useEffect(() => {
    if (taskParam && taskParam !== selectedTaskId) {
      void handleSelectTask(taskParam);
    }
  }, [taskParam, selectedTaskId, handleSelectTask]);

  useEffect(() => {
    if (stageParam && stageParam !== selectedStageId) {
      setSelectedStageId(stageParam);
    }
  }, [stageParam, selectedStageId, setSelectedStageId]);

  const isWideScreen = useMediaQuery(WIDE_SCREEN);
  const graph = taskDetail?.blueprintGraph ?? factoryData?.blueprintGraph;
  const blueprintSteps = useMemo(() => graph && getBlueprintSteps(graph), [graph]);
  const hasChanged = Boolean(
    graph && taskDetail?.stages && !fitsBlueprint(graph, taskDetail.stages),
  );
  const steps = useMemo(
    () =>
      taskDetail && !hasChanged
        ? buildTaskDetailRequest(taskDetail, { graph, loadedAt: runsLoadedAt }).stages
        : undefined,
    [graph, taskDetail, hasChanged, runsLoadedAt],
  );

  if (!factoryData || !graph) return null;
  const factory = factoryData.factory;

  const handlePickTask = (taskId: string) => {
    void handleSelectTask(taskId);
    const params = new URLSearchParams({ task: taskId });
    router.replace(`${ADMIN_ROUTES.blueprint}?${params.toString()}`, { scroll: false });
  };

  const handlePickStage = (stageId: string) => {
    setSelectedStageId(stageId);
    const params = new URLSearchParams();
    if (selectedTaskId) params.set("task", selectedTaskId);
    params.set("stage", stageId);
    router.replace(`${ADMIN_ROUTES.blueprint}?${params.toString()}`, { scroll: false });
  };

  return (
    <div className="flex flex-col lg:grid lg:h-full lg:grid-cols-[270px_1fr_370px]">
      {/* Left Sidebar: Tasks & Factory Topology */}
      <aside className="flex shrink-0 flex-col border-b border-zinc-800/90 bg-zinc-950 lg:min-h-0 lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between border-b border-zinc-800/70 px-3.5 py-2.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Tasks ({tasks.length})
          </span>
          <div className="flex items-center gap-2.5">
            <span className="font-mono text-[10px] text-zinc-500">{stateStoreBadge}</span>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => setRunDialogOpen(true)}
            >
              <Play className="h-3 w-3" />
              Run Task
            </Button>
          </div>
        </div>
        <div className="max-h-36 overflow-y-auto lg:max-h-none lg:flex-1">
          <div className="space-y-1.5 p-2.5">
            {tasks.length === 0 ? (
              <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-center space-y-2">
                <p className="text-xs text-zinc-400">No tasks executed yet.</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() => setRunDialogOpen(true)}
                >
                  <Play className="mr-1 h-3 w-3" />
                  Launch First Task
                </Button>
              </div>
            ) : (
              tasks.map((item) => {
                const active = item.task.id === selectedTaskId;
                return (
                  <button
                    key={item.task.id}
                    type="button"
                    onClick={() => handlePickTask(item.task.id)}
                    className={`w-full rounded-lg border p-2.5 text-left transition-colors ${
                      active
                        ? "border-zinc-600 bg-zinc-900"
                        : "border-zinc-800/80 bg-zinc-950 hover:border-zinc-700 hover:bg-zinc-900/50"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono text-[11px] font-medium text-zinc-200">
                        {item.task.id}
                      </span>
                      <TaskStatusPill status={item.task.status} />
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-xs text-zinc-400">{item.task.prompt}</p>
                    <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-zinc-500">
                      <span>{item.runsCount} runs</span>
                      {item.activeStage && <span>@ {item.activeStage}</span>}
                      {item.scores.length > 0 && (
                        <span className="text-emerald-400">
                          {item.scores.filter((s) => s.passed).length}/{item.scores.length} pass
                        </span>
                      )}
                      {item.missingScores && item.missingScores.length > 0 && (
                        <span className="text-amber-300" title={item.missingScores.map((s) => `${s.scorerName}: ${s.reason}`).join("\n")}>
                          {item.missingScores.length} without a score
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Compact Factory Workers Summary */}
          <div className="hidden border-t border-zinc-800/70 p-3 space-y-2 lg:block">
            <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              Factory Workers ({Object.keys(factory.workers).length})
            </div>
            <div className="space-y-1">
              {Object.values(factory.workers).map((w) => (
                <div
                  key={w.name}
                  className="flex items-center justify-between rounded-md bg-zinc-900/60 px-2 py-1 text-[11px]"
                >
                  <span className="inline-flex items-center gap-1.5 font-mono text-zinc-200">
                    <Cpu className="h-3 w-3 text-zinc-500" />
                    {w.name}
                  </span>
                  <span className="font-mono text-[10px] text-zinc-500">{w.role}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </aside>

      <section
        aria-label="Stages"
        className="flex min-w-0 shrink-0 flex-col border-b border-zinc-800/90 lg:h-full lg:min-h-0 lg:border-r lg:border-b-0"
      >
        {taskDetail && (
          <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800/70 px-3 py-2 text-xs">
            <TaskStatusPill status={taskDetail.task.status} />
            <Link
              href={chatRoute(taskDetail.task.id)}
              className="min-w-0 truncate text-zinc-200 hover:underline"
            >
              {taskDetail.task.prompt}
            </Link>
          </div>
        )}
        {hasChanged && (
          <p className="shrink-0 border-b border-zinc-800/70 px-3 py-2 text-xs text-zinc-400">
            The Blueprint has changed since this task ran, so its progress isn&apos;t shown here.
          </p>
        )}
        {isWideScreen ? (
          <div className="min-h-0 flex-1">
            <BlueprintGraph
              // Shows the current stage again when another task is picked.
              key={taskDetail?.task.id}
              graph={graph}
              steps={steps}
              visits={hasChanged ? undefined : taskDetail?.runs}
              selectedStage={selectedStageId}
              onSelect={handlePickStage}
            />
          </div>
        ) : (
          <StageOutline
            steps={steps ?? blueprintSteps ?? []}
            runs={taskDetail?.runs ?? []}
            isTimed={!isSampleMode}
            onSelect={(step) => handlePickStage(step.name)}
          />
        )}
      </section>

      {/* Right: Stage Inspector & Transcript */}
      <aside className="min-h-0 bg-zinc-950 lg:h-full">
        <StageInspector
          stage={selectedStageNode}
          graph={graph}
          // A repo's worker can have the same name as one of the server's.
          factory={taskDetail?.task.factorySource ? null : factory}
          runtime={healthData?.runtime}
          taskDetail={taskDetail}
          onRespondGate={handleRespondGate}
          onInspectRun={openRunDetail}
          submittingGateId={submittingGateId}
        />
      </aside>

      <RunTaskDialog
        open={runDialogOpen}
        onOpenChange={setRunDialogOpen}
        stageNames={stageNames}
        stateStoreLabel={stateStoreName}
        onSubmit={handleCreateTask}
      />
    </div>
  );
}
