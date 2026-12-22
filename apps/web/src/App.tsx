import {
  Activity,
  Award,
  BarChart3,
  Bot,
  CheckCircle2,
  Cpu,
  FileCode2,
  FlaskConical,
  GitBranch,
  Inbox,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  ShieldAlert,
  User,
  Workflow,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AuthMeResponse } from "@/api";
import { AuthGate } from "@/components/AuthGate";
import { BenchmarksView } from "@/components/BenchmarksView";
import { BlueprintCanvas } from "@/components/BlueprintCanvas";
import { CloudRunsView } from "@/components/CloudRunsView";
import { FactoryStudioView } from "@/components/FactoryStudioView";
import { GateInbox } from "@/components/GateInbox";
import { LaunchAgentDialog } from "@/components/LaunchAgentDialog";
import { RunTaskDialog } from "@/components/RunTaskDialog";
import type { RunsViewMode } from "@/components/runs/run-utils";
import { ScoreExplorer } from "@/components/ScoreExplorer";
import { SpendAnalyticsView } from "@/components/SpendAnalyticsView";
import { StageInspector } from "@/components/StageInspector";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import type {
  BenchmarksResponse,
  EnrichedGate,
  FactoryResponse,
  RunRecord,
  RunRepoSpec,
  ScoresResponse,
  TaskDetailResponse,
  TaskListItem,
} from "@/types";

type ActiveTab =
  | "runs"
  | "blueprint"
  | "gates"
  | "scores"
  | "benchmarks"
  | "analytics"
  | "studio";

