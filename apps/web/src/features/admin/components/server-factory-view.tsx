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
    <div className="flex flex-col gap-0.5 border-t border-border py-2.5 text-[13px] sm:flex-row sm:gap-6">
      <dt className="shrink-0 font-mono text-xs text-muted-foreground sm:w-44">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </div>
  );
}

function InspectorSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="font-mono text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        {title}
      </h4>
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
      <div className="flex h-full items-center justify-center p-6 text-center font-mono text-xs text-muted-foreground">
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
              className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" aria-hidden />
              All stages
            </button>
          )}

          <div className="space-y-1">
            {stage.scopePath.length > 0 && (
              <p className="font-mono text-xs text-muted-foreground">
                {stage.scopePath.map((scopeId) => getStageLabel(graph, scopeId)).join(" › ")}
              </p>
            )}
            <h3 className="font-display text-2xl leading-none tracking-wide text-foreground">
              {getStageLabel(graph, stage.id)}
            </h3>
            <p className="font-mono text-xs text-muted-foreground">{stage.id}</p>
          </div>

          {(stage.prompt || stage.promptFile) && (
            <InspectorSection title="Instructions">
              {stage.prompt && (
                <p className="rounded-[2px] border border-border bg-muted p-3 font-sans whitespace-pre-wrap break-words text-foreground">
                  {stage.prompt}
                </p>
              )}
              {stage.promptFile && (
                <p className="font-mono text-xs text-muted-foreground">
                  From{" "}
                  {promptFileTarget ? (
                    <button
                      type="button"
                      onClick={() => onViewInFiles(promptFileTarget)}
                      className="font-mono text-signal-text underline-offset-4 hover:underline"
                    >
                      {stage.promptFile}
                    </button>
                  ) : (
                    <span className="font-mono text-foreground">{stage.promptFile}</span>
                  )}
                </p>
              )}
            </InspectorSection>
          )}

          {stage.inputs && (
            <InspectorSection title="Inputs">
              <p className="break-words text-foreground">{stage.inputs}</p>
            </InspectorSection>
          )}

          {stage.outputs && (
            <InspectorSection title="Outputs">
              <p className="break-words text-foreground">{stage.outputs}</p>
            </InspectorSection>
          )}

          {stage.gates.length > 0 && (
            <InspectorSection title="Approvals">
              <ul className="space-y-2">
                {stage.gates.map((gate) => (
                  <li
                    key={gate.name}
                    className="rounded-[2px] border border-border bg-card p-2.5"
                  >
                    <p className="font-mono text-xs text-foreground">
                      {gate.name}
                      <span className="font-sans text-muted-foreground">
                        {gate.when ? ` — ${gate.when}` : " — every time"}
                      </span>
                    </p>
                    {gate.prompt && (
                      <p className="mt-1 font-sans text-xs text-muted-foreground">{gate.prompt}</p>
                    )}
                  </li>
                ))}
              </ul>
            </InspectorSection>
          )}

          {workerName && (
            <InspectorSection title="Worker">
              <p className="text-foreground">
                <span className="font-mono">{workerName}</span>
                {agentDescription && (
                  <span className="text-muted-foreground"> · {agentDescription}</span>
                )}
              </p>
              {worker?.runner && (
                <p className="font-mono text-xs text-muted-foreground">
                  Runner: <span>{worker.runner}</span>
                  {worker.skills.length > 0 &&
                    ` · Skills: ${worker.skills.map((s) => s.name).join(", ")}`}
                </p>
              )}
              {worker && worker.secrets.length > 0 && (
                <p className="font-mono text-xs text-muted-foreground">
                  Secrets: <span>{worker.secrets.join(", ")}</span>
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
                      <dt className="font-mono text-xs text-foreground">
                        {targetLabel}
                        {loopsBack && (
                          <span className="text-muted-foreground">, which can send it back here</span>
                        )}
                      </dt>
                      {edge.when && <dd className="text-xs text-muted-foreground">{edge.when}</dd>}
                    </Fragment>
                  );
                })}
              </dl>
            </InspectorSection>
          )}
        </div>
      </div>

      {defaultFileTarget && (
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-4 py-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-xs text-muted-foreground hover:text-foreground"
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
      <div className="flex h-full items-center justify-center p-12 font-mono text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-signal-text" />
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
      "inline-flex h-7 items-center gap-1.5 rounded-[2px] px-2.5 font-mono text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
      isActive ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
    );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header + view switcher */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <Server className="h-4 w-4 shrink-0 text-signal-text" aria-hidden />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="font-display text-[32px] leading-none tracking-wide text-foreground">
                Server factory
              </h1>
              <Badge variant="outline">{factory.name}</Badge>
              <span className="font-mono text-xs text-muted-foreground">v{factory.schemaVersion}</span>
            </div>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Server factory view"
          className="flex shrink-0 items-center gap-0.5 rounded-[2px] border border-border bg-card p-0.5"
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
            <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
              {factory.description ? `${factory.description} ` : ""}
              Runs on repositories without their own{" "}
              <code className="font-mono text-foreground">factory/factory.yaml</code> use this server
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
                  className="rounded-[2px] border border-border bg-card px-4 py-3"
                >
                  <div className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                    {stat.label}
                  </div>
                  <div className="mt-1 font-display text-3xl leading-none text-foreground tabular-nums">
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>

            {/* Health & runtime */}
            <section>
              <h2 className="mb-3 font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                Health &amp; runtime
              </h2>
              <dl className="border-b border-border">
                <DetailRow label="Status">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 font-mono text-xs font-medium",
                      isSampleMode
                        ? "text-muted-foreground"
                        : healthData?.ok !== false
                          ? "text-status-ok"
                          : "text-status-fail",
                    )}
                  >
                    <span
                      className={cn(
                        "inline-block h-2 w-2 rounded-full",
                        isSampleMode
                          ? "bg-muted-foreground"
                          : healthData?.ok !== false
                            ? "bg-status-ok"
                            : "bg-status-fail",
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
                        <span className="text-muted-foreground">
                          {" "}
                          — {runtime.repoFactoriesOffReason}
                        </span>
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
                      <span className="text-muted-foreground">
                        {" "}
                        (override:{" "}
                        <code className="font-mono text-foreground">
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
              <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                Workers ({workers.length})
              </h2>
              <div className="overflow-x-auto rounded-[2px] border border-border bg-card">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted font-mono text-[11px] text-muted-foreground uppercase">
                      <th className="px-4 py-2.5">Worker</th>
                      <th className="px-4 py-2.5">Agent</th>
                      <th className="px-4 py-2.5">Runner</th>
                      <th className="px-4 py-2.5">Skills &amp; secrets</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {workers.map((worker) => {
                      const planned = planAgent({ factory, runtime, worker: worker.name });
                      return (
                        <tr key={worker.name} className="hover:bg-secondary/40">
                          <td className="px-4 py-3 align-top">
                            <div className="font-mono font-medium text-foreground">{worker.name}</div>
                            {worker.role && (
                              <div className="mt-0.5 text-[11px] text-muted-foreground">
                                {worker.role}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 align-top text-foreground">
                            {planned ? describeAgent(planned) : "—"}
                          </td>
                          <td className="px-4 py-3 align-top font-mono text-foreground">
                            {worker.runner ?? "Default"}
                          </td>
                          <td className="px-4 py-3 align-top text-muted-foreground">
                            {worker.skills.length === 0 && worker.secrets.length === 0 ? (
                              <span>—</span>
                            ) : (
                              <div className="space-y-0.5">
                                {worker.skills.length > 0 && (
                                  <div>
                                    Skills:{" "}
                                    <span className="font-mono text-foreground">
                                      {worker.skills.map((s) => s.name).join(", ")}
                                    </span>
                                  </div>
                                )}
                                {worker.secrets.length > 0 && (
                                  <div>
                                    Secrets:{" "}
                                    <span className="font-mono text-foreground">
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
                <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                  Runners ({runners.length})
                </h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {runners.map((runner) => (
                    <div
                      key={runner.name}
                      className="rounded-[2px] border border-border bg-card p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-medium text-foreground">{runner.name}</span>
                        <span className="font-mono text-muted-foreground">
                          {[runner.os, runner.arch].filter(Boolean).join(" / ")}
                        </span>
                      </div>
                      <p className="mt-1.5 font-mono text-[11px] break-all text-muted-foreground">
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
                <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                  Default repositories ({factory.repositories.length})
                </h2>
                <ul className="divide-y divide-border rounded-[2px] border border-border bg-card text-xs">
                  {factory.repositories.map((repo) => (
                    <li
                      key={`${repo.codeForge}:${repo.owner}/${repo.name}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                    >
                      <span className="font-mono text-foreground">
                        {repo.owner}/{repo.name}
                      </span>
                      <Badge variant="outline">{repo.codeForge}</Badge>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Scorers */}
            {scorers.length > 0 && (
              <section className="space-y-3">
                <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                  Scorers ({scorers.length})
                </h2>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {scorers.map((scorer) => (
                    <div
                      key={scorer.slug}
                      className="rounded-[2px] border border-border bg-card p-4 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">{scorer.name}</span>
                        <span className="font-mono text-muted-foreground">
                          pass &ge; {scorer.passingScore}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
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
                className="w-72 shrink-0 border-l border-border bg-background xl:w-80"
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
            <div className="flex h-full items-center justify-center gap-2 p-6 font-mono text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
              Loading factory files...
            </div>
          ) : filesError && files.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center font-mono text-xs text-muted-foreground">
              <p role="alert">Couldn&apos;t load factory files. {filesError}</p>
              <Button variant="outline" size="sm" onClick={() => void loadFiles()}>
                Try again
              </Button>
            </div>
          ) : files.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center font-mono text-xs text-muted-foreground">
              <FileCode2 className="size-5" aria-hidden />
              <p>No factory files found on this server.</p>
            </div>
          ) : (
            <div className="flex h-full min-h-0 min-w-0 flex-col lg:flex-row">
              {/* Desktop file list */}
              <nav
                aria-label="Server factory files"
                className="hidden w-64 shrink-0 overflow-y-auto border-r border-border bg-card/50 p-2.5 lg:block"
              >
                <div className="mb-2 flex items-center justify-between px-2">
                  <span className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                    Files ({files.length})
                  </span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6 text-muted-foreground hover:text-foreground"
                    aria-label="Reload factory files"
                    onClick={() => void loadFiles()}
                  >
                    <RefreshCw className="size-3" aria-hidden />
                  </Button>
                </div>
                <div className="space-y-4">
                  {fileGroups.map((group) => (
                    <div key={group.category} className="space-y-1">
                      <p className="px-2 font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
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
                                  "flex w-full items-center justify-between gap-2 rounded-[2px] border-l-2 px-2 py-1.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal",
                                  isActive
                                    ? "border-signal bg-secondary text-foreground"
                                    : "border-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-2">
                                  <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                                  <span className="min-w-0 truncate">{file.path}</span>
                                </span>
                                <span className="shrink-0 text-[10px] text-muted-foreground">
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
              <div className="shrink-0 border-b border-border px-3 py-2 lg:hidden">
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className="sr-only">Factory file</span>
                  <select
                    aria-label="Factory file"
                    value={activeFile?.path ?? ""}
                    onChange={(e) => setSelectedFilePath(e.target.value)}
                    className="h-9 min-w-0 flex-1 rounded-[2px] border border-border bg-card px-2.5 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none"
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
                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 sm:px-4">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="min-w-0 truncate font-mono text-xs font-medium text-foreground"
                        title={activeFile.path}
                      >
                        {activeFile.path}
                      </span>
                      <span className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline">
                        {activeLines.length} {activeLines.length === 1 ? "line" : "lines"} ·{" "}
                        {formatBytes(activeFile.sizeBytes)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-[2px] border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        <Lock className="size-3" aria-hidden />
                        Read-only
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => void handleCopyFile()}
                      >
                        {copiedPath === activeFile.path ? (
                          <>
                            <Check className="size-3.5 text-status-ok" aria-hidden />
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
                    className="min-h-0 flex-1 overflow-auto bg-background outline-none focus-visible:ring-1 focus-visible:ring-signal focus-visible:ring-inset"
                  >
                    <pre className="min-w-full p-3 font-mono text-xs leading-5 text-foreground sm:p-4">
                      <table className="w-full border-collapse">
                        <tbody>
                          {activeLines.map((line, idx) => (
                            <tr key={idx}>
                              <td
                                aria-hidden
                                className="w-10 pr-4 text-right align-top text-muted-foreground select-none tabular-nums"
                              >
                                {idx + 1}
                              </td>
                              <td className="whitespace-pre text-foreground">{line || " "}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </pre>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-3 py-2 font-mono text-xs text-muted-foreground sm:px-4">
                    <Lock className="size-3.5 shrink-0" aria-hidden />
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
