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
import { ApiError, api, isApiUnavailableError, type AuthMeResponse } from "@/lib/api-client";
import {
  getActiveWorkspaceContext,
  setActiveWorkspaceContext,
} from "@/lib/active-context";
import { chatRoute } from "@/lib/control-plane-routes";
import { RUN_LIST_LIMIT } from "@/lib/requests";
import {
  SAMPLE_CLOUD_RUNS,
  SAMPLE_FACTORY,
  SAMPLE_HEALTH,
  SAMPLE_MODE_WRITE_NOTICE,
  SAMPLE_ONBOARDING,
  SAMPLE_OPEN_GATES,
  SAMPLE_ORGANIZATIONS,
  SAMPLE_TASKS,
  SAMPLE_TEAMS,
  SAMPLE_WORKSPACES,
} from "@/lib/sample-data";
import { useLeaseCheck } from "@/lib/use-lease-check";
import type {
  BlueprintGraphPayload,
  CreateWorkspaceRequest,
  EnrichedGate,
  FactoryResponse,
  HealthResponse,
  OnboardingStatus,
  OrganizationRecord,
  ProviderDefaults,
  RunRecord,
  RunRepoSpec,
  TaskListItem,
  TeamRecord,
  WorkspaceRecord,
  WorkspaceSummaryItem,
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
  /** The admin's stored run defaults (harness + model), from `/api/health`. Null when unset. */
  providerDefaults: ProviderDefaults | null;
  /** First-run setup state, from `/api/v1/onboarding`. Null until loaded. */
  onboarding: OnboardingStatus | null;
  /** Reloads `/api/v1/onboarding`; call after any provider credential change. */
  refreshOnboarding: () => Promise<void>;
  stateStoreBadge: string;
  stateStoreName: string;
  tasks: TaskListItem[];
  /** Blueprints that came from a repo, by the version their tasks saved. */
  taskBlueprints: Record<string, BlueprintGraphPayload>;
  cloudRuns: RunRecord[];
  /** When `cloudRuns` was loaded. Missing for sample data. */
  runsLoadedAt: number | undefined;
  /** Every open approval, including ones on tasks too old to be in `tasks`. */
  gates: EnrichedGate[];
  /** Factory Manager workspaces (empty when coordinator is disabled). */
  workspaces: WorkspaceSummaryItem[];
  /** Organizations and teams the signed-in user can see, for the workspace switcher and access page. */
  organizations: OrganizationRecord[];
  teams: TeamRecord[];
  /** Persisted active workspace (defaults to the user's Personal space when present). */
  activeWorkspaceId: string | null;
  setActiveWorkspace: (workspaceId: string | null) => void;
  coordinatorEnabled: boolean;
  /** Changes after every snapshot load; Admin pages refetch their own data when it does. */
  snapshotRevision: number;
  runningBenchmarkSlug: string | null;
  sseConnected: boolean;
  loading: boolean;
  /** Why the last action failed, or why the page didn't load. */
  error: string | null;
  setError: (error: string | null) => void;
  banner: string | null;
  setBanner: (banner: string | null) => void;
  loadSnapshot: () => Promise<void>;
  refreshCloudRuns: () => Promise<void>;
  refreshWorkspaces: () => Promise<void>;
  refreshAccessData: () => Promise<void>;
  handleCreateCloudRun: (payload: CreateCloudRunPayload) => Promise<void>;
  handleStartBlueprint: (payload: StartBlueprintPayload) => Promise<void>;
  handleCreateWorkspace: (payload: CreateWorkspaceRequest) => Promise<WorkspaceRecord | null>;
  handleAttachToWorkspace: (
    workspaceId: string,
    target: { runId?: string; taskId?: string },
  ) => Promise<boolean>;
  handleRunBenchmarkSuite: (suiteSlug: string) => Promise<void>;
  openRunDetail: (runId: string) => void;
  inspectTask: (taskId: string) => void;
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
  const [gates, setGates] = useState<EnrichedGate[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummaryItem[]>([]);
  const [organizations, setOrganizations] = useState<OrganizationRecord[]>([]);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(
    () => getActiveWorkspaceContext().workspaceId ?? null,
  );
  const [coordinatorEnabled, setCoordinatorEnabled] = useState(true);
  const [snapshotRevision, setSnapshotRevision] = useState(0);
  const [runningBenchmarkSlug, setRunningBenchmarkSlug] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  // Kept apart, so that a refresh doesn't hide that something the user did had failed.
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [authState, setAuthState] = useState<AuthMeResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null);

  const isSampleModeRef = useRef(false);
  const hasLiveDataRef = useRef(false);
  const tasksRef = useRef<TaskListItem[]>([]);

  isSampleModeRef.current = isSampleMode;
  tasksRef.current = tasks;

  const applySampleSnapshot = useCallback(() => {
    setHealthData(SAMPLE_HEALTH);
    setFactoryData(SAMPLE_FACTORY);
    setTasks(SAMPLE_TASKS);
    setGates(SAMPLE_OPEN_GATES);
    setCloudRuns(SAMPLE_CLOUD_RUNS);
    setWorkspaces(SAMPLE_WORKSPACES);
    setOrganizations(SAMPLE_ORGANIZATIONS);
    setTeams(SAMPLE_TEAMS);
    const stored = getActiveWorkspaceContext().workspaceId;
    const sampleActive =
      SAMPLE_WORKSPACES.find((item) => item.workspace.id === stored) ??
      SAMPLE_WORKSPACES.find((item) => item.workspace.kind === "personal") ??
      SAMPLE_WORKSPACES[0];
    if (sampleActive) {
      setActiveWorkspaceContext({
        workspaceId: sampleActive.workspace.id,
        ...(sampleActive.workspace.organizationId
          ? { organizationId: sampleActive.workspace.organizationId }
          : {}),
        ...(sampleActive.workspace.teamId ? { teamId: sampleActive.workspace.teamId } : {}),
      });
      setActiveWorkspaceId(sampleActive.workspace.id);
    }
    setCoordinatorEnabled(true);
    setRunsLoadedAt(undefined);
    setSnapshotRevision((n) => n + 1);
    setLoadError(null);
    setLoading(false);
    setOnboarding(SAMPLE_ONBOARDING);
  }, []);

  const refreshOnboarding = useCallback(async () => {
    if (isSampleModeRef.current) {
      setOnboarding(SAMPLE_ONBOARDING);
      return;
    }
    try {
      setOnboarding(await api.getOnboarding());
    } catch {
      // The first-run state is advisory: a server without the endpoint keeps whatever it had.
    }
  }, []);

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

  const refreshWorkspaces = useCallback(async () => {
    if (isSampleModeRef.current) return;
    try {
      const { workspaces: items } = await api.listWorkspaces({ limit: 100 });
      setWorkspaces(items);
      setCoordinatorEnabled(true);
      const stored = getActiveWorkspaceContext().workspaceId;
      const visible = items.filter((item) => item.workspace.status !== "archived");
      const chosen =
        visible.find((item) => item.workspace.id === stored) ??
        visible.find((item) => item.workspace.kind === "personal") ??
        visible[0];
      if (chosen) {
        setActiveWorkspaceContext({
          workspaceId: chosen.workspace.id,
          ...(chosen.workspace.organizationId
            ? { organizationId: chosen.workspace.organizationId }
            : {}),
          ...(chosen.workspace.teamId ? { teamId: chosen.workspace.teamId } : {}),
        });
        setActiveWorkspaceId(chosen.workspace.id);
      } else {
        setActiveWorkspaceId(null);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setCoordinatorEnabled(false);
        setWorkspaces([]);
      }
    }
  }, []);

  const refreshAccessData = useCallback(async () => {
    if (isSampleModeRef.current) {
      setOrganizations(SAMPLE_ORGANIZATIONS);
      setTeams(SAMPLE_TEAMS);
      return;
    }
    const [orgsRes, teamsRes] = await Promise.all([
      api.listOrganizations().catch(() => null),
      api.listTeams().catch(() => null),
    ]);
    if (orgsRes) setOrganizations(orgsRes.organizations);
    if (teamsRes) setTeams(teamsRes.teams);
    await refreshWorkspaces();
  }, [refreshWorkspaces]);

  const setActiveWorkspace = useCallback(
    (workspaceId: string | null) => {
      setActiveWorkspaceId(workspaceId);
      if (!workspaceId) {
        setActiveWorkspaceContext({});
        return;
      }
      const match = workspaces.find((item) => item.workspace.id === workspaceId)?.workspace;
      setActiveWorkspaceContext({
        workspaceId,
        ...(match?.organizationId ? { organizationId: match.organizationId } : {}),
        ...(match?.teamId ? { teamId: match.teamId } : {}),
      });
    },
    [workspaces],
  );

  const loadSnapshot = useCallback(async () => {
    if (isSampleModeRef.current) {
      applySampleSnapshot();
      return;
    }

    try {
      const [hRes, fRes, tRes, gRes, rRes, wRes, orgRes, teamRes] = await Promise.all([
        api.getHealth().catch(() => null),
        api.getFactory(),
        api.listTasks(),
        api.listOpenGates(),
        api.listRuns({ limit: RUN_LIST_LIMIT }).catch(() => ({ runs: [] as RunRecord[] })),
        api
          .listWorkspaces({ limit: 100 })
          .then((res) => ({ enabled: true as const, workspaces: res.workspaces }))
          .catch((err) => ({
            enabled: !(err instanceof ApiError && err.status === 404),
            workspaces: [] as WorkspaceSummaryItem[],
          })),
        api.listOrganizations().catch(() => null),
        api.listTeams().catch(() => null),
      ]);
      if (hRes && !("mode" in hRes)) setHealthData(hRes);
      setFactoryData(fRes);
      setTasks(tRes.tasks);
      setTaskBlueprints(tRes.blueprints ?? {});
      setGates(gRes.gates);
      setCloudRuns(rRes.runs);
      setWorkspaces(wRes.workspaces);
      if (orgRes) setOrganizations(orgRes.organizations);
      if (teamRes) setTeams(teamRes.teams);
      const stored = getActiveWorkspaceContext().workspaceId;
      const visibleWorkspaces = wRes.workspaces.filter(
        (item) => item.workspace.status !== "archived",
      );
      const chosenWorkspace =
        visibleWorkspaces.find((item) => item.workspace.id === stored) ??
        visibleWorkspaces.find((item) => item.workspace.kind === "personal") ??
        visibleWorkspaces[0];
      if (chosenWorkspace) {
        setActiveWorkspaceContext({
          workspaceId: chosenWorkspace.workspace.id,
          ...(chosenWorkspace.workspace.organizationId
            ? { organizationId: chosenWorkspace.workspace.organizationId }
            : {}),
          ...(chosenWorkspace.workspace.teamId
            ? { teamId: chosenWorkspace.workspace.teamId }
            : {}),
        });
        setActiveWorkspaceId(chosenWorkspace.workspace.id);
      }
      setCoordinatorEnabled(wRes.enabled);
      setRunsLoadedAt(Date.now());
      setSnapshotRevision((n) => n + 1);
      setLoadError(null);
      hasLiveDataRef.current = true;
    } catch (err) {
      if (isApiUnavailableError(err)) {
        // A server that was there a moment ago is restarting or out of reach, not missing. Keep
        // what's on screen: the event stream loads it again when it reconnects.
        if (hasLiveDataRef.current) return;
        setIsSampleMode(true);
        applySampleSnapshot();
        return;
      }
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applySampleSnapshot]);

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

  // Runs in parallel with the snapshot load, after /api/auth/me resolves; never blocks health.
  // Only a server that has the provider-credential feature answers `/api/v1/onboarding`; the
  // `providers` block in `/api/health` is that feature's signal (the spec adds it when the
  // credential store is wired). Without it the first-run state stays null and no request is
  // sent to a route the server doesn't serve.
  const providerFeatureReady =
    isSampleMode || (healthData !== null && healthData.providers !== undefined);
  useEffect(() => {
    if (!authChecked || requiresLogin || !providerFeatureReady) return;
    void refreshOnboarding();
  }, [authChecked, requiresLogin, providerFeatureReady, refreshOnboarding]);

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
      const isStage = payload.stageName || payload.inputs?.mergedRunIds;
      const isNewStep =
        payload.taskId &&
        !tasksRef.current.some(
          ({ task, stages }) =>
            task.id === payload.taskId &&
            (!isStage || stages?.some(({ runId }) => runId === payload.id)),
        );
      const isStepDone = payload.taskId && payload.status === "succeeded";
      if (isNewStep || isStepDone) refresh();
      else void refreshCloudRuns();
    });
    es.addEventListener("message_updated", () => void refreshCloudRuns());
    es.addEventListener("gate_opened", refresh);
    es.addEventListener("gate_answered", refresh);
    es.addEventListener("question_opened", refresh);
    es.addEventListener("question_answered", refresh);
    es.addEventListener("scores_updated", refresh);
    es.addEventListener("workspace_updated", () => void refreshWorkspaces());
    es.addEventListener("workspace_message_updated", () => void refreshWorkspaces());
    es.addEventListener("project_task_updated", () => void refreshWorkspaces());
    es.addEventListener("project_document_updated", () => void refreshWorkspaces());
    es.onerror = () => {
      setSseConnected(false);
      missedEvents = true;
    };
    return () => {
      es.close();
    };
  }, [authChecked, requiresLogin, isSampleMode, loadSnapshot, refreshCloudRuns, refreshWorkspaces]);

  useLeaseCheck(isSampleMode ? undefined : cloudRuns, refreshCloudRuns);

  const handleAuthenticated = useCallback(
    (me: AuthMeResponse) => {
      setAuthState(me);
      setError(null);
      setLoading(true);
      // The first-run wizard depends on who just signed in (admin or not), so reload it now
      // rather than waiting for the `requiresLogin` effect to flip.
      void refreshOnboarding();
    },
    [refreshOnboarding, setError],
  );

  const handleLogout = useCallback(async () => {
    if (isSampleModeRef.current) return;
    setLoggingOut(true);
    try {
      await api.logout();
      setSseConnected(false);
      setFactoryData(null);
      setOnboarding(null);
      setAuthState({
        authenticated: false,
        user: null,
        role: null,
        authEnabled: true,
        bootstrapRequired: false,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoggingOut(false);
    }
  }, [setError]);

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
      await loadSnapshot();
    },
    [loadSnapshot, router],
  );

  const handleCreateWorkspace = useCallback(
    async (payload: CreateWorkspaceRequest): Promise<WorkspaceRecord | null> => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return null;
      }
      const { workspace } = await api.createWorkspace(payload);
      await refreshWorkspaces();
      await refreshAccessData();
      return workspace;
    },
    [refreshAccessData, refreshWorkspaces],
  );

  const handleAttachToWorkspace = useCallback(
    async (
      workspaceId: string,
      target: { runId?: string; taskId?: string },
    ): Promise<boolean> => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return false;
      }
      await api.attachToWorkspace(workspaceId, target);
      await loadSnapshot();
      return true;
    },
    [loadSnapshot],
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
        await loadSnapshot();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setRunningBenchmarkSlug(null);
      }
    },
    [loadSnapshot, setError],
  );

  const openRunDetail = useCallback(
    (runId: string) => {
      router.push(chatRoute(runId));
    },
    [router],
  );

  const inspectTask = useCallback(
    (taskId: string) => {
      router.push(chatRoute(taskId));
    },
    [router],
  );

  const { badge: stateStoreBadge, name: stateStoreName } = useMemo(
    () => formatStateStoreLabels(healthData?.runtime?.state),
    [healthData?.runtime?.state],
  );

  const providerDefaults = useMemo(
    () => healthData?.providers?.defaults ?? null,
    [healthData?.providers?.defaults],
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
      providerDefaults,
      onboarding,
      refreshOnboarding,
      stateStoreBadge,
      stateStoreName,
      tasks,
      taskBlueprints,
      cloudRuns,
      runsLoadedAt,
      gates,
      workspaces,
      organizations,
      teams,
      activeWorkspaceId,
      setActiveWorkspace,
      coordinatorEnabled,
      snapshotRevision,
      runningBenchmarkSlug,
      sseConnected,
      loading,
      error,
      setError,
      banner,
      setBanner,
      loadSnapshot,
      refreshCloudRuns,
      refreshWorkspaces,
      refreshAccessData,
      handleCreateCloudRun,
      handleStartBlueprint,
      handleCreateWorkspace,
      handleAttachToWorkspace,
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
      providerDefaults,
      onboarding,
      refreshOnboarding,
      stateStoreBadge,
      stateStoreName,
      tasks,
      taskBlueprints,
      cloudRuns,
      runsLoadedAt,
      gates,
      workspaces,
      organizations,
      teams,
      activeWorkspaceId,
      setActiveWorkspace,
      coordinatorEnabled,
      snapshotRevision,
      runningBenchmarkSlug,
      sseConnected,
      loading,
      error,
      setError,
      banner,
      loadSnapshot,
      refreshCloudRuns,
      refreshWorkspaces,
      refreshAccessData,
      handleCreateCloudRun,
      handleStartBlueprint,
      handleCreateWorkspace,
      handleAttachToWorkspace,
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
