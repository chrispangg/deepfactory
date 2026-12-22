"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, isApiUnavailableError, type AuthMeResponse } from "@/lib/api-client";
import {
  getSampleGates,
  getSampleTaskDetail,
  SAMPLE_BENCHMARKS,
  SAMPLE_CLOUD_RUNS,
  SAMPLE_FACTORY,
  SAMPLE_HEALTH,
  SAMPLE_MODE_WRITE_NOTICE,
  SAMPLE_SCORES,
  SAMPLE_TASKS,
} from "@/lib/sample-data";
import type {
  BenchmarksResponse,
  BlueprintGraphNode,
  EnrichedGate,
  FactoryResponse,
  HealthResponse,
  RunRecord,
  RunRepoSpec,
  ScoresResponse,
  TaskDetailResponse,
  TaskListItem,
} from "@/types/api";

export interface CreateCloudRunPayload {
  prompt: string;
  title?: string;
  worker?: string;
  harness?: string;
  model?: string;
  runner?: string;
  repo?: RunRepoSpec;
  triggerSource?: string;
}

function formatStateStoreLabels(provider?: string): { badge: string; name: string } {
  if (!provider) return { badge: "Durable FSM", name: "the configured StateStore" };
  const lower = provider.toLowerCase();
  if (lower.includes("postgres") || lower === "pg") {
    return { badge: "Postgres FSM", name: "PostgreSQL" };
  }
  if (lower.includes("sqlite")) {
    return { badge: "SQLite FSM", name: "SQLite" };
  }
  return { badge: `${provider} FSM`, name: provider };
}

interface ControlPlaneContextValue {
  isSampleMode: boolean;
  authState: AuthMeResponse | null;
  authChecked: boolean;
  requiresLogin: boolean;
  loggingOut: boolean;
  handleAuthenticated: (me: AuthMeResponse) => void;
  handleLogout: () => Promise<void>;
  healthData: HealthResponse | null;
  factoryData: FactoryResponse | null;
  stateStoreBadge: string;
  stateStoreName: string;
  tasks: TaskListItem[];
  cloudRuns: RunRecord[];
  selectedRunId: string | null;
  setSelectedRunId: (runId: string | null) => void;
  selectedTaskId: string | null;
  taskDetail: TaskDetailResponse | null;
  selectedStageId: string | null;
  setSelectedStageId: (stageId: string | null) => void;
  selectedStageNode: BlueprintGraphNode | null;
  stageNames: string[];
  gates: EnrichedGate[];
  showAllGates: boolean;
  setShowAllGates: (all: boolean) => void;
  scoresData: ScoresResponse | null;
  benchmarksData: BenchmarksResponse | null;
  runningBenchmarkSlug: string | null;
  runDialogOpen: boolean;
  setRunDialogOpen: (open: boolean) => void;
  launchAgentOpen: boolean;
  setLaunchAgentOpen: (open: boolean) => void;
  submittingGateId: string | null;
  sseConnected: boolean;
  loading: boolean;
  error: string | null;
  setError: (error: string | null) => void;
  banner: string | null;
  setBanner: (banner: string | null) => void;
  activeCloudRunCount: number;
  openGateCount: number;
  loadSnapshot: (preferredTaskId?: string | null, allGatesFlag?: boolean) => Promise<void>;
  refreshCloudRuns: (preferredRunId?: string | null) => Promise<void>;
  handleSelectTask: (taskId: string) => Promise<void>;
  handleCreateTask: (prompt: string, startStage?: string) => Promise<void>;
  handleRespondGate: (gateId: string, answer: string, note?: string) => Promise<void>;
  handleCreateCloudRun: (payload: CreateCloudRunPayload) => Promise<void>;
  handleRunBenchmarkSuite: (suiteSlug: string) => Promise<void>;
  openRunDetail: (runId: string) => void;
  inspectTask: (taskId: string, stageName?: string) => void;
}

const ControlPlaneContext = createContext<ControlPlaneContextValue | null>(null);

