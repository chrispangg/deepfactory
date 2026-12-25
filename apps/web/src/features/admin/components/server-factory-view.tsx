"use client";

import {
  ArrowLeft,
  Check,
  Copy,
  FileCode2,
  FileText,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  Server,
  Workflow,
} from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { StageOutline } from "@/components/stage-outline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { describeAgent, planAgent } from "@/lib/agents";
import { api, type AuthMeResponse } from "@/lib/api-client";
import { SAMPLE_FACTORY_FILES } from "@/lib/sample-data";
import { getBlueprintSteps, getLeafSteps, getStageLabel } from "@/lib/stages";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphNode,
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryEditableFile,
  FactoryFileCategory,
  FactoryInfo,
  FactoryResponse,
  HealthResponse,
} from "@/types/api";

export type ServerFactoryViewTab = "overview" | "blueprint" | "files";

export interface ServerFactoryGraphProps {
  graph: BlueprintGraphPayload;
  selectedStage: string | null;
  canSelect: (stage: { id: string }) => boolean;
  onSelect: (stageName: string) => void;
}

interface ServerFactoryViewProps {
  factoryData: FactoryResponse | null;
  healthData: HealthResponse | null;
  authState: AuthMeResponse | null;
  stateStoreName: string;
  sseConnected: boolean;
  isSampleMode: boolean;
  snapshotRevision: number;
  view: ServerFactoryViewTab;
  onViewChange: (view: ServerFactoryViewTab) => void;
  selectedStageId: string | null;
  onSelectStage: (stageId: string) => void;
  renderGraph: (props: ServerFactoryGraphProps) => ReactNode;
}

const CATEGORY_ORDER: FactoryFileCategory[] = [
  "manifest",
  "stage",
  "worker",
  "runner",
  "scorer",
  "skill",
  "automation",
  "webhook",
  "benchmark",
];

const CATEGORY_LABELS: Record<FactoryFileCategory, string> = {
  manifest: "Factory",
  stage: "Stages",
  worker: "Workers",
  runner: "Runners",
  scorer: "Scorers",
  skill: "Skills",
  automation: "Automations",
  webhook: "Webhooks",
  benchmark: "Benchmarks",
};

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  return `${(sizeBytes / 1024).toFixed(1)} KB`;
}

function groupFiles(
  files: FactoryEditableFile[],
): Array<{ category: FactoryFileCategory; label: string; files: FactoryEditableFile[] }> {
  const byCategory = new Map<FactoryFileCategory, FactoryEditableFile[]>();
  for (const file of files) {
    const list = byCategory.get(file.category) ?? [];
    list.push(file);
    byCategory.set(file.category, list);
  }
  return CATEGORY_ORDER.flatMap((category) => {
    const list = byCategory.get(category);
    if (!list || list.length === 0) return [];
    return [{ category, label: CATEGORY_LABELS[category], files: list }];
  });
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 border-t border-zinc-800/80 py-2.5 text-[13px] sm:flex-row sm:gap-6">
      <dt className="shrink-0 text-zinc-400 sm:w-44">{label}</dt>
      <dd className="min-w-0 break-words text-zinc-100">{children}</dd>
    </div>
  );
}

function InspectorSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="text-xs font-medium text-zinc-400">{title}</h4>
      {children}
    </section>
  );
}

