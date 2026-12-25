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
import { blueprintRoute, chatRoute } from "@/lib/control-plane-routes";
import { RUN_LIST_LIMIT } from "@/lib/requests";
import {
  getSampleTaskDetail,
  SAMPLE_CLOUD_RUNS,
  SAMPLE_FACTORY,
  SAMPLE_HEALTH,
  SAMPLE_MODE_WRITE_NOTICE,
  SAMPLE_OPEN_GATES,
  SAMPLE_TASKS,
} from "@/lib/sample-data";
import { useLeaseCheck } from "@/lib/use-lease-check";
import type {
  BlueprintGraphNode,
  BlueprintGraphPayload,
  EnrichedGate,
  FactoryResponse,
  HealthResponse,
  RunRecord,
  RunRepoSpec,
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
  /** Whose factory to use. Without it, the repo's own if it has one. */
  factory?: "repo" | "server";
  triggerSource?: string;
}

export type StartBlueprintPayload = Pick<
  CreateCloudRunPayload,
  "prompt" | "repo" | "factory" | "triggerSource"
>;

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
  /** Blueprints that came from a repo, by the version their tasks saved. */
  taskBlueprints: Record<string, BlueprintGraphPayload>;
  cloudRuns: RunRecord[];
  /** When `cloudRuns` was loaded. Missing for sample data. */
  runsLoadedAt: number | undefined;
  selectedTaskId: string | null;
  taskDetail: TaskDetailResponse | null;
  selectedStageId: string | null;
  setSelectedStageId: (stageId: string | null) => void;
  selectedStageNode: BlueprintGraphNode | null;
  stageNames: string[];
  /** Every open approval, including ones on tasks too old to be in `tasks`. */
  gates: EnrichedGate[];
  /** Changes after every snapshot load; Admin pages refetch their own data when it does. */
  snapshotRevision: number;
  runningBenchmarkSlug: string | null;
  submittingGateId: string | null;
  sseConnected: boolean;
  loading: boolean;
  /** Why the last action failed, or why the page didn't load. */
  error: string | null;
  setError: (error: string | null) => void;
  banner: string | null;
  setBanner: (banner: string | null) => void;
  loadSnapshot: (preferredTaskId?: string | null) => Promise<void>;
  refreshCloudRuns: () => Promise<void>;
  handleSelectTask: (taskId: string) => Promise<void>;
  handleCreateTask: (prompt: string, startStage?: string) => Promise<void>;
  handleRespondGate: (gateId: string, answer: string, note?: string) => Promise<void>;
  handleCreateCloudRun: (payload: CreateCloudRunPayload) => Promise<void>;
  handleStartBlueprint: (payload: StartBlueprintPayload) => Promise<void>;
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
  const [taskBlueprints, setTaskBlueprints] = useState<Record<string, BlueprintGraphPayload>>({});
  const [cloudRuns, setCloudRuns] = useState<RunRecord[]>([]);
  const [runsLoadedAt, setRunsLoadedAt] = useState<number>();
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailResponse | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [gates, setGates] = useState<EnrichedGate[]>([]);
  const [snapshotRevision, setSnapshotRevision] = useState(0);
  const [runningBenchmarkSlug, setRunningBenchmarkSlug] = useState<string | null>(null);
  const [submittingGateId, setSubmittingGateId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  // Kept apart, so that a refresh doesn't hide that something the user did had failed.
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [authState, setAuthState] = useState<AuthMeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const isSampleModeRef = useRef(false);
  const hasLiveDataRef = useRef(false);
  const tasksRef = useRef<TaskListItem[]>([]);
  const selectedTaskIdRef = useRef<string | null>(null);
  const selectedStageIdRef = useRef<string | null>(null);

  isSampleModeRef.current = isSampleMode;
  tasksRef.current = tasks;
  selectedTaskIdRef.current = selectedTaskId;
  selectedStageIdRef.current = selectedStageId;

  const applySampleSnapshot = useCallback(
    (preferredTaskId?: string | null) => {
      setHealthData(SAMPLE_HEALTH);
      setFactoryData(SAMPLE_FACTORY);
      setTasks(SAMPLE_TASKS);
      setGates(SAMPLE_OPEN_GATES);
      setCloudRuns(SAMPLE_CLOUD_RUNS);
      setRunsLoadedAt(undefined);
      setSnapshotRevision((n) => n + 1);
      setLoadError(null);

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

  const refreshCloudRuns = useCallback(async () => {
    if (isSampleModeRef.current) return;
    try {
      const { runs } = await api.listRuns({ limit: RUN_LIST_LIMIT });
      setCloudRuns(runs);
      setRunsLoadedAt(Date.now());
    } catch {
      // Non-fatal if /api/v1/runs is unavailable
    }
  }, []);

  const loadSnapshot = useCallback(
    async (preferredTaskId?: string | null) => {
      if (isSampleModeRef.current) {
        applySampleSnapshot(preferredTaskId);
        return;
      }

      try {
        const [hRes, fRes, tRes, gRes, rRes] = await Promise.all([
          api.getHealth().catch(() => null),
          api.getFactory(),
          api.listTasks(),
          api.listOpenGates(),
          api.listRuns({ limit: RUN_LIST_LIMIT }).catch(() => ({ runs: [] as RunRecord[] })),
        ]);
        if (hRes && !("mode" in hRes)) setHealthData(hRes);
        setFactoryData(fRes);
        setTasks(tRes.tasks);
        setTaskBlueprints(tRes.blueprints ?? {});
        setGates(gRes.gates);
        setCloudRuns(rRes.runs);
        setRunsLoadedAt(Date.now());
        setSnapshotRevision((n) => n + 1);
        setLoadError(null);
        hasLiveDataRef.current = true;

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
          // A server that was there a moment ago is restarting or out of reach, not missing. Keep
          // what's on screen: the event stream loads it again when it reconnects.
          if (hasLiveDataRef.current) return;
          setIsSampleMode(true);
          applySampleSnapshot(preferredTaskId);
          return;
        }
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [applySampleSnapshot],
  );

  const error = actionError ?? loadError;
  const setError = useCallback((message: string | null) => {
    setActionError(message);
    if (message === null) setLoadError(null);
  }, []);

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
    let missedEvents = false;
    es.addEventListener("connected", () => {
      setSseConnected(true);
      if (missedEvents) refresh();
      missedEvents = false;
    });
    es.addEventListener("task_updated", refresh);
    es.addEventListener("run_updated", (event) => {
      const { payload } = JSON.parse((event as MessageEvent<string>).data) as { payload: RunRecord };
      // The server doesn't announce that a task moved to its next stage, only the stage's new run.
      // It announces the last run again when it starts to open the pull request.
      const isNewStep =
        payload.taskId &&
        !tasksRef.current.some(
          ({ task, stages }) =>
            task.id === payload.taskId &&
            (!payload.stageName || stages?.some(({ runId }) => runId === payload.id)),
        );
      const isStepDone = payload.taskId && payload.status === "succeeded";
      if (isNewStep || isStepDone) refresh();
      else void refreshCloudRuns();
    });
    es.addEventListener("message_updated", () => void refreshCloudRuns());
    es.addEventListener("gate_opened", refresh);
    es.addEventListener("gate_answered", refresh);
    es.addEventListener("scores_updated", refresh);
    es.onerror = () => {
      setSseConnected(false);
      missedEvents = true;
    };
    return () => {
      es.close();
    };
  }, [authChecked, requiresLogin, isSampleMode, loadSnapshot, refreshCloudRuns]);

  useLeaseCheck(isSampleMode ? undefined : cloudRuns, refreshCloudRuns);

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
      setLoadError(err instanceof Error ? err.message : String(err));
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
      if (result.openGate) {
        setSelectedStageId(result.openGate.stageName);
        setBanner(
          `Task ${result.task.id} paused at human gate '${result.openGate.gateName}'. Approve it here or on the home page.`,
        );
      } else {
        setBanner(`Task ${result.task.id} finished with status '${result.task.status}'.`);
      }
      router.push(blueprintRoute(result.task.id, result.openGate?.stageName));
      await loadSnapshot(result.task.id);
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
      setError(null);
      try {
        const result = await api.respondToGate(gateId, { answer, note });
        if (result.openGate) {
          setSelectedStageId(result.openGate.stageName);
          setBanner(
            `Gate answered '${answer}'. Task ${result.task.id} is now waiting at gate '${result.openGate.gateName}' (${result.openGate.id}).`,
          );
        } else {
          setBanner(
            `Gate answered '${answer}'. Task ${result.task.id} ${result.task.status} (${result.scores.length} scorer verdict${
              result.scores.length === 1 ? "" : "s"
            }${result.missingScores.length > 0 ? `, ${result.missingScores.length} without a score` : ""}).`,
          );
        }
        await loadSnapshot(result.task.id);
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
      router.push(chatRoute(result.run.id));
      await refreshCloudRuns();
    },
    [refreshCloudRuns, router],
  );

  const handleStartBlueprint = useCallback(
    async (payload: StartBlueprintPayload) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      const { task } = await api.startTask(payload);
      router.push(chatRoute(task.id));
      await loadSnapshot(task.id);
    },
    [loadSnapshot, router],
  );

  const handleRunBenchmarkSuite = useCallback(
    async (suiteSlug: string) => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return;
      }
      setRunningBenchmarkSlug(suiteSlug);
      setError(null);
      try {
        const result = await api.runBenchmarkSuite(suiteSlug);
        setBanner(
          `Benchmark '${result.benchmarkRun.suiteName}' completed (${result.trials.length} trials).`,
        );
        await loadSnapshot(selectedTaskIdRef.current);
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
      router.push(chatRoute(runId));
    },
    [router],
  );

  const inspectTask = useCallback(
    (taskId: string, stageName?: string) => {
      void handleSelectTask(taskId);
      if (stageName) setSelectedStageId(stageName);
      router.push(blueprintRoute(taskId, stageName));
    },
    [handleSelectTask, router],
  );

  const { badge: stateStoreBadge, name: stateStoreName } = useMemo(
    () => formatStateStoreLabels(healthData?.runtime?.state),
    [healthData?.runtime?.state],
  );

  const selectedStageNode = useMemo(
    () =>
      (taskDetail?.blueprintGraph ?? factoryData?.blueprintGraph)?.nodes.find(
        (n) => n.id === selectedStageId,
      ) ?? null,
    [factoryData, taskDetail, selectedStageId],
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
      taskBlueprints,
      cloudRuns,
      runsLoadedAt,
      selectedTaskId,
      taskDetail,
      selectedStageId,
      setSelectedStageId,
      selectedStageNode,
      stageNames,
      gates,
      snapshotRevision,
      runningBenchmarkSlug,
      submittingGateId,
      sseConnected,
      loading,
      error,
      setError,
      banner,
      setBanner,
      loadSnapshot,
      refreshCloudRuns,
      handleSelectTask,
      handleCreateTask,
      handleRespondGate,
      handleCreateCloudRun,
      handleStartBlueprint,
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
      taskBlueprints,
      cloudRuns,
      runsLoadedAt,
      selectedTaskId,
      taskDetail,
      selectedStageId,
      selectedStageNode,
      stageNames,
      gates,
      snapshotRevision,
      runningBenchmarkSlug,
      submittingGateId,
      sseConnected,
      loading,
      error,
      banner,
      loadSnapshot,
      refreshCloudRuns,
      handleSelectTask,
      handleCreateTask,
      handleRespondGate,
      handleCreateCloudRun,
      handleStartBlueprint,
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