export function ControlPlaneProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [isSampleMode, setIsSampleMode] = useState(false);
  const [healthData, setHealthData] = useState<HealthResponse | null>(null);
  const [factoryData, setFactoryData] = useState<FactoryResponse | null>(null);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [cloudRuns, setCloudRuns] = useState<RunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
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

  const isSampleModeRef = useRef(false);
  const selectedTaskIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const selectedStageIdRef = useRef<string | null>(null);
  const showAllGatesRef = useRef(false);

  isSampleModeRef.current = isSampleMode;
  selectedTaskIdRef.current = selectedTaskId;
  selectedRunIdRef.current = selectedRunId;
  selectedStageIdRef.current = selectedStageId;
  showAllGatesRef.current = showAllGates;

  const applySampleSnapshot = useCallback(
    (preferredTaskId?: string | null, allGatesFlag?: boolean) => {
      const effectiveAllGates = allGatesFlag ?? showAllGatesRef.current;
      setHealthData(SAMPLE_HEALTH);
      setFactoryData(SAMPLE_FACTORY);
      setTasks(SAMPLE_TASKS);
      setGates(getSampleGates(effectiveAllGates));
      setScoresData(SAMPLE_SCORES);
      setCloudRuns(SAMPLE_CLOUD_RUNS);
      setBenchmarksData(SAMPLE_BENCHMARKS);
      setError(null);

      if (!selectedRunIdRef.current && SAMPLE_CLOUD_RUNS[0]) {
        setSelectedRunId(SAMPLE_CLOUD_RUNS[0].id);
      }

      const nextTaskId =
        preferredTaskId !== undefined
          ? preferredTaskId
          : selectedTaskIdRef.current ?? SAMPLE_TASKS[0]?.task.id ?? null;

      if (nextTaskId) {
        setSelectedTaskId(nextTaskId);
        setTaskDetail(getSampleTaskDetail(nextTaskId));
      } else {
        setTaskDetail(null);
      }

      if (!selectedStageIdRef.current) {
        const defaultStage =
          SAMPLE_TASKS[0]?.activeStage ??
          SAMPLE_FACTORY.blueprintGraph.nodes.find((n) => n.kind === "leaf" || n.kind === "scope")
            ?.id ??
          null;
        if (defaultStage) setSelectedStageId(defaultStage);
      }

      setLoading(false);
    },
    [],
  );

  const refreshCloudRuns = useCallback(async (preferredRunId?: string | null) => {
    if (isSampleModeRef.current) {
      setCloudRuns(SAMPLE_CLOUD_RUNS);
      const nextRunId =
        preferredRunId !== undefined
          ? preferredRunId
          : selectedRunIdRef.current ?? SAMPLE_CLOUD_RUNS[0]?.id ?? null;
      if (nextRunId) setSelectedRunId(nextRunId);
      return;
    }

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
      if (isSampleModeRef.current) {
        applySampleSnapshot(preferredTaskId, allGatesFlag);
        return;
      }

      const effectiveAllGates = allGatesFlag ?? showAllGatesRef.current;
      try {
        const [hRes, fRes, tRes, gRes, sRes, rRes, bRes] = await Promise.all([
          api.getHealth().catch(() => null),
          api.getFactory(),
          api.listTasks(),
          api.listGates(effectiveAllGates),
          api.listScores(),
          api.listRuns({ limit: 100 }).catch(() => ({ runs: [] as RunRecord[] })),
          api.listBenchmarks().catch(() => ({ suites: [], runs: [] }) as BenchmarksResponse),
        ]);
        if (hRes && !("mode" in hRes)) setHealthData(hRes);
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
        if (isApiUnavailableError(err)) {
          setIsSampleMode(true);
          applySampleSnapshot(preferredTaskId, allGatesFlag);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [applySampleSnapshot],
  );

  const requiresLogin = Boolean(!isSampleMode && authState?.authEnabled && !authState.authenticated);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const health = await api.getHealth();
        if (!active) return;
        if ("mode" in health) {
          setIsSampleMode(true);
          applySampleSnapshot();
          setAuthChecked(true);
          return;
        }
        setHealthData(health);
      } catch (err) {
        if (!active) return;
        if (isApiUnavailableError(err)) {
          setIsSampleMode(true);
          applySampleSnapshot();
          setAuthChecked(true);
          return;
        }
      }

      try {
        const me = await api.getAuthMe();
        if (!active) return;
        setAuthState(me);
      } catch (err) {
        if (!active) return;
        if (isApiUnavailableError(err)) {
          setIsSampleMode(true);
          applySampleSnapshot();
          setAuthChecked(true);
          return;
        }
        setAuthState(null);
      } finally {
        if (active) setAuthChecked(true);
      }
    })();

    return () => {
      active = false;
    };
  }, [applySampleSnapshot]);

  useEffect(() => {
    if (!authChecked || requiresLogin || isSampleMode) return;
    void loadSnapshot();
  }, [authChecked, requiresLogin, isSampleMode, loadSnapshot]);

  // Single stable SSE connection shared across all Control Plane routes (live backend only)
  useEffect(() => {
    if (!authChecked || requiresLogin || isSampleMode) return;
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
  }, [authChecked, requiresLogin, isSampleMode, loadSnapshot, refreshCloudRuns]);

  const handleAuthenticated = useCallback((me: AuthMeResponse) => {
    setAuthState(me);
    setError(null);
    setLoading(true);
  }, []);

  const handleLogout = useCallback(async () => {
    if (isSampleModeRef.current) return;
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
  }, []);

  const handleSelectTask = useCallback(async (taskId: string) => {
    setSelectedTaskId(taskId);
    if (isSampleModeRef.current) {
      const detail = getSampleTaskDetail(taskId);
      setTaskDetail(detail);
      const openGate = detail?.gates.find((g) => g.status === "open");
      if (openGate) {
        setSelectedStageId(openGate.stageName);
      }
      return;
    }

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
  }, []);

  const handleCreateTask = useCallback(
    async (prompt: string, startStage?: string) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      const result = await api.createTask({ prompt, startStage });
      setSelectedTaskId(result.task.id);
      const params = new URLSearchParams({ task: result.task.id });
      if (result.openGate) {
        setSelectedStageId(result.openGate.stageName);
        params.set("stage", result.openGate.stageName);
        setBanner(
          `Task ${result.task.id} paused at human gate '${result.openGate.gateName}'. Review in the inspector or Gate Inbox.`,
        );
      } else {
        setBanner(`Task ${result.task.id} finished with status '${result.task.status}'.`);
      }
      router.push(`/blueprints?${params.toString()}`);
      await loadSnapshot(result.task.id, showAllGatesRef.current);
    },
    [loadSnapshot, router],
  );

  const handleRespondGate = useCallback(
    async (gateId: string, answer: string, note?: string) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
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
        await loadSnapshot(result.task.id, showAllGatesRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmittingGateId(null);
      }
    },
    [loadSnapshot],
  );

  const handleCreateCloudRun = useCallback(
    async (payload: CreateCloudRunPayload) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      const result = await api.createRun(payload);
      setSelectedRunId(result.run.id);
      setBanner(`Cloud Agent Run ${result.run.id} queued (${result.run.harnessType}).`);
      router.push(`/runs?view=detail&run=${encodeURIComponent(result.run.id)}`);
      await refreshCloudRuns(result.run.id);
    },
    [refreshCloudRuns, router],
  );

  const handleRunBenchmarkSuite = useCallback(
    async (suiteSlug: string) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      setRunningBenchmarkSlug(suiteSlug);
      try {
        const result = await api.runBenchmarkSuite(suiteSlug);
        setBanner(
          `Benchmark '${result.benchmarkRun.suiteName}' completed (${result.trials.length} trials).`,
        );
        await loadSnapshot(selectedTaskIdRef.current, showAllGatesRef.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setRunningBenchmarkSlug(null);
      }
    },
    [loadSnapshot],
  );

  const openRunDetail = useCallback(
    (runId: string) => {
      setSelectedRunId(runId);
      router.push(`/runs?view=detail&run=${encodeURIComponent(runId)}`);
    },
    [router],
  );

  const inspectTask = useCallback(
    (taskId: string, stageName?: string) => {
      void handleSelectTask(taskId);
      if (stageName) setSelectedStageId(stageName);
      const params = new URLSearchParams({ task: taskId });
      if (stageName) params.set("stage", stageName);
      router.push(`/blueprints?${params.toString()}`);
    },
    [handleSelectTask, router],
  );

  const { badge: stateStoreBadge, name: stateStoreName } = useMemo(
    () => formatStateStoreLabels(healthData?.runtime?.state),
    [healthData?.runtime?.state],
  );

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

  const value = useMemo<ControlPlaneContextValue>(
    () => ({
      isSampleMode,
      authState,
      authChecked,
      requiresLogin,
      loggingOut,
      handleAuthenticated,
      handleLogout,
      healthData,
      factoryData,
      stateStoreBadge,
      stateStoreName,
      tasks,
      cloudRuns,
      selectedRunId,
      setSelectedRunId,
      selectedTaskId,
      taskDetail,
      selectedStageId,
      setSelectedStageId,
      selectedStageNode,
      stageNames,
      gates,
      showAllGates,
      setShowAllGates,
      scoresData,
      benchmarksData,
      runningBenchmarkSlug,
      runDialogOpen,
      setRunDialogOpen,
      launchAgentOpen,
      setLaunchAgentOpen,
      submittingGateId,
      sseConnected,
      loading,
      error,
      setError,
      banner,
      setBanner,
      activeCloudRunCount,
      openGateCount,
      loadSnapshot,
      refreshCloudRuns,
      handleSelectTask,
      handleCreateTask,
      handleRespondGate,
      handleCreateCloudRun,
      handleRunBenchmarkSuite,
      openRunDetail,
      inspectTask,
    }),
    [
      isSampleMode,
      authState,
      authChecked,
      requiresLogin,
      loggingOut,
      handleAuthenticated,
      handleLogout,
      healthData,
      factoryData,
      stateStoreBadge,
      stateStoreName,
      tasks,
      cloudRuns,
      selectedRunId,
      selectedTaskId,
      taskDetail,
      selectedStageId,
      selectedStageNode,
      stageNames,
      gates,
      showAllGates,
      scoresData,
      benchmarksData,
      runningBenchmarkSlug,
      runDialogOpen,
      launchAgentOpen,
      submittingGateId,
      sseConnected,
      loading,
      error,
      banner,
      activeCloudRunCount,
      openGateCount,
      loadSnapshot,
      refreshCloudRuns,
      handleSelectTask,
      handleCreateTask,
      handleRespondGate,
      handleCreateCloudRun,
      handleRunBenchmarkSuite,
      openRunDetail,
      inspectTask,
    ],
  );

  return <ControlPlaneContext.Provider value={value}>{children}</ControlPlaneContext.Provider>;
}

export function useControlPlane(): ControlPlaneContextValue {
  const ctx = useContext(ControlPlaneContext);
  if (!ctx) {
    throw new Error("useControlPlane must be used within ControlPlaneProvider");
  }
  return ctx;
}