function StageDetails({
  stage,
  graph,
  factory,
  runtime,
  availableFilePaths,
  onViewInFiles,
  onBack,
}: {
  stage: BlueprintGraphNode | null;
  graph: BlueprintGraphPayload;
  factory: FactoryInfo;
  runtime?: ControlPlaneRuntimeInfo;
  availableFilePaths: ReadonlySet<string>;
  onViewInFiles: (path: string) => void;
  onBack?: () => void;
}) {
  if (!stage) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[13px] text-zinc-400">
        Select a stage to inspect its instructions, worker, approvals, and transitions.
      </div>
    );
  }

  const childNames = new Set(
    graph.nodes.filter((node) => node.scopePath.includes(stage.id)).map((node) => node.id),
  );
  const nextEdges = graph.edges.filter(
    ({ source, target }) => source === stage.id && !childNames.has(target),
  );
  const canSendBackToHere = new Set(
    graph.edges.filter(({ target }) => target === stage.id).map(({ source }) => source),
  );

  const workerName = stage.worker ?? graph.rootWorker;
  const worker = workerName ? factory.workers[workerName] : undefined;
  const plannedAgent = workerName ? planAgent({ factory, runtime, worker: workerName }) : undefined;
  const agentDescription = plannedAgent ? describeAgent(plannedAgent) : undefined;

  const promptFileTarget =
    stage.promptFile && availableFilePaths.has(stage.promptFile) ? stage.promptFile : undefined;
  const defaultFileTarget =
    promptFileTarget ?? (availableFilePaths.has("factory.yaml") ? "factory.yaml" : undefined);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <div className="space-y-5 text-[13px] leading-relaxed">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-100"
            >
              <ArrowLeft className="size-3.5" aria-hidden />
              All stages
            </button>
          )}

          <div className="space-y-1">
            {stage.scopePath.length > 0 && (
              <p className="text-xs text-zinc-400">
                {stage.scopePath.map((scopeId) => getStageLabel(graph, scopeId)).join(" › ")}
              </p>
            )}
            <h3 className="text-base font-medium text-zinc-100">
              {getStageLabel(graph, stage.id)}
            </h3>
            <p className="font-mono text-xs text-zinc-500">{stage.id}</p>
          </div>

          {(stage.prompt || stage.promptFile) && (
            <InspectorSection title="Instructions">
              {stage.prompt && (
                <p className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-3 whitespace-pre-wrap break-words text-zinc-200">
                  {stage.prompt}
                </p>
              )}
              {stage.promptFile && (
                <p className="text-xs text-zinc-400">
                  From{" "}
                  {promptFileTarget ? (
                    <button
                      type="button"
                      onClick={() => onViewInFiles(promptFileTarget)}
                      className="font-mono text-zinc-300 underline-offset-4 hover:text-zinc-100 hover:underline"
                    >
                      {stage.promptFile}
                    </button>
                  ) : (
                    <span className="font-mono text-zinc-300">{stage.promptFile}</span>
                  )}
                </p>
              )}
            </InspectorSection>
          )}

          {stage.inputs && (
            <InspectorSection title="Inputs">
              <p className="break-words text-zinc-300">{stage.inputs}</p>
            </InspectorSection>
          )}

          {stage.outputs && (
            <InspectorSection title="Outputs">
              <p className="break-words text-zinc-300">{stage.outputs}</p>
            </InspectorSection>
          )}

          {stage.gates.length > 0 && (
            <InspectorSection title="Approvals">
              <ul className="space-y-2">
                {stage.gates.map((gate) => (
                  <li
                    key={gate.name}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5"
                  >
                    <p className="font-mono text-xs text-zinc-200">
                      {gate.name}
                      <span className="font-sans text-zinc-400">
                        {gate.when ? ` — ${gate.when}` : " — every time"}
                      </span>
                    </p>
                    {gate.prompt && <p className="mt-1 text-xs text-zinc-300">{gate.prompt}</p>}
                  </li>
                ))}
              </ul>
            </InspectorSection>
          )}

          {workerName && (
            <InspectorSection title="Worker">
              <p className="text-zinc-200">
                <span className="font-mono">{workerName}</span>
                {agentDescription && <span className="text-zinc-400"> · {agentDescription}</span>}
              </p>
              {worker?.runner && (
                <p className="text-xs text-zinc-500">
                  Runner: <span className="font-mono">{worker.runner}</span>
                  {worker.skills.length > 0 &&
                    ` · Skills: ${worker.skills.map((s) => s.name).join(", ")}`}
                </p>
              )}
              {worker && worker.secrets.length > 0 && (
                <p className="text-xs text-zinc-500">
                  Secrets: <span className="font-mono">{worker.secrets.join(", ")}</span>
                </p>
              )}
            </InspectorSection>
          )}

          {nextEdges.length > 0 && (
            <InspectorSection title="Next">
              <dl className="space-y-2">
                {nextEdges.map((edge) => {
                  const targetLabel =
                    edge.target === "__end__" ? "Finish" : getStageLabel(graph, edge.target);
                  const loopsBack =
                    edge.target !== stage.id && canSendBackToHere.has(edge.target);
                  return (
                    <Fragment key={edge.id}>
                      <dt className="text-zinc-200">
                        {targetLabel}
                        {loopsBack && (
                          <span className="text-zinc-400">, which can send it back here</span>
                        )}
                      </dt>
                      {edge.when && <dd className="text-xs text-zinc-400">{edge.when}</dd>}
                    </Fragment>
                  );
                })}
              </dl>
            </InspectorSection>
          )}
        </div>
      </div>

      {defaultFileTarget && (
        <div className="flex shrink-0 items-center gap-2 border-t border-zinc-800 px-4 py-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-[13px] text-zinc-300"
            onClick={() => onViewInFiles(defaultFileTarget)}
          >
            <FileCode2 className="size-3.5" aria-hidden />
            View in Factory files
          </Button>
        </div>
      )}
    </div>
  );
}

