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
import { getActiveFactoryContext, setActiveFactoryContext } from "@/lib/active-context";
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
  CreateFactoryRequest,
  EnrichedGate,
  FactoryResponse,
  HealthResponse,
  OnboardingStatus,
  OrganizationRecord,
  ProviderDefaults,
  TeamRecord,
  RunRecord,
  RunRepoSpec,
  BlueprintRunListItem,
  FactoryRecord,
  FactorySummaryItem,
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
  tasks: BlueprintRunListItem[];
  /** Blueprints that came from a repo, by the version their tasks saved. */
  taskBlueprints: Record<string, BlueprintGraphPayload>;
  cloudRuns: RunRecord[];
  /** When `cloudRuns` was loaded. Missing for sample data. */
  runsLoadedAt: number | undefined;
  /** Every open approval, including ones on tasks too old to be in `tasks`. */
  gates: EnrichedGate[];
  /** Factory Manager Factories (empty when coordinator is disabled). */
  workspaces: FactorySummaryItem[];
  /** Organizations and teams visible to the caller, for the Factory switcher/access page. */
  organizations: OrganizationRecord[];
  teams: TeamRecord[];
  /** Persisted active Factory (else the first accessible Factory, else null). */
  activeFactoryId: string | null;
  setActiveFactory: (factoryId: string | null) => void;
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
  handleCreateWorkspace: (payload: CreateFactoryRequest) => Promise<FactoryRecord | null>;
  handleAttachToWorkspace: (
    factoryId: string,
    target: { runId?: string; blueprintRunId?: string },
  ) => Promise<boolean>;
  handleRunBenchmarkSuite: (suiteSlug: string) => Promise<void>;
  openRunDetail: (runId: string) => void;
  inspectTask: (blueprintRunId: string) => void;
}

const ControlPlaneContext = createContext<ControlPlaneContextValue | null>(null);