function readInitialRouteState(): {
  tab: ActiveTab;
  viewMode: RunsViewMode;
  runId: string | null;
} {
  if (typeof window === "undefined") {
    return { tab: "runs", viewMode: "list", runId: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab");
  const validTabs: ActiveTab[] = ["runs", "blueprint", "gates", "scores", "benchmarks"];
  const tab: ActiveTab =
    rawTab && validTabs.includes(rawTab as ActiveTab) ? (rawTab as ActiveTab) : "runs";

  const rawView = params.get("view");
  const validViews: RunsViewMode[] = ["list", "kanban", "detail"];
  const runId = params.get("run") || null;
  const viewMode: RunsViewMode =
    rawView && validViews.includes(rawView as RunsViewMode)
      ? (rawView as RunsViewMode)
      : runId
        ? "detail"
        : "list";

  return { tab, viewMode, runId };
}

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

export default function App() {
  const initialRoute = useMemo(() => readInitialRouteState(), []);
  const [activeTab, setActiveTab] = useState<ActiveTab>(initialRoute.tab);
  const [runsViewMode, setRunsViewMode] = useState<RunsViewMode>(initialRoute.viewMode);
  const [factoryData, setFactoryData] = useState<FactoryResponse | null>(null);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [cloudRuns, setCloudRuns] = useState<RunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRoute.runId);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailResponse | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [gates, setGates] = useState<EnrichedGate[]>([]);
  const [showAllGates, setShowAllGates] = useState(false);
  const [scoresData, setScoresData] = useState<ScoresResponse | null>(null);
  const [benchmarksData, setBenchmarksData] = useState<BenchmarksResponse | null>(null);
  const [runningBenchmarkSlug, setRunningBenchmarkSlug] = useState<string | null>(null);
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const [launchAgentOpen, setLaunchAgentOpen] = useState(false);
  const [submittingGateId, setSubmittingGateId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [authState, setAuthState] = useState<AuthMeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const selectedTaskIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const selectedStageIdRef = useRef<string | null>(null);
  const showAllGatesRef = useRef(false);

  selectedTaskIdRef.current = selectedTaskId;
  selectedRunIdRef.current = selectedRunId;
  selectedStageIdRef.current = selectedStageId;
  showAllGatesRef.current = showAllGates;

  const refreshCloudRuns = useCallback(async (preferredRunId?: string | null) => {
    try {
      const rRes = await api.listRuns({ limit: 100 });
      setCloudRuns(rRes.runs);
      const nextRunId =
        preferredRunId !== undefined
          ? preferredRunId
          : selectedRunIdRef.current ?? rRes.runs[0]?.id ?? null;
      if (nextRunId) setSelectedRunId(nextRunId);
    } catch {
      // Non-fatal if /api/v1/runs is unavailable
    }
  }, []);

  const loadSnapshot = useCallback(
    async (preferredTaskId?: string | null, allGatesFlag?: boolean) => {
      const effectiveAllGates = allGatesFlag ?? showAllGatesRef.current;
      try {
        const [fRes, tRes, gRes, sRes, rRes, bRes] = await Promise.all([
          api.getFactory(),
          api.listTasks(),
          api.listGates(effectiveAllGates),
          api.listScores(),
          api.listRuns({ limit: 100 }).catch(() => ({ runs: [] as RunRecord[] })),
          api.listBenchmarks().catch(() => ({ suites: [], runs: [] }) as BenchmarksResponse),
        ]);
        setFactoryData(fRes);
        setTasks(tRes.tasks);
        setGates(gRes.gates);
        setScoresData(sRes);
        setCloudRuns(rRes.runs);
        setBenchmarksData(bRes);
        setError(null);

        if (!selectedRunIdRef.current && rRes.runs[0]) {
          setSelectedRunId(rRes.runs[0].id);
        }

        const nextTaskId =
          preferredTaskId !== undefined
            ? preferredTaskId
            : selectedTaskIdRef.current ?? tRes.tasks[0]?.task.id ?? null;

        if (nextTaskId) {
          setSelectedTaskId(nextTaskId);
          const detail = await api.getTaskDetail(nextTaskId);
          setTaskDetail(detail);
        } else {
          setTaskDetail(null);
        }

        if (!selectedStageIdRef.current) {
          const firstStage = fRes.blueprintGraph.nodes.find(
            (n) => n.kind === "leaf" || n.kind === "scope",
          );
          if (firstStage) setSelectedStageId(firstStage.id);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const requiresLogin = Boolean(authState?.authEnabled && !authState.authenticated);

  useEffect(() => {
    let active = true;
    void api
      .getAuthMe()
      .then((me) => {
        if (!active) return;
        setAuthState(me);
      })
      .catch(() => {
        if (!active) return;
        setAuthState(null);
      })
      .finally(() => {
        if (active) setAuthChecked(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!authChecked || requiresLogin) return;
    void loadSnapshot();
  }, [authChecked, requiresLogin, loadSnapshot]);

  // Keep URL query params in sync so views and run details are deep-linkable
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams();
    params.set("tab", activeTab);
    if (activeTab === "runs") {
      params.set("view", runsViewMode);
      if (runsViewMode === "detail" && selectedRunId) {
        params.set("run", selectedRunId);
      }
    }
    const nextUrl = `${window.location.pathname}?${params.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [activeTab, runsViewMode, selectedRunId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const next = readInitialRouteState();
      setActiveTab(next.tab);
      setRunsViewMode(next.viewMode);
      if (next.runId) setSelectedRunId(next.runId);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Live SSE event stream (single stable connection)
  useEffect(() => {
    if (!authChecked || requiresLogin) return;
    const es = new EventSource("/api/events/stream");
    const refresh = () => {
      void loadSnapshot();
    };
    es.addEventListener("connected", () => setSseConnected(true));
    es.addEventListener("task_updated", refresh);
    es.addEventListener("run_updated", () => void refreshCloudRuns());
    es.addEventListener("message_updated", () => void refreshCloudRuns());
    es.addEventListener("gate_opened", refresh);
    es.addEventListener("gate_answered", refresh);
    es.addEventListener("scores_updated", refresh);
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
    };
  }, [authChecked, requiresLogin, loadSnapshot, refreshCloudRuns]);

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await api.logout();
      setSseConnected(false);
      setFactoryData(null);
      setAuthState({
        authenticated: false,
        user: null,
        role: null,
        authEnabled: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingOut(false);
    }
  };

  const handleSelectTask = async (taskId: string) => {
    setSelectedTaskId(taskId);
    try {
      const detail = await api.getTaskDetail(taskId);
      setTaskDetail(detail);
      const openGate = detail.gates.find((g) => g.status === "open");
      if (openGate) {
        setSelectedStageId(openGate.stageName);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateTask = async (prompt: string, startStage?: string) => {
    const result = await api.createTask({ prompt, startStage });
    setSelectedTaskId(result.task.id);
    if (result.openGate) {
      setSelectedStageId(result.openGate.stageName);
      setBanner(
        `Task ${result.task.id} paused at human gate '${result.openGate.gateName}'. Review in the inspector or Gate Inbox.`,
      );
    } else {
      setBanner(`Task ${result.task.id} finished with status '${result.task.status}'.`);
    }
    setActiveTab("blueprint");
    await loadSnapshot(result.task.id, showAllGates);
  };

  const handleRespondGate = async (gateId: string, answer: string, note?: string) => {
    setSubmittingGateId(gateId);
    try {
      const result = await api.respondToGate(gateId, { answer, note });
      if (result.openGate) {
        setSelectedStageId(result.openGate.stageName);
        setBanner(
          `Gate answered '${answer}'. Stage looped and opened gate '${result.openGate.gateName}' (${result.openGate.id}).`,
        );
      } else {
        setBanner(
          `Gate answered '${answer}'. Task ${result.task.id} ${result.task.status} (${result.scores.length} scorer verdict${
            result.scores.length === 1 ? "" : "s"
          }).`,
        );
      }
      await loadSnapshot(result.task.id, showAllGates);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingGateId(null);
    }
  };

  const handleCreateCloudRun = async (payload: {
    prompt: string;
    title?: string;
    worker?: string;
    harness?: string;
    model?: string;
    runner?: string;
    repo?: RunRepoSpec;
    triggerSource?: string;
  }) => {
    const result = await api.createRun(payload);
    setSelectedRunId(result.run.id);
    setRunsViewMode("detail");
    setActiveTab("runs");
    setBanner(`Cloud Agent Run ${result.run.id} queued (${result.run.harnessType}).`);
    await refreshCloudRuns(result.run.id);
  };

  const handleOpenRunDetail = useCallback((runId: string) => {
    setSelectedRunId(runId);
    setRunsViewMode("detail");
    setActiveTab("runs");
  }, []);

  const handleRunBenchmarkSuite = async (suiteSlug: string) => {
    setRunningBenchmarkSlug(suiteSlug);
    try {
      const result = await api.runBenchmarkSuite(suiteSlug);
      setBanner(
        `Benchmark '${result.benchmarkRun.suiteName}' completed (${result.trials.length} trials).`,
      );
      await loadSnapshot(selectedTaskId, showAllGates);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningBenchmarkSlug(null);
    }
  };

  const activeCloudRunCount = useMemo(
    () =>
      cloudRuns.filter(
        (r) => r.status === "queued" || r.status === "running" || r.status === "cancelling",
      ).length,
    [cloudRuns],
  );

  const openGateCount = useMemo(
    () => tasks.filter((t) => Boolean(t.openGate)).length,
    [tasks],
  );

  const selectedStageNode = useMemo(
    () => factoryData?.blueprintGraph.nodes.find((n) => n.id === selectedStageId) ?? null,
    [factoryData, selectedStageId],
  );

  const stageNames = useMemo(
    () =>
      (factoryData?.blueprintGraph.nodes ?? [])
        .filter((n) => n.kind === "leaf" || n.kind === "scope")
        .map((n) => n.id),
    [factoryData],
  );

  if (!authChecked) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 text-zinc-300">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
          Connecting to SpecFoundry Control Plane...
        </div>
      </div>
    );
  }

  if (requiresLogin) {
    return (
      <AuthGate
        onAuthenticated={(me) => {
          setAuthState(me);
          setError(null);
          setLoading(true);
        }}
      />
    );
  }

  if (loading && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 text-zinc-300">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
          Connecting to SpecFoundry Control Plane...
        </div>
      </div>
    );
  }

  if (error && !factoryData) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 p-6 text-zinc-200">
        <div className="max-w-md rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 space-y-3">
          <div className="flex items-center gap-2 text-rose-300 font-semibold text-sm">
            <XCircle className="h-4 w-4" />
            Control Plane API unreachable
          </div>
          <p className="text-xs text-rose-200/90 leading-relaxed">{error}</p>
          <Button size="sm" variant="outline" onClick={() => void loadSnapshot()}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
            Retry Connection
          </Button>
        </div>
      </div>
    );
  }

  const factory = factoryData!.factory;

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-zinc-950 text-zinc-100 lg:h-screen lg:overflow-hidden">
      {/* Top Bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-zinc-800/90 bg-zinc-950 px-3 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-400">
              <Workflow className="h-4 w-4" />
            </div>
            <span className="font-semibold tracking-tight text-sm text-zinc-100">SpecFoundry</span>
          </div>
          <Separator orientation="vertical" className="h-5 bg-zinc-800" />
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-xs font-medium text-zinc-200">{factory.name}</span>
            <Badge variant="outline" className="hidden sm:inline-flex font-mono text-[10px] text-zinc-400 border-zinc-800">
              spec v{factory.schemaVersion}
            </Badge>
          </div>
        </div>

        {/* Navigation Tabs */}
        <nav className="order-3 flex w-full max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900/70 p-1 sm:order-none sm:w-auto">
          <Button
            size="sm"
            variant={activeTab === "runs" ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
            onClick={() => setActiveTab("runs")}
          >
            <Bot className="mr-1.5 h-3.5 w-3.5" />
            Cloud Runs
            {activeCloudRunCount > 0 ? (
              <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                {activeCloudRunCount}
              </span>
            ) : cloudRuns.length > 0 ? (
              <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                ({cloudRuns.length})
              </span>
            ) : null}
          </Button>
          <Button
            size="sm"
            variant={activeTab === "blueprint" ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
            onClick={() => setActiveTab("blueprint")}
          >
            <GitBranch className="mr-1.5 h-3.5 w-3.5" />
            Blueprint
          </Button>
          <Button
            size="sm"
            variant={activeTab === "gates" ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
            onClick={() => setActiveTab("gates")}
          >
            <Inbox className="mr-1.5 h-3.5 w-3.5" />
            Gate Inbox
            {openGateCount > 0 && (
              <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-[10px] font-bold text-zinc-950">
                {openGateCount}
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={activeTab === "scores" ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
            onClick={() => setActiveTab("scores")}
          >
            <Award className="mr-1.5 h-3.5 w-3.5" />
            Scores
            {scoresData && scoresData.summary.total > 0 && (
              <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                ({scoresData.summary.total})
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={activeTab === "benchmarks" ? "secondary" : "ghost"}
            className="h-7 shrink-0 px-3 text-xs"
            onClick={() => setActiveTab("benchmarks")}
          >
            <FlaskConical className="mr-1.5 h-3.5 w-3.5" />
            Benchmarks
            {benchmarksData && benchmarksData.suites.length > 0 && (
              <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                ({benchmarksData.suites.length})
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={activeTab === "analytics" ? "secondary" : "ghost"}
            className="h-7 px-3 text-xs"
            onClick={() => setActiveTab("analytics")}
          >
            <BarChart3 className="mr-1.5 h-3.5 w-3.5" />
            Analytics
          </Button>
          <Button
            size="sm"
            variant={activeTab === "studio" ? "secondary" : "ghost"}
            className="h-7 px-3 text-xs"
            onClick={() => setActiveTab("studio")}
          >
            <FileCode2 className="mr-1.5 h-3.5 w-3.5" />
            Studio
          </Button>
        </nav>

        {/* Right Controls */}
        <div className="flex items-center gap-2">
          <span
            className={`hidden sm:inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[10px] ${
              sseConnected
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-400"
            }`}
          >
            <Activity className="h-3 w-3" />
            {sseConnected ? "SSE Live" : "Polling"}
          </span>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8 text-zinc-400 hover:text-zinc-100"
            aria-label="Refresh state"
            onClick={() => void loadSnapshot(selectedTaskId, showAllGates)}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-8 border-zinc-700 bg-zinc-900 text-xs text-zinc-100 hover:bg-zinc-800"
            onClick={() => setLaunchAgentOpen(true)}
          >
            <Bot className="mr-1.5 h-3.5 w-3.5 text-emerald-400" />
            Launch Agent
          </Button>
          <Button
            size="sm"
            className="h-8 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
            onClick={() => setRunDialogOpen(true)}
          >
            <Play className="mr-1.5 h-3.5 w-3.5" />
            Run Task
          </Button>
          {authState?.authEnabled && authState.authenticated && authState.user && (
            <>
              <Separator orientation="vertical" className="h-5 bg-zinc-800" />
              <div className="flex items-center gap-1.5">
                <Badge
                  variant="outline"
                  className="h-7 gap-1.5 border-zinc-700/80 bg-zinc-900/80 px-2 font-mono text-[11px] text-zinc-200"
                >
                  <User className="h-3 w-3 text-emerald-400" />
                  <span>{authState.user}</span>
                  {authState.role && (
                    <span className="text-[10px] text-zinc-400">({authState.role})</span>
                  )}
                </Badge>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 text-zinc-400 hover:text-zinc-100"
                  aria-label="Sign out"
                  title="Sign out"
                  disabled={loggingOut}
                  onClick={() => void handleLogout()}
                >
                  <LogOut className="h-3.5 w-3.5" />
                </Button>
              </div>
            </>
          )}
        </div>
      </header>

      {/* Status Banner */}
      {banner && (
        <div className="flex shrink-0 items-center justify-between border-b border-emerald-500/20 bg-emerald-950/35 px-4 py-1.5 text-xs text-emerald-200">
          <span>{banner}</span>
          <button
            type="button"
            className="font-mono text-[11px] text-emerald-300/80 hover:text-white"
            onClick={() => setBanner(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {error && (
        <div className="flex shrink-0 items-center justify-between border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
          <span>{error}</span>
          <button
            type="button"
            className="font-mono text-[11px] text-rose-300 hover:text-white"
            onClick={() => setError(null)}
          >
            dismiss
          </button>
        </div>
      )}

      {/* Main Content */}
      <main className="min-h-0 flex-1 lg:overflow-hidden">
        {activeTab === "runs" && (
          <CloudRunsView
            runs={cloudRuns}
            viewMode={runsViewMode}
            selectedRunId={selectedRunId}
            onChangeViewMode={setRunsViewMode}
            onSelectRun={setSelectedRunId}
            onOpenLaunch={() => setLaunchAgentOpen(true)}
            onRefreshRuns={refreshCloudRuns}
            onInspectTask={(taskId, stageName) => {
              setActiveTab("blueprint");
              void handleSelectTask(taskId);
              if (stageName) setSelectedStageId(stageName);
            }}
          />
        )}

        {activeTab === "blueprint" && (
          <div className="flex flex-col lg:grid lg:h-full lg:grid-cols-[270px_1fr_370px]">
            {/* Left Sidebar: Tasks & Factory Topology */}
            <aside className="flex shrink-0 flex-col border-b border-zinc-800/90 bg-zinc-950 lg:min-h-0 lg:border-r lg:border-b-0">
              <div className="flex items-center justify-between border-b border-zinc-800/70 px-3.5 py-2.5">
                <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                  Tasks ({tasks.length})
                </span>
                <span className="font-mono text-[10px] text-zinc-500">SQLite FSM</span>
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
                          onClick={() => void handleSelectTask(item.task.id)}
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
                          <p className="mt-1.5 line-clamp-2 text-xs text-zinc-400">
                            {item.task.prompt}
                          </p>
                          <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-zinc-500">
                            <span>{item.runsCount} runs</span>
                            {item.activeStage && <span>@ {item.activeStage}</span>}
                            {item.scores.length > 0 && (
                              <span className="text-emerald-400">
                                {item.scores.filter((s) => s.passed).length}/{item.scores.length} pass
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

            {/* Center: Interactive React Flow Blueprint Graph */}
            <section className="relative h-[540px] shrink-0 border-b border-zinc-800/90 lg:h-full lg:min-h-0 lg:flex-1 lg:border-r lg:border-b-0">
              {taskDetail && (
                <div className="pointer-events-none absolute top-3 right-3 left-3 z-10 flex max-w-lg items-center gap-2 rounded-lg border border-zinc-800/90 bg-zinc-950/90 px-3 py-1.5 text-xs backdrop-blur">
                  <span className="shrink-0 font-mono font-semibold text-zinc-200">
                    {taskDetail.task.id}
                  </span>
                  <TaskStatusPill status={taskDetail.task.status} />
                  <span className="min-w-0 truncate text-zinc-400">{taskDetail.task.prompt}</span>
                </div>
              )}
              <BlueprintCanvas
                graph={factoryData!.blueprintGraph}
                taskDetail={taskDetail}
                selectedStageId={selectedStageId}
                onSelectStage={setSelectedStageId}
              />
            </section>

            {/* Right: Stage Inspector & Transcript */}
            <aside className="min-h-0 bg-zinc-950 lg:h-full">
              <StageInspector
                stage={selectedStageNode}
                factory={factory}
                taskDetail={taskDetail}
                onRespondGate={handleRespondGate}
                onInspectRun={handleOpenRunDetail}
                submittingGateId={submittingGateId}
              />
            </aside>
          </div>
        )}

        {activeTab === "gates" && (
          <div className="h-full overflow-y-auto">
            <GateInbox
              gates={gates}
              showAll={showAllGates}
              onToggleShowAll={(all) => {
                setShowAllGates(all);
                void loadSnapshot(selectedTaskId, all);
              }}
              onRespondGate={handleRespondGate}
              onInspectTask={(taskId, stageName) => {
                setActiveTab("blueprint");
                void handleSelectTask(taskId);
                if (stageName) setSelectedStageId(stageName);
              }}
              submittingGateId={submittingGateId}
            />
          </div>
        )}

        {activeTab === "scores" && (
          <div className="h-full overflow-y-auto">
            <ScoreExplorer
              data={scoresData}
              onInspectTask={(taskId, stageName) => {
                setActiveTab("blueprint");
                void handleSelectTask(taskId);
                if (stageName) setSelectedStageId(stageName);
              }}
            />
          </div>
        )}

        {activeTab === "benchmarks" && (
          <div className="h-full overflow-y-auto">
            <BenchmarksView
              data={benchmarksData}
              runningSuiteSlug={runningBenchmarkSlug}
              onRunSuite={handleRunBenchmarkSuite}
              onInspectRun={handleOpenRunDetail}
            />
          </div>
        )}

        {activeTab === "analytics" && (
          <div className="h-full overflow-y-auto">
            <SpendAnalyticsView />
          </div>
        )}

        {activeTab === "studio" && (
          <div className="h-full lg:overflow-hidden">
            <FactoryStudioView
              onFactorySaved={() => {
                setBanner("Factory specification saved & reloaded cleanly.");
                void loadSnapshot(selectedTaskId, showAllGates);
              }}
            />
          </div>
        )}
      </main>

      <RunTaskDialog
        open={runDialogOpen}
        onOpenChange={setRunDialogOpen}
        stageNames={stageNames}
        onSubmit={handleCreateTask}
      />

      <LaunchAgentDialog
        open={launchAgentOpen}
        onOpenChange={setLaunchAgentOpen}
        factory={factory}
        onSubmit={handleCreateCloudRun}
      />
    </div>
  );
}