export function ServerFactoryView({
  factoryData,
  healthData,
  authState,
  stateStoreName,
  sseConnected,
  isSampleMode,
  snapshotRevision,
  view,
  onViewChange,
  selectedStageId,
  onSelectStage,
  renderGraph,
}: ServerFactoryViewProps) {
  const isWideScreen = useMediaQuery(WIDE_SCREEN);
  const [files, setFiles] = useState<FactoryEditableFile[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [phoneShowingInspector, setPhoneShowingInspector] = useState(false);

  const loadFiles = useCallback(async () => {
    if (isSampleMode) {
      setFiles(SAMPLE_FACTORY_FILES.files);
      setFilesError(null);
      setFilesLoading(false);
      return;
    }
    setFilesLoading(true);
    try {
      const res = await api.listFactoryFiles();
      setFiles(res.files);
      setFilesError(null);
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : String(err));
    } finally {
      setFilesLoading(false);
    }
  }, [isSampleMode]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles, snapshotRevision]);

  const factory = factoryData?.factory ?? null;
  const graph = factoryData?.blueprintGraph ?? null;
  const runtime = healthData?.runtime;

  const outlineSteps = useMemo(() => (graph ? getBlueprintSteps(graph) : []), [graph]);
  const leafCount = useMemo(() => getLeafSteps(outlineSteps).length, [outlineSteps]);

  const nodeById = useMemo(
    () => new Map<string, BlueprintGraphNode>((graph?.nodes ?? []).map((n) => [n.id, n])),
    [graph],
  );

  const effectiveStageId = useMemo(() => {
    if (selectedStageId && nodeById.has(selectedStageId)) return selectedStageId;
    const firstLeaf = graph?.nodes.find((n) => n.kind === "leaf");
    return firstLeaf?.id ?? null;
  }, [graph, nodeById, selectedStageId]);

  const selectedStage = effectiveStageId ? (nodeById.get(effectiveStageId) ?? null) : null;

  const fileGroups = useMemo(() => groupFiles(files), [files]);
  const availableFilePaths = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  const activeFile = useMemo(() => {
    if (files.length === 0) return null;
    if (selectedFilePath) {
      const exact = files.find((f) => f.path === selectedFilePath);
      if (exact) return exact;
    }
    return files.find((f) => f.path === "factory.yaml") ?? files[0]!;
  }, [files, selectedFilePath]);

  const activeLines = useMemo(
    () => (activeFile ? activeFile.content.split("\n") : []),
    [activeFile],
  );

  const handleCopyFile = async () => {
    if (!activeFile) return;
    try {
      await navigator.clipboard.writeText(activeFile.content);
      setCopiedPath(activeFile.path);
      window.setTimeout(() => {
        setCopiedPath((current) => (current === activeFile.path ? null : current));
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const handleJumpToFile = (path: string) => {
    setSelectedFilePath(path);
    onViewChange("files");
  };

  if (!factory || !graph) {
    return (
      <div className="flex h-full items-center justify-center p-12 text-xs text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
        Loading server factory...
      </div>
    );
  }

  const workers = Object.values(factory.workers);
  const runners = Object.values(factory.runners);
  const scorers = Object.values(factory.scorers);
  const counts = healthData?.counts ?? {
    workers: workers.length,
    runners: runners.length,
    stages: leafCount,
    scorers: scorers.length,
  };

  const tabClass = (isActive: boolean) =>
    cn(
      "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
      isActive ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200",
    );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header + view switcher */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-zinc-800/90 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <Server className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-semibold text-zinc-100">Server factory</h1>
              <Badge variant="outline" className="border-zinc-700 font-mono text-[11px] text-zinc-300">
                {factory.name}
              </Badge>
              <span className="font-mono text-xs text-zinc-500">v{factory.schemaVersion}</span>
            </div>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Server factory view"
          className="flex shrink-0 items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900/70 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === "overview"}
            onClick={() => onViewChange("overview")}
            className={tabClass(view === "overview")}
          >
            <Info className="size-3.5" aria-hidden />
            Overview
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "blueprint"}
            onClick={() => onViewChange("blueprint")}
            className={tabClass(view === "blueprint")}
          >
            <Workflow className="size-3.5" aria-hidden />
            Blueprint
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "files"}
            onClick={() => onViewChange("files")}
            className={tabClass(view === "files")}
          >
            <FileCode2 className="size-3.5" aria-hidden />
            Factory files
          </button>
        </div>
      </div>

      {/* Tab Body */}
      {view === "overview" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-5xl space-y-8 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
            <p className="max-w-2xl text-sm leading-relaxed text-zinc-400">
              {factory.description ? `${factory.description} ` : ""}
              Runs on repositories without their own{" "}
              <code className="font-mono text-zinc-300">factory/factory.yaml</code> use this server
              factory by default.
            </p>

            {/* Counts */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { label: "Workers", value: counts.workers },
                { label: "Runners", value: counts.runners },
                { label: "Stages", value: counts.stages },
                { label: "Scorers", value: counts.scorers },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3"
                >
                  <div className="text-xs text-zinc-400">{stat.label}</div>
                  <div className="mt-1 font-mono text-lg font-semibold text-zinc-100 tabular-nums">
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>

            {/* Health & runtime */}
            <section>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Health &amp; runtime</h2>
              <dl className="border-b border-zinc-800/80">
                <DetailRow label="Status">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 font-medium",
                      isSampleMode
                        ? "text-zinc-300"
                        : healthData?.ok !== false
                          ? "text-emerald-300"
                          : "text-rose-300",
                    )}
                  >
                    <span
                      className={cn(
                        "inline-block h-2 w-2 rounded-full",
                        isSampleMode
                          ? "bg-zinc-400"
                          : healthData?.ok !== false
                            ? "bg-emerald-400"
                            : "bg-rose-400",
                      )}
                      aria-hidden
                    />
                    {isSampleMode
                      ? "Sample preview"
                      : healthData?.ok !== false
                        ? "Healthy"
                        : "Degraded"}
                  </span>
                </DetailRow>
                <DetailRow label="Sign-in">
                  {authState?.authEnabled || healthData?.authEnabled ? "On" : "Off"}
                </DetailRow>
                <DetailRow label="Repo factories">
                  {runtime?.repoFactories === false ? (
                    <span>
                      Off
                      {runtime.repoFactoriesOffReason ? (
                        <span className="text-zinc-400"> — {runtime.repoFactoriesOffReason}</span>
                      ) : null}
                    </span>
                  ) : (
                    "On"
                  )}
                </DetailRow>
                <DetailRow label="Database">{stateStoreName}</DetailRow>
                {runtime?.artifacts && <DetailRow label="Artifacts">{runtime.artifacts}</DetailRow>}
                {runtime?.secrets && <DetailRow label="Secrets">{runtime.secrets}</DetailRow>}
                {runtime?.sandbox && <DetailRow label="Sandboxes">{runtime.sandbox}</DetailRow>}
                {runtime?.harnesses && runtime.harnesses.length > 0 && (
                  <DetailRow label="Agents">
                    <span className="font-mono text-xs">{runtime.harnesses.join(", ")}</span>
                    {runtime.defaultHarnessOverride && (
                      <span className="text-zinc-400">
                        {" "}
                        (override:{" "}
                        <code className="font-mono text-zinc-300">
                          {runtime.defaultHarnessOverride}
                        </code>
                        )
                      </span>
                    )}
                  </DetailRow>
                )}
                <DetailRow label="Live updates">
                  {isSampleMode ? "Off for sample data" : sseConnected ? "Connected" : "Reconnecting"}
                </DetailRow>
              </dl>
            </section>

            {/* Workers */}
            <section className="space-y-3">
              <h2 className="text-sm font-semibold text-zinc-100">Workers ({workers.length})</h2>
              <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-zinc-800 bg-zinc-900/70 font-mono text-[11px] text-zinc-400">
                      <th className="px-4 py-2.5">Worker</th>
                      <th className="px-4 py-2.5">Agent</th>
                      <th className="px-4 py-2.5">Runner</th>
                      <th className="px-4 py-2.5">Skills &amp; secrets</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/80">
                    {workers.map((worker) => {
                      const planned = planAgent({ factory, runtime, worker: worker.name });
                      return (
                        <tr key={worker.name} className="hover:bg-zinc-900/30">
                          <td className="px-4 py-3 align-top">
                            <div className="font-mono font-medium text-zinc-100">{worker.name}</div>
                            {worker.role && (
                              <div className="mt-0.5 text-[11px] text-zinc-400">{worker.role}</div>
                            )}
                          </td>
                          <td className="px-4 py-3 align-top text-zinc-300">
                            {planned ? describeAgent(planned) : "—"}
                          </td>
                          <td className="px-4 py-3 align-top font-mono text-zinc-300">
                            {worker.runner ?? "Default"}
                          </td>
                          <td className="px-4 py-3 align-top text-zinc-400">
                            {worker.skills.length === 0 && worker.secrets.length === 0 ? (
                              <span>—</span>
                            ) : (
                              <div className="space-y-0.5">
                                {worker.skills.length > 0 && (
                                  <div>
                                    Skills:{" "}
                                    <span className="font-mono text-zinc-300">
                                      {worker.skills.map((s) => s.name).join(", ")}
                                    </span>
                                  </div>
                                )}
                                {worker.secrets.length > 0 && (
                                  <div>
                                    Secrets:{" "}
                                    <span className="font-mono text-zinc-300">
                                      {worker.secrets.join(", ")}
                                    </span>
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Runners */}
            {runners.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-zinc-100">Runners ({runners.length})</h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {runners.map((runner) => (
                    <div
                      key={runner.name}
                      className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-medium text-zinc-100">{runner.name}</span>
                        <span className="font-mono text-zinc-400">
                          {[runner.os, runner.arch].filter(Boolean).join(" / ")}
                        </span>
                      </div>
                      <p className="mt-1.5 font-mono text-[11px] text-zinc-500 break-all">
                        {runner.runnerHash}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Default repositories */}
            {factory.repositories.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-zinc-100">
                  Default repositories ({factory.repositories.length})
                </h2>
                <ul className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800 bg-zinc-900/30 text-xs">
                  {factory.repositories.map((repo) => (
                    <li
                      key={`${repo.codeForge}:${repo.owner}/${repo.name}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                    >
                      <span className="font-mono text-zinc-200">
                        {repo.owner}/{repo.name}
                      </span>
                      <Badge variant="outline" className="border-zinc-700 font-mono text-[10px] text-zinc-400">
                        {repo.codeForge}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Scorers */}
            {scorers.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-zinc-100">Scorers ({scorers.length})</h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {scorers.map((scorer) => (
                    <div
                      key={scorer.slug}
                      className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-zinc-100">{scorer.name}</span>
                        <span className="font-mono text-zinc-400">
                          pass &ge; {scorer.passingScore}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-zinc-500">
                        {scorer.slug} · {Math.round(scorer.samplingRate * 100)}% sampled
                        {scorer.model ? ` · ${scorer.model}` : ""}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      ) : view === "blueprint" ? (
        <div className="min-h-0 flex-1">
          {isWideScreen ? (
            <div className="flex h-full min-h-0 min-w-0">
              <div className="min-h-0 min-w-0 flex-1">
                {renderGraph({
                  graph,
                  selectedStage: effectiveStageId,
                  canSelect: () => true,
                  onSelect: (stageId) => onSelectStage(stageId),
                })}
              </div>
              <div
                aria-label="Stage details"
                className="w-72 shrink-0 border-l border-zinc-800 bg-zinc-950 xl:w-80"
              >
                <StageDetails
                  stage={selectedStage}
                  graph={graph}
                  factory={factory}
                  runtime={runtime}
                  availableFilePaths={availableFilePaths}
                  onViewInFiles={handleJumpToFile}
                />
              </div>
            </div>
          ) : phoneShowingInspector && selectedStage ? (
            <StageDetails
              stage={selectedStage}
              graph={graph}
              factory={factory}
              runtime={runtime}
              availableFilePaths={availableFilePaths}
              onViewInFiles={handleJumpToFile}
              onBack={() => setPhoneShowingInspector(false)}
            />
          ) : (
            <div className="h-full overflow-y-auto">
              <StageOutline
                steps={outlineSteps}
                runs={[]}
                isTimed={false}
                canSelect={() => true}
                onSelect={(step) => {
                  onSelectStage(step.name);
                  setPhoneShowingInspector(true);
                }}
              />
            </div>
          )}
        </div>
      ) : (
        /* Factory files (read-only) */
        <div className="min-h-0 flex-1">
          {filesLoading && files.length === 0 ? (
            <div className="flex h-full items-center justify-center gap-2 p-6 text-sm text-zinc-400">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Loading factory files...
            </div>
          ) : filesError && files.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-zinc-400">
              <p role="alert">Couldn&apos;t load factory files. {filesError}</p>
              <Button variant="outline" size="sm" onClick={() => void loadFiles()}>
                Try again
              </Button>
            </div>
          ) : files.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-zinc-400">
              <FileCode2 className="size-5 text-zinc-500" aria-hidden />
              <p>No factory files found on this server.</p>
            </div>
          ) : (
            <div className="flex h-full min-h-0 min-w-0 flex-col lg:flex-row">
              {/* Desktop file list */}
              <nav
                aria-label="Server factory files"
                className="hidden w-64 shrink-0 overflow-y-auto border-r border-zinc-800 bg-zinc-950/60 p-2.5 lg:block"
              >
                <div className="mb-2 flex items-center justify-between px-2">
                  <span className="text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
                    Files ({files.length})
                  </span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6 text-zinc-400 hover:text-zinc-100"
                    aria-label="Reload factory files"
                    onClick={() => void loadFiles()}
                  >
                    <RefreshCw className="size-3" aria-hidden />
                  </Button>
                </div>
                <div className="space-y-4">
                  {fileGroups.map((group) => (
                    <div key={group.category} className="space-y-1">
                      <p className="px-2 text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
                        {group.label}
                      </p>
                      <ul className="space-y-0.5">
                        {group.files.map((file) => {
                          const isActive = activeFile?.path === file.path;
                          const FileIcon = file.language === "markdown" ? FileText : FileCode2;
                          return (
                            <li key={file.path}>
                              <button
                                type="button"
                                aria-current={isActive ? "true" : undefined}
                                title={file.path}
                                onClick={() => setSelectedFilePath(file.path)}
                                className={cn(
                                  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                                  isActive
                                    ? "bg-zinc-800/90 text-zinc-100"
                                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200",
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <FileIcon className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                                  <span className="min-w-0 truncate">{file.path}</span>
                                </span>
                                <span className="shrink-0 text-[10px] text-zinc-500">
                                  {formatBytes(file.sizeBytes)}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}
                </div>
              </nav>

              {/* Phone file picker */}
              <div className="shrink-0 border-b border-zinc-800 px-3 py-2 lg:hidden">
                <label className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className="sr-only">Factory file</span>
                  <select
                    aria-label="Factory file"
                    value={activeFile?.path ?? ""}
                    onChange={(e) => setSelectedFilePath(e.target.value)}
                    className="h-9 min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 font-mono text-xs text-zinc-100 focus-visible:border-zinc-500 focus-visible:outline-none"
                  >
                    {fileGroups.map((group) => (
                      <optgroup key={group.category} label={group.label}>
                        {group.files.map((file) => (
                          <option key={file.path} value={file.path}>
                            {file.path}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
              </div>

              {/* Read-only file viewer */}
              {activeFile && (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2 sm:px-4">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="min-w-0 truncate font-mono text-xs font-medium text-zinc-100"
                        title={activeFile.path}
                      >
                        {activeFile.path}
                      </span>
                      <span className="hidden shrink-0 text-xs text-zinc-500 sm:inline">
                        {activeLines.length} {activeLines.length === 1 ? "line" : "lines"} ·{" "}
                        {formatBytes(activeFile.sizeBytes)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-400">
                        <Lock className="size-3" aria-hidden />
                        Read-only
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-zinc-300"
                        onClick={() => void handleCopyFile()}
                      >
                        {copiedPath === activeFile.path ? (
                          <>
                            <Check className="size-3.5 text-emerald-400" aria-hidden />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="size-3.5" aria-hidden />
                            Copy
                          </>
                        )}
                      </Button>
                    </div>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-label={`Contents of ${activeFile.path}`}
                    className="min-h-0 flex-1 overflow-auto bg-zinc-950 outline-none focus-visible:ring-1 focus-visible:ring-zinc-600 focus-visible:ring-inset"
                  >
                    <pre className="min-w-full p-3 font-mono text-xs leading-5 text-zinc-200 sm:p-4">
                      <table className="w-full border-collapse">
                        <tbody>
                          {activeLines.map((line, idx) => (
                            <tr key={idx}>
                              <td
                                aria-hidden
                                className="w-10 pr-4 text-right align-top text-zinc-600 select-none tabular-nums"
                              >
                                {idx + 1}
                              </td>
                              <td className="whitespace-pre text-zinc-200">{line || " "}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </pre>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 border-t border-zinc-800 bg-zinc-950/90 px-3 py-2 text-xs text-zinc-400 sm:px-4">
                    <Lock className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                    <p className="min-w-0 break-words">
                      Read-only view of this server&apos;s factory. Update it in its source repo or
                      directory, or open Factory files from any run to propose a PR to a
                      repository&apos;s own factory.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