export function ControlPlaneProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [isSampleMode, setIsSampleMode] = useState(false);
  const [healthData, setHealthData] = useState<HealthResponse | null>(null);
  const [factoryData, setFactoryData] = useState<FactoryResponse | null>(null);
  const [tasks, setTasks] = useState<BlueprintRunListItem[]>([]);
  const [taskBlueprints, setTaskBlueprints] = useState<Record<string, BlueprintGraphPayload>>({});
  const [cloudRuns, setCloudRuns] = useState<RunRecord[]>([]);
  const [runsLoadedAt, setRunsLoadedAt] = useState<number>();
  const [gates, setGates] = useState<EnrichedGate[]>([]);
  const [workspaces, setWorkspaces] = useState<FactorySummaryItem[]>([]);
  const [organizations, setOrganizations] = useState<OrganizationRecord[]>([]);
  const [teams, setTeams] = useState<TeamRecord[]>([]);
  const [activeFactoryId, setActiveFactoryId] = useState<string | null>(
    () => getActiveFactoryContext().factoryId ?? null,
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
  const tasksRef = useRef<BlueprintRunListItem[]>([]);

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
    const stored = getActiveFactoryContext().factoryId;
    const sampleActive =
      SAMPLE_WORKSPACES.find((item) => item.factory.id === stored) ??
      SAMPLE_WORKSPACES[0];
    if (sampleActive) {
      setActiveFactoryContext({
        factoryId: sampleActive.factory.id,
        ...(sampleActive.factory.organizationId
          ? { organizationId: sampleActive.factory.organizationId }
          : {}),
        ...(sampleActive.factory.teamId ? { teamId: sampleActive.factory.teamId } : {}),
      });
      setActiveFactoryId(sampleActive.factory.id);
    } else {
      setActiveFactoryContext({});
      setActiveFactoryId(null);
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
      const { factories: items } = await api.listFactories({ limit: 100 });
      setWorkspaces(items);
      setCoordinatorEnabled(true);
      const stored = getActiveFactoryContext().factoryId;
      const visible = items.filter((item) => item.factory.status !== "archived");
      const chosen = visible.find((item) => item.factory.id === stored) ?? visible[0];
      if (chosen) {
        setActiveFactoryContext({
          factoryId: chosen.factory.id,
          ...(chosen.factory.organizationId ? { organizationId: chosen.factory.organizationId } : {}),
          ...(chosen.factory.teamId ? { teamId: chosen.factory.teamId } : {}),
        });
        setActiveFactoryId(chosen.factory.id);
      } else {
        setActiveFactoryContext({});
        setActiveFactoryId(null);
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

  const setActiveFactory = useCallback(
    (factoryId: string | null) => {
      setActiveFactoryId(factoryId);
      if (!factoryId) {
        setActiveFactoryContext({});
        return;
      }
      const match = workspaces.find((item) => item.factory.id === factoryId)?.factory;
      setActiveFactoryContext({
        factoryId,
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
        api.listBlueprintRuns(),
        api.listOpenGates(),
        api.listRuns({ limit: RUN_LIST_LIMIT }).catch(() => ({ runs: [] as RunRecord[] })),
        api
          .listFactories({ limit: 100 })
          .then((res) => ({ enabled: true as const, workspaces: res.factories }))
          .catch((err) => ({
            enabled: !(err instanceof ApiError && err.status === 404),
            workspaces: [] as FactorySummaryItem[],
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
      const stored = getActiveFactoryContext().factoryId;
      const visibleFactories = wRes.workspaces.filter(
        (item) => item.factory.status !== "archived",
      );
      const chosenFactory =
        visibleFactories.find((item) => item.factory.id === stored) ?? visibleFactories[0];
      if (chosenFactory) {
        setActiveFactoryContext({
          factoryId: chosenFactory.factory.id,
          ...(chosenFactory.factory.organizationId
            ? { organizationId: chosenFactory.factory.organizationId }
            : {}),
          ...(chosenFactory.factory.teamId ? { teamId: chosenFactory.factory.teamId } : {}),
        });
        setActiveFactoryId(chosenFactory.factory.id);
      } else {
        setActiveFactoryContext({});
        setActiveFactoryId(null);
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
    const es = new EventSource("/api/events/stream?schema=2");
    const refresh = () => {
      void loadSnapshot();
    };
    let missedEvents = false;
    es.addEventListener("connected", () => {
      setSseConnected(true);
      if (missedEvents) refresh();
      missedEvents = false;
    });
    es.addEventListener("blueprint_run_created", refresh);
    es.addEventListener("blueprint_run_updated", refresh);
    es.addEventListener("run_updated", (event) => {
      const { payload } = JSON.parse((event as MessageEvent<string>).data) as { payload: RunRecord };
      // The server doesn't announce that a task moved to its next stage, only the stage's new run.
      // It announces the last run again when it starts to open the pull request.
      const isStage = payload.stageName || payload.inputs?.mergedRunIds;
      const isNewStep =
        payload.blueprintRunId &&
        !tasksRef.current.some(
          ({ task, stages }) =>
            task.id === payload.blueprintRunId &&
            (!isStage || stages?.some(({ runId }) => runId === payload.id)),
        );
      const isStepDone = payload.blueprintRunId && payload.status === "succeeded";
      if (isNewStep || isStepDone) refresh();
      else void refreshCloudRuns();
    });
    es.addEventListener("message_updated", () => void refreshCloudRuns());
    es.addEventListener("gate_opened", refresh);
    es.addEventListener("gate_answered", refresh);
    es.addEventListener("question_opened", refresh);
    es.addEventListener("question_answered", refresh);
    es.addEventListener("scores_updated", refresh);
    es.addEventListener("factory_updated", () => void refreshWorkspaces());
    es.addEventListener("factory_message_updated", () => void refreshWorkspaces());
    es.addEventListener("task_updated", () => void refreshWorkspaces());
    es.addEventListener("library_document_updated", () => void refreshWorkspaces());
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
    async (payload: CreateFactoryRequest): Promise<FactoryRecord | null> => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return null;
      }
      const { factory } = await api.createFactory(payload);
      await refreshAccessData();
      return factory;
    },
    [refreshAccessData],
  );

  const handleAttachToWorkspace = useCallback(
    async (
      factoryId: string,
      target: { runId?: string; blueprintRunId?: string },
    ): Promise<boolean> => {
      if (isSampleModeRef.current) {
        setBanner(SAMPLE_MODE_WRITE_NOTICE);
        return false;
      }
      await api.attachToFactory(factoryId, target);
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
    (blueprintRunId: string) => {
      router.push(chatRoute(blueprintRunId));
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
      activeFactoryId,
      setActiveFactory,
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
      activeFactoryId,
      setActiveFactory,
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
