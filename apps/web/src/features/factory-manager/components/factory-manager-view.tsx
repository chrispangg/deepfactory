"use client";

import {
  ArrowDown,
  ArrowLeft,
  BookOpen,
  CalendarClock,
  Check,
  FolderGit2,
  Kanban,
  Layers,
  Lock,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelRightOpen,
  Plus,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApprovalList } from "@/components/approval-list";
import { Composer, type ComposerTarget } from "@/components/composer";
import { Markdown } from "@/components/markdown";
import { type QuestionAnswerInput, QuestionList } from "@/components/question-list";
import { formatFactoryRepoLabel } from "@/components/new-factory-dialog";
import { ResizeHandle } from "@/components/resize-handle";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import type { AuthCapabilities } from "@/lib/auth-roles";
import { browserStorage } from "@/lib/browser-storage";
import { HOME_ROUTE } from "@/lib/control-plane-routes";
import type { RequestItem } from "@/lib/requests";
import { stageLabel } from "@/lib/stages";
import { useFollowOutput } from "@/lib/use-follow-output";
import { useMediaQuery, WIDE_SCREEN } from "@/lib/use-media-query";
import { cn } from "@/lib/utils";
import type {
  CreateTaskRequest,
  FactoryInfo,
  GateRecord,
  LibraryDocumentContentResponse,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  TaskRecord,
  PromoteFactoryPrRequest,
  PromoteFactoryPrResponse,
  RollbackLibraryDocumentRequest,
  RunSummary,
  UpdateTaskRequest,
  UpdateFactoryRequest,
  UpsertLibraryDocumentRequest,
  UserQuestionRecord,
  FactoryDetailResponse,
  FactoryRole,
  FactoryUserContextRecord,
} from "@/types/api";
import type {
  DocumentMutationResult,
  PendingWorkspaceMessage,
  TaskMutationResult,
} from "../hooks/use-factory-manager-workspace";
import type {
  BasePanelKind,
  DropZone,
  MultiplexerLayoutState,
  MultiplexerNode,
  MultiplexerPane,
  MultiplexerTile,
  MultiplexerTileKind,
} from "./multiplexer-layout";
import {
  activateTabInPane,
  addTileToPane,
  canDropTileOnPane,
  closeTabInPane,
  createEmptyPane,
  createPane,
  dropTileOnPane,
  findPane,
  findPaneByTile,
  findTile,
  focusPaneInLayout,
  listPanes,
  moveTileIntoTabBar,
  nextMultiplexerId,
  reorderPaneTabs,
  updateSplitRatio,
} from "./multiplexer-layout";
import { SplitDivider } from "./split-divider";
import { WorkerInspectorDrawer } from "./worker-inspector-drawer";
import { WorkspaceLibraryPanel } from "./workspace-library-panel";
import { WorkspaceMessageList } from "./workspace-message-list";
import { WorkspaceRunsPanel } from "./workspace-runs-panel";
import { WorkspaceSchedulesPanel } from "./workspace-schedules-panel";
import { WorkspaceSettingsPanel } from "./workspace-settings-panel";
import { type TaskBoardViewMode, WorkspaceTasksPanel } from "./workspace-tasks-panel";

const MANAGER_TARGET_KEY = "__manager__";
const INSPECTOR_PREFIX = "inspector:";
const MULTIPLEXER_DEFAULT_WIDTH = 440;
const MULTIPLEXER_MIN_WIDTH = 280;
const MULTIPLEXER_MAX_WIDTH = 2000;
const MIN_CHAT_WIDTH = 300;
const BASE_PANELS = [
  { kind: "tasks", label: "Tasks", icon: Kanban },
  { kind: "library", label: "Library", icon: BookOpen },
  { kind: "runs", label: "Runs", icon: Layers },
  { kind: "schedules", label: "Schedules", icon: CalendarClock },
  { kind: "settings", label: "Settings", icon: SlidersHorizontal },
] as const;

export interface FactoryManagerGateAnswer {
  answer: "approved" | "revise";
  note?: string;
}

export type WorkerInspectorTab = "transcript" | "changes";

interface TabDragState {
  tileId: string;
  sourcePaneId: string;
  x: number;
  y: number;
  grabOffsetX: number;
  grabOffsetY: number;
  width: number;
  height: number;
  overTabBar: { paneId: string; index: number } | null;
  dropTarget: { paneId: string; zone: DropZone } | null;
}

const DROP_ZONE_CLASSES: Record<DropZone, string> = {
  left: "left-0 top-0 bottom-0 w-[30%]",
  right: "right-0 top-0 bottom-0 w-[30%]",
  top: "left-[30%] right-[30%] top-0 h-[30%]",
  bottom: "left-[30%] right-[30%] bottom-0 h-[30%]",
  center: "left-[30%] right-[30%] top-[30%] bottom-[30%]",
};

const DROP_ZONE_LABELS: Record<DropZone, string> = {
  left: "Drop left",
  right: "Drop right",
  top: "Drop top",
  bottom: "Drop bottom",
  center: "Move here",
};

function multiplexerStorageKey(factoryId: string): string {
  return `deepfactory:manager-multiplexer:${factoryId}`;
}

function tileFromId(id: string): MultiplexerTile | null {
  if (id.startsWith(INSPECTOR_PREFIX)) {
    const targetId = id.slice(INSPECTOR_PREFIX.length);
    return targetId ? { id, kind: "inspector", targetId } : null;
  }
  if (id === "tasks" || id === "library" || id === "runs" || id === "schedules" || id === "settings") {
    return { id, kind: id };
  }
  return null;
}

function clampMultiplexerWidth(width: number): number {
  return Math.round(
    Math.min(MULTIPLEXER_MAX_WIDTH, Math.max(MULTIPLEXER_MIN_WIDTH, width)),
  );
}

function defaultMultiplexerLayout(): MultiplexerLayoutState {
  const pane = createPane({ id: "tasks", kind: "tasks" });
  return {
    focusedPaneId: pane.id,
    paneTree: pane,
    width: MULTIPLEXER_DEFAULT_WIDTH,
  };
}

function parsePersistedNode(
  raw: unknown,
  seenNodeIds: Set<string>,
  seenTileIds: Set<string>,
): MultiplexerNode | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === "pane") {
    if (typeof value.id !== "string" || seenNodeIds.has(value.id) || !Array.isArray(value.tabs)) {
      return null;
    }
    const tabs: MultiplexerTile[] = [];
    for (const rawId of value.tabs) {
      if (typeof rawId !== "string") return null;
      const tile = tileFromId(rawId);
      if (!tile || seenTileIds.has(tile.id)) return null;
      seenTileIds.add(tile.id);
      tabs.push(tile);
    }
    seenNodeIds.add(value.id);
    const activeTabId =
      typeof value.activeTabId === "string" && tabs.some((tile) => tile.id === value.activeTabId)
        ? value.activeTabId
        : (tabs[0]?.id ?? null);
    return { kind: "pane", id: value.id, tabs, activeTabId };
  }
  if (value.kind === "split") {
    if (
      typeof value.id !== "string" ||
      (value.direction !== "row" && value.direction !== "column") ||
      seenNodeIds.has(value.id) ||
      typeof value.ratio !== "number" ||
      !Number.isFinite(value.ratio)
    ) {
      return null;
    }
    seenNodeIds.add(value.id);
    const first = parsePersistedNode(value.first, seenNodeIds, seenTileIds);
    if (!first) return null;
    const second = parsePersistedNode(value.second, seenNodeIds, seenTileIds);
    if (!second) return null;
    return {
      kind: "split",
      id: value.id,
      direction: value.direction,
      first,
      second,
      ratio: Math.min(0.85, Math.max(0.15, value.ratio)),
    };
  }
  return null;
}

function serializePersistedNode(node: MultiplexerNode): unknown {
  if (node.kind === "pane") {
    return {
      kind: "pane",
      id: node.id,
      tabs: node.tabs.map((tile) => tile.id),
      activeTabId: node.activeTabId,
    };
  }
  return {
    kind: "split",
    id: node.id,
    direction: node.direction,
    ratio: node.ratio,
    first: serializePersistedNode(node.first),
    second: serializePersistedNode(node.second),
  };
}

function loadMultiplexerLayout(factoryId: string): MultiplexerLayoutState {
  const fallback = defaultMultiplexerLayout();
  const raw = browserStorage.get(multiplexerStorageKey(factoryId));
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      tiles?: unknown;
      activeId?: unknown;
      focusedPaneId?: unknown;
      paneTree?: unknown;
      width?: unknown;
    };
    const width =
      typeof parsed.width === "number" && Number.isFinite(parsed.width)
        ? clampMultiplexerWidth(parsed.width)
        : MULTIPLEXER_DEFAULT_WIDTH;

    if (parsed.paneTree && typeof parsed.paneTree === "object") {
      const seenNodeIds = new Set<string>();
      const seenTileIds = new Set<string>();
      const paneTree = parsePersistedNode(parsed.paneTree, seenNodeIds, seenTileIds);
      if (paneTree) {
        const focusedPaneId =
          typeof parsed.focusedPaneId === "string" &&
          findPane(paneTree, parsed.focusedPaneId)
            ? parsed.focusedPaneId
            : (listPanes(paneTree)[0]?.id ?? null);
        return { focusedPaneId, paneTree, width };
      }
    }

    // Migrate the earlier single-tab-bar layout into one tabbed pane.
    if (Array.isArray(parsed.tiles)) {
      const seen = new Set<string>();
      const tabs: MultiplexerTile[] = [];
      for (const id of parsed.tiles) {
        if (typeof id !== "string") continue;
        const tile = tileFromId(id);
        if (!tile || seen.has(tile.id)) continue;
        seen.add(tile.id);
        tabs.push(tile);
      }
      if (tabs.length === 0) {
        const pane = createEmptyPane();
        return { focusedPaneId: pane.id, paneTree: pane, width };
      }
      const activeTabId =
        typeof parsed.activeId === "string" && tabs.some((tile) => tile.id === parsed.activeId)
          ? parsed.activeId
          : tabs[0]!.id;
      const pane: MultiplexerPane = {
        kind: "pane",
        id: nextMultiplexerId("pane"),
        tabs,
        activeTabId,
      };
      return { focusedPaneId: pane.id, paneTree: pane, width };
    }
  } catch {
    // Ignore malformed stored layout and start from the default.
  }
  return fallback;
}

const PANEL_ARIA_LABELS: Record<MultiplexerTileKind, string> = {
  runs: "Factory runs panel",
  tasks: "Factory tasks panel",
  library: "Factory library panel",
  schedules: "Factory schedules panel",
  settings: "Factory settings panel",
  inspector: "Worker inspector panel",
};

function panelSupportsExpand(kind: MultiplexerTileKind): boolean {
  return kind === "tasks" || kind === "library" || kind === "inspector";
}

export function FactoryManagerView({
  detail,
  workspaceRequests,
  projectTasks,
  documents,
  documentsRevision,
  factory,
  isSampleMode,
  permissions,
  factoryRole,
  organizationName,
  teamName,
  accessHref,
  onUpdateManagerContext,
  streamConnected,
  pendingMessages,
  isCoordinatorWorking,
  answering,
  answeringQuestions,
  headerStart,
  error,
  isStale,
  onDismissError,
  onSendMessage,
  onUpdateWorkspace,
  onStopRun,
  onStopTask,
  onAnswerGate,
  onAnswerQuestion,
  onCreateProjectTask,
  onUpdateProjectTask,
  onDeleteProjectTask,
  onLoadTaskRuns,
  onReadDocumentContent,
  onListDocumentRevisions,
  onUpsertDocument,
  onDeleteDocument,
  onRollbackDocument,
  onPromoteFactoryPr,
  onNewFactory,
  renderWorkerInspector,
}: {
  detail: FactoryDetailResponse;
  workspaceRequests: RequestItem[];
  projectTasks: TaskRecord[];
  documents: LibraryDocumentRecord[];
  documentsRevision: number;
  factory: FactoryInfo | undefined;
  isSampleMode: boolean;
  permissions: AuthCapabilities;
  factoryRole?: FactoryRole | null;
  organizationName?: string;
  teamName?: string;
  accessHref?: string;
  onUpdateManagerContext: (patch: {
    preferences?: Record<string, unknown>;
    sessionSummary?: string | null;
  }) => Promise<boolean>;
  streamConnected: boolean;
  pendingMessages: PendingWorkspaceMessage[];
  isCoordinatorWorking: boolean;
  answering: ReadonlyMap<string, FactoryManagerGateAnswer>;
  answeringQuestions?: ReadonlySet<string>;
  headerStart?: ReactNode;
  error: string | null;
  isStale: boolean;
  onDismissError: () => void;
  onSendMessage: (content: string) => Promise<boolean>;
  onUpdateWorkspace: (patch: UpdateFactoryRequest) => Promise<boolean>;
  onStopRun: (runId: string) => Promise<boolean>;
  onStopTask: (blueprintRunId: string) => Promise<boolean>;
  onAnswerGate: (gate: GateRecord, answer: FactoryManagerGateAnswer) => Promise<boolean>;
  onAnswerQuestion?: (
    question: UserQuestionRecord,
    answers: QuestionAnswerInput[],
  ) => Promise<boolean>;
  onCreateProjectTask: (body: CreateTaskRequest) => Promise<TaskMutationResult>;
  onUpdateProjectTask: (
    blueprintRunId: string,
    patch: UpdateTaskRequest,
  ) => Promise<TaskMutationResult>;
  onDeleteProjectTask: (blueprintRunId: string, expectedVersion?: number) => Promise<TaskMutationResult>;
  onLoadTaskRuns: (taskId: string) => Promise<RunSummary[]>;
  onReadDocumentContent: (target: {
    path?: string;
    id?: string;
    version?: number;
  }) => Promise<LibraryDocumentContentResponse | null>;
  onListDocumentRevisions: (documentId: string) => Promise<LibraryDocumentRevisionRecord[]>;
  onUpsertDocument: (body: UpsertLibraryDocumentRequest) => Promise<DocumentMutationResult>;
  onDeleteDocument: (target: {
    id?: string;
    path?: string;
    expectedVersion?: number;
    expectedEtag?: string;
  }) => Promise<DocumentMutationResult>;
  onRollbackDocument: (
    documentId: string,
    body: RollbackLibraryDocumentRequest,
  ) => Promise<DocumentMutationResult>;
  onPromoteFactoryPr: (
    body: PromoteFactoryPrRequest,
  ) => Promise<PromoteFactoryPrResponse | null>;
  onNewFactory?: () => void;
  renderWorkerInspector: (props: {
    targetId: string;
    initialTab: WorkerInspectorTab;
    onTabChange: (tab: WorkerInspectorTab) => void;
    onClose: () => void;
  }) => ReactNode;
}) {
  const isWideScreen = useMediaQuery(WIDE_SCREEN);
  const { factory: workspace, messages, runs, blueprintRuns: tasks, gates } = detail;
  const {
    canMessage,
    canManageFactory,
    canManageTasks,
    canManageRuns,
    canManageLibrary,
    canApproveGate,
    canCreateFactory,
  } = permissions;
  const [layout, setLayout] = useState<MultiplexerLayoutState>(() =>
    loadMultiplexerLayout(workspace.id),
  );
  const { width: multiplexerWidth, paneTree, focusedPaneId } = layout;
  const [inspectorTabs, setInspectorTabs] = useState<Record<string, WorkerInspectorTab>>({});
  const [isMultiplexerOpen, setIsMultiplexerOpen] = useState(false);
  const [addMenuPaneId, setAddMenuPaneId] = useState<string | null>(null);
  const [tabDrag, setTabDrag] = useState<TabDragState | null>(null);
  const [taskViewMode, setTaskViewMode] = useState<TaskBoardViewMode>("list");
  const [isExpanded, setIsExpanded] = useState(false);
  const [targetKey, setTargetKey] = useState<string | undefined>(MANAGER_TARGET_KEY);
  const [containerWidth, setContainerWidth] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const addMenuRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const tabDragRef = useRef<TabDragState | null>(null);
  const suppressTabClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const panes = useMemo(() => listPanes(paneTree), [paneTree]);
  const focusedPane = useMemo(
    () =>
      (focusedPaneId ? findPane(paneTree, focusedPaneId) : null) ??
      panes[0] ??
      null,
    [focusedPaneId, paneTree, panes],
  );
  const activeTile = useMemo(() => {
    if (!focusedPane) return null;
    return (
      focusedPane.tabs.find((tile) => tile.id === focusedPane.activeTabId) ??
      focusedPane.tabs[0] ??
      null
    );
  }, [focusedPane]);
  const inspectedId = activeTile?.kind === "inspector" ? (activeTile.targetId ?? null) : null;
  const inspectedTab: WorkerInspectorTab = inspectedId
    ? (inspectorTabs[inspectedId] ?? "transcript")
    : "transcript";
  const waitingGates = useMemo(
    () => gates.filter((gate) => !answering.has(gate.id)),
    [gates, answering],
  );
  const openQuestions = useMemo(
    () => (detail.questions ?? []).filter((question) => question.status === "open"),
    [detail.questions],
  );
  const pendingAnswersCount = gates.length - waitingGates.length;

  const { isBehind, jumpToLatest, onScroll } = useFollowOutput(
    scrollRef,
    messages,
    pendingMessages,
    isCoordinatorWorking,
    waitingGates.length,
  );

  const getTargetTitle = useCallback(
    (targetId: string | undefined) => {
      if (!targetId) return undefined;
      const req = workspaceRequests.find(
        (item) => item.id === targetId || item.runIds.includes(targetId),
      );
      if (req) return req.title;
      const run = runs.find((r) => r.id === targetId);
      if (run) return run.title ?? run.workerName;
      const task = tasks.find((t) => t.id === targetId);
      return task?.prompt;
    },
    [workspaceRequests, runs, tasks],
  );

  const addTile = useCallback((kind: BasePanelKind, paneId?: string | null) => {
    setLayout((prev) =>
      addTileToPane(prev, { id: kind, kind }, paneId ?? prev.focusedPaneId),
    );
    setAddMenuPaneId(null);
    setIsMultiplexerOpen(true);
    if (kind === "runs" || kind === "settings") setIsExpanded(false);
  }, []);

  const activateTile = useCallback((paneId: string, tileId: string) => {
    const tile = findTile(layoutRef.current.paneTree, tileId);
    setLayout((prev) => activateTabInPane(prev, paneId, tileId));
    setIsMultiplexerOpen(true);
    if (!tile || !panelSupportsExpand(tile.kind)) setIsExpanded(false);
  }, []);

  const closeTile = useCallback((paneId: string, tileId: string) => {
    setLayout((prev) => closeTabInPane(prev, paneId, tileId));
    setIsExpanded(false);
  }, []);

  const moveTabBy = useCallback((paneId: string, tileId: string, delta: number) => {
    setLayout((prev) => {
      if (!prev.paneTree) return prev;
      const pane = findPane(prev.paneTree, paneId);
      if (!pane) return prev;
      const from = pane.tabs.findIndex((tile) => tile.id === tileId);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= pane.tabs.length) return prev;
      return reorderPaneTabs(prev, paneId, tileId, to);
    });
  }, []);

  const focusPane = useCallback((paneId: string) => {
    setLayout((prev) => focusPaneInLayout(prev, paneId));
  }, []);

  const handleSplitRatioChange = useCallback((splitId: string, ratio: number) => {
    setLayout((prev) =>
      prev.paneTree
        ? { ...prev, paneTree: updateSplitRatio(prev.paneTree, splitId, ratio) }
        : prev,
    );
  }, []);

  const openInspector = useCallback((id: string, tab: WorkerInspectorTab = "transcript") => {
    const tileId = `${INSPECTOR_PREFIX}${id}`;
    setInspectorTabs((prev) => ({ ...prev, [id]: tab }));
    setLayout((prev) => {
      const existing = findPaneByTile(prev.paneTree, tileId);
      if (existing) return activateTabInPane(prev, existing.id, tileId);
      const targetPaneId =
        prev.focusedPaneId && findPane(prev.paneTree, prev.focusedPaneId)
          ? prev.focusedPaneId
          : null;
      return addTileToPane(
        prev,
        { id: tileId, kind: "inspector", targetId: id },
        targetPaneId,
      );
    });
    setIsMultiplexerOpen(true);
  }, []);

  const reorderTabLive = useCallback(
    (sourcePaneId: string, tileId: string, pointerX: number) => {
      const root = rootRef.current;
      if (!root) return;
      const list = Array.from(
        root.querySelectorAll<HTMLElement>("[data-pane-tablist]"),
      ).find((element) => element.dataset.paneTablist === sourcePaneId);
      if (!list) return;
      const tabElements = Array.from(
        list.querySelectorAll<HTMLElement>("[data-tab-tile-id]"),
      );
      const others = tabElements.filter(
        (element) => element.dataset.tabTileId !== tileId,
      );
      let targetIndex = others.length;
      for (let index = 0; index < others.length; index += 1) {
        const rect = others[index]!.getBoundingClientRect();
        if (pointerX < rect.left + rect.width / 2) {
          targetIndex = index;
          break;
        }
      }
      setLayout((prev) => reorderPaneTabs(prev, sourcePaneId, tileId, targetIndex));
    },
    [],
  );

  const beginTabDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    sourcePaneId: string,
    tileId: string,
  ) => {
    if (event.button !== 0) return;
    if (dragCleanupRef.current) dragCleanupRef.current();
    const startX = event.clientX;
    const startY = event.clientY;
    const tabElement = event.currentTarget.closest<HTMLElement>("[data-tab-tile-id]");
    const rect =
      tabElement?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect();
    const grabOffsetX = startX - rect.left;
    const grabOffsetY = startY - rect.top;
    const sourcePane = findPane(layoutRef.current.paneTree, sourcePaneId);
    const sourceIndex = sourcePane?.tabs.findIndex((tile) => tile.id === tileId) ?? 0;
    let started = false;
    let active = true;

    const finishDragMode = (x: number, y: number) => {
      started = true;
      suppressTabClickRef.current = true;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "grabbing";
      const next: TabDragState = {
        tileId,
        sourcePaneId,
        x,
        y,
        grabOffsetX,
        grabOffsetY,
        width: rect.width,
        height: rect.height,
        overTabBar: { paneId: sourcePaneId, index: Math.max(0, sourceIndex) },
        dropTarget: null,
      };
      tabDragRef.current = next;
      setTabDrag(next);
    };
    const holdTimer = window.setTimeout(() => {
      if (!active || started) return;
      setAddMenuPaneId(null);
      finishDragMode(startX, startY);
    }, 220);

    const finish = (cancelled: boolean) => {
      if (!active) return;
      active = false;
      window.clearTimeout(holdTimer);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      const current = tabDragRef.current;
      tabDragRef.current = null;
      dragCleanupRef.current = null;
      setTabDrag(null);
      if (started) {
        if (!cancelled) {
          if (current?.dropTarget) {
            const target = current.dropTarget;
            setLayout((prev) =>
              dropTileOnPane(prev, tileId, target.paneId, target.zone),
            );
          } else if (
            current?.overTabBar &&
            current.overTabBar.paneId !== sourcePaneId
          ) {
            const tabBarTarget = current.overTabBar;
            setLayout((prev) =>
              moveTileIntoTabBar(
                prev,
                tileId,
                tabBarTarget.paneId,
                tabBarTarget.index,
              ),
            );
          }
        }
        window.setTimeout(() => {
          suppressTabClickRef.current = false;
        }, 0);
      }
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!started) {
        if (Math.hypot(dx, dy) < 6) return;
        window.clearTimeout(holdTimer);
        setAddMenuPaneId(null);
        finishDragMode(moveEvent.clientX, moveEvent.clientY);
      }
      moveEvent.preventDefault();
      const x = moveEvent.clientX;
      const y = moveEvent.clientY;
      const root = rootRef.current;
      let overTabBar: TabDragState["overTabBar"] = null;
      if (root) {
        const bars = Array.from(
          root.querySelectorAll<HTMLElement>("[data-pane-tabbar]"),
        );
        for (const bar of bars) {
          const barPaneId = bar.dataset.paneTabbar;
          if (!barPaneId) continue;
          const barRect = bar.getBoundingClientRect();
          if (
            y < barRect.top - 10 ||
            y > barRect.bottom + 8 ||
            x < barRect.left ||
            x > barRect.right
          ) {
            continue;
          }
          const list = bar.querySelector<HTMLElement>("[data-pane-tablist]");
          let index = 0;
          if (list) {
            const tabs = Array.from(
              list.querySelectorAll<HTMLElement>("[data-tab-tile-id]"),
            ).filter(
              (element) =>
                !(barPaneId === sourcePaneId && element.dataset.tabTileId === tileId),
            );
            index = tabs.length;
            for (let i = 0; i < tabs.length; i += 1) {
              const tabRect = tabs[i]!.getBoundingClientRect();
              if (x < tabRect.left + tabRect.width / 2) {
                index = i;
                break;
              }
            }
          }
          overTabBar = { paneId: barPaneId, index };
          break;
        }
      }
      if (overTabBar?.paneId === sourcePaneId) {
        reorderTabLive(sourcePaneId, tileId, x);
      }

      let dropTarget: TabDragState["dropTarget"] = null;
      if (!overTabBar) {
        const element = document.elementFromPoint(x, y);
        const paneBody = element?.closest<HTMLElement>("[data-pane-body]");
        if (paneBody?.dataset.paneBody) {
          const targetPaneId = paneBody.dataset.paneBody;
          const bodyRect = paneBody.getBoundingClientRect();
          const fx = (x - bodyRect.left) / bodyRect.width;
          const fy = (y - bodyRect.top) / bodyRect.height;
          const edge = 0.3;
          let zone: DropZone = "center";
          if (fx < edge) zone = "left";
          else if (fx > 1 - edge) zone = "right";
          else if (fy < edge) zone = "top";
          else if (fy > 1 - edge) zone = "bottom";
          const state = layoutRef.current;
          const draggingPane = findPane(state.paneTree, sourcePaneId);
          const targetPane = findPane(state.paneTree, targetPaneId);
          if (
            draggingPane &&
            targetPane &&
            canDropTileOnPane(draggingPane, targetPane, tileId, zone)
          ) {
            dropTarget = { paneId: targetPaneId, zone };
          }
        }
      }
      const next: TabDragState = {
        tileId,
        sourcePaneId,
        x,
        y,
        grabOffsetX,
        grabOffsetY,
        width: rect.width,
        height: rect.height,
        overTabBar,
        dropTarget,
      };
      tabDragRef.current = next;
      setTabDrag(next);
    };
    const onPointerUp = () => finish(false);
    const onPointerCancel = () => finish(true);
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      finish(true);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onKeyDown, true);
    dragCleanupRef.current = () => finish(true);
  };

  useEffect(() => {
    return () => dragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    browserStorage.set(
      multiplexerStorageKey(workspace.id),
      JSON.stringify({
        version: 2,
        focusedPaneId: layout.focusedPaneId,
        paneTree: layout.paneTree ? serializePersistedNode(layout.paneTree) : null,
        width: layout.width,
      }),
    );
  }, [layout, workspace.id]);

  useEffect(() => {
    if (!addMenuPaneId) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!addMenuRef.current?.contains(event.target as Node)) setAddMenuPaneId(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddMenuPaneId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [addMenuPaneId]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const update = () => setContainerWidth(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const maxMultiplexerWidth =
    containerWidth > 0
      ? Math.max(
          MULTIPLEXER_MIN_WIDTH,
          Math.min(MULTIPLEXER_MAX_WIDTH, containerWidth - MIN_CHAT_WIDTH),
        )
      : MULTIPLEXER_MAX_WIDTH;

  useEffect(() => {
    setLayout((prev) =>
      prev.width > maxMultiplexerWidth ? { ...prev, width: maxMultiplexerWidth } : prev,
    );
  }, [maxMultiplexerWidth]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (addMenuPaneId) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      if (activeTile?.kind === "inspector" && focusedPane) {
        closeTile(focusedPane.id, activeTile.id);
      } else if (isExpanded) {
        setIsExpanded(false);
      } else if (!isWideScreen && isMultiplexerOpen) {
        setIsMultiplexerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTile,
    addMenuPaneId,
    closeTile,
    focusedPane,
    isExpanded,
    isMultiplexerOpen,
    isWideScreen,
  ]);

  const questionLabel = useCallback(
    (question: UserQuestionRecord) => {
      const run = question.runId ? runs.find((candidate) => candidate.id === question.runId) : undefined;
      if (run?.stageName) return stageLabel(run.stageName);
      if (run?.title) return run.title;
      if (run?.workerName) return run.workerName;
      const task = question.blueprintRunId ? tasks.find((candidate) => candidate.id === question.blueprintRunId) : undefined;
      return task?.prompt ?? "Factory Manager";
    },
    [runs, tasks],
  );

  const gateLabel = useCallback(
    (gate: GateRecord) => {
      const task = tasks.find((t) => t.id === gate.blueprintRunId);
      const taskTitle = task?.prompt
        ? task.prompt.length > 42
          ? `${task.prompt.slice(0, 42)}…`
          : task.prompt
        : gate.blueprintRunId;
      return `${taskTitle} › ${stageLabel(gate.stageName)}`;
    },
    [tasks],
  );

  const tileMeta = useCallback(
    (tile: MultiplexerTile): { label: string; icon: typeof Kanban; count?: number; title?: string } => {
      switch (tile.kind) {
        case "runs":
          return { label: "Runs", icon: Layers, count: workspaceRequests.length };
        case "tasks":
          return { label: "Tasks", icon: Kanban, count: projectTasks.length };
        case "library":
          return { label: "Library", icon: BookOpen, count: documents.length };
        case "schedules":
          return { label: "Schedules", icon: CalendarClock };
        case "settings":
          return { label: "Settings", icon: SlidersHorizontal };
        case "inspector": {
          const title = getTargetTitle(tile.targetId) ?? tile.targetId ?? "Worker";
          return { label: title, icon: MessageSquare, title: `Worker: ${title}` };
        }
      }
    },
    [documents.length, getTargetTitle, projectTasks.length, workspaceRequests.length],
  );

  // Keep the Factory Manager as the default composer target even while child Blueprint gates wait for approval.
  const composerTargets: ComposerTarget[] = useMemo(() => {
    if (waitingGates.length === 0 || !canApproveGate) return [];
    return [
      {
        key: MANAGER_TARGET_KEY,
        label: `Factory Manager (${workspace.name})`,
        placeholder: `Message Factory Manager privately...`,
      },
      ...waitingGates.map((gate) => ({
        key: gate.id,
        label: `Revise: ${gateLabel(gate)}`,
        placeholder: `Say what to change in ${gateLabel(gate)}`,
      })),
    ];
  }, [waitingGates, canApproveGate, workspace.name, gateLabel]);

  const effectiveTargetKey =
    composerTargets.length === 0
      ? undefined
      : composerTargets.some((t) => t.key === targetKey)
        ? targetKey
        : MANAGER_TARGET_KEY;

  const isArchived = workspace.status === "archived";
  const isPaused = workspace.status === "paused";

  const handleStopItem = (item: RequestItem) => {
    if (item.blueprintRunId) {
      void onStopTask(item.blueprintRunId);
    } else {
      void onStopRun(item.id);
    }
  };

  const composerNode = (() => {
    if (!canMessage) {
      const hasGatesOrQuestions = waitingGates.length > 0 || openQuestions.length > 0;
      return (
        <div className="space-y-2">
          {hasGatesOrQuestions && (
            <div className="max-h-[45dvh] space-y-4 overflow-y-auto rounded-md border border-signal bg-signal-surface px-4 py-3.5">
              {waitingGates.length > 0 &&
                (canApproveGate ? (
                  <ApprovalList
                    alwaysShowLabels
                    approvals={waitingGates.map((gate) => {
                      const target = gate.blueprintRunId || gate.runId;
                      return {
                        gate,
                        label: gateLabel(gate),
                        areChangesShown: inspectedId === target && inspectedTab === "changes",
                      };
                    })}
                    canAskForChanges={false}
                    onApprove={(gate) => void onAnswerGate(gate, { answer: "approved" })}
                    onAskForChanges={() => {}}
                    onToggleChanges={(gate) => {
                      const target = gate.blueprintRunId || gate.runId;
                      const alreadyShowing =
                        activeTile?.kind === "inspector" &&
                        activeTile.targetId === target &&
                        inspectedTab === "changes";
                      if (alreadyShowing) {
                        const tileId = `${INSPECTOR_PREFIX}${target}`;
                        const owner = findPaneByTile(paneTree, tileId);
                        if (owner) closeTile(owner.id, tileId);
                      } else {
                        openInspector(target, "changes");
                      }
                    }}
                  />
                ) : (
                  waitingGates.map((gate) => (
                    <div key={gate.id}>
                      <h3 className="mb-1 font-mono text-xs font-semibold text-signal-text">
                        {gateLabel(gate)}
                      </h3>
                      <Markdown text={gate.prompt} />
                    </div>
                  ))
                ))}
              {openQuestions.map((question) => (
                <div key={question.id} className="space-y-2">
                  <h3 className="font-mono text-xs font-semibold text-signal-text">
                    {questionLabel(question)}
                  </h3>
                  {question.questions.map((item, index) => (
                    <div key={`${question.id}-${index}`}>
                      {item.header && (
                        <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                          {item.header}
                        </p>
                      )}
                      <Markdown text={item.question} />
                      <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
                        {item.options.map((option) => (
                          <li key={option.label}>- {option.label}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          <p className="rounded-md border border-border bg-card px-3.5 py-2.5 font-mono text-xs text-muted-foreground">
            {canApproveGate
              ? "Your account has read-only access to this factory and can answer approval gates."
              : "Your account has read-only access to this factory."}
          </p>
        </div>
      );
    }

    const approvalBar =
      waitingGates.length > 0 || openQuestions.length > 0 ? (
        <>
          <QuestionList
            questions={openQuestions}
            answering={answeringQuestions}
            labelFor={questionLabel}
            onAnswer={(question, answers) =>
              onAnswerQuestion ? onAnswerQuestion(question, answers) : Promise.resolve(false)
            }
          />
          {waitingGates.length > 0 && (
            <ApprovalList
              alwaysShowLabels
              approvals={waitingGates.map((gate) => {
                const target = gate.blueprintRunId || gate.runId;
                return {
                  gate,
                  label: gateLabel(gate),
                  areChangesShown: inspectedId === target && inspectedTab === "changes",
                };
              })}
              note={
                waitingGates.length > 1
                  ? `${waitingGates.length} approvals waiting across this factory. Factory Manager chat stays open below.`
                  : "Factory Manager chat stays open while this Blueprint gate waits for your decision."
              }
              canApprove={canApproveGate}
              canAskForChanges={canApproveGate}
              readOnlyNote={
                canApproveGate
                  ? undefined
                  : "Your account can message the Factory Manager but cannot approve human gates."
              }
              onApprove={(gate) => void onAnswerGate(gate, { answer: "approved" })}
              onAskForChanges={(gate) => {
                setTargetKey(gate.id);
                inputRef.current?.focus();
              }}
              onToggleChanges={(gate) => {
                const target = gate.blueprintRunId || gate.runId;
                const alreadyShowing =
                  activeTile?.kind === "inspector" &&
                  activeTile.targetId === target &&
                  inspectedTab === "changes";
                if (alreadyShowing) {
                  const tileId = `${INSPECTOR_PREFIX}${target}`;
                  const owner = findPaneByTile(paneTree, tileId);
                  if (owner) closeTile(owner.id, tileId);
                } else {
                  openInspector(target, "changes");
                }
              }}
            />
          )}
        </>
      ) : undefined;

    return (
      <Composer
        chatId={`manager:${workspace.id}`}
        inputRef={inputRef}
        targets={composerTargets}
        targetKey={effectiveTargetKey}
        onTargetChange={setTargetKey}
        placeholder={
          isArchived
            ? "This factory is archived"
            : isPaused
              ? "Queue a message for when this factory resumes..."
              : `Message Factory Manager privately...`
        }
        disabled={isArchived}
        approval={approvalBar}
        hint={
          pendingAnswersCount > 0
            ? `Sending ${pendingAnswersCount} approval response${pendingAnswersCount === 1 ? "" : "s"}...`
            : isPaused
              ? "Factory is paused. Messages are saved and queued until resumed."
              : undefined
        }
        onSend={async (text, chosenTarget) => {
          if (chosenTarget && chosenTarget !== MANAGER_TARGET_KEY) {
            const gate = waitingGates.find((g) => g.id === chosenTarget);
            if (gate) {
              const ok = await onAnswerGate(gate, { answer: "revise", note: text });
              if (ok) setTargetKey(MANAGER_TARGET_KEY);
              return ok;
            }
          }
          return onSendMessage(text);
        }}
      />
    );
  })();

  const paneCount = useMemo(() => listPanes(paneTree).length, [paneTree]);

  const renderTileContent = (tile: MultiplexerTile, paneId: string) => {
    if (tile.kind === "inspector" && tile.targetId) {
      return (
        <WorkerInspectorDrawer
          targetId={tile.targetId}
          title={getTargetTitle(tile.targetId)}
          isExpanded={isExpanded}
          onToggleExpand={() => setIsExpanded((value) => !value)}
          onBack={() => {
            closeTile(paneId, tile.id);
            addTile("runs", paneId);
          }}
          onClose={() => {
            closeTile(paneId, tile.id);
            setIsMultiplexerOpen(false);
          }}
        >
          {renderWorkerInspector({
            targetId: tile.targetId,
            initialTab: inspectorTabs[tile.targetId] ?? "transcript",
            onTabChange: (nextTab) =>
              setInspectorTabs((prev) => ({
                ...prev,
                [tile.targetId!]: nextTab,
              })),
            onClose: () => {
              closeTile(paneId, tile.id);
              setIsMultiplexerOpen(false);
            },
          })}
        </WorkerInspectorDrawer>
      );
    }
    if (tile.kind === "schedules") {
      return (
        <WorkspaceSchedulesPanel
          factoryId={workspace.id}
          isSampleMode={isSampleMode}
          canWrite={canManageRuns}
          repos={workspace.repos}
        />
      );
    }
    if (tile.kind === "settings") {
      return (
        <WorkspaceSettingsPanel
          workspace={workspace}
          factory={factory}
          effectiveFactory={detail.effectiveFactory}
          canWrite={canManageFactory}
          factoryRole={factoryRole}
          managerContext={detail.managerContext}
          accessHref={accessHref}
          onUpdateManagerContext={onUpdateManagerContext}
          onSave={onUpdateWorkspace}
          onPromoteFactoryPr={onPromoteFactoryPr}
        />
      );
    }
    if (tile.kind === "runs") {
      return (
        <WorkspaceRunsPanel
          items={workspaceRequests}
          inspectedId={inspectedId}
          isSampleMode={isSampleMode}
          canWrite={canManageRuns}
          onInspect={(id) => openInspector(id, "transcript")}
          onStop={handleStopItem}
        />
      );
    }
    if (tile.kind === "tasks") {
      return (
        <WorkspaceTasksPanel
          tasks={projectTasks}
          workspaceRequests={workspaceRequests}
          runs={runs}
          blueprintTasks={tasks}
          gates={waitingGates}
          inspectedId={inspectedId}
          canWrite={canManageTasks}
          canApproveGate={canApproveGate}
          canStopRuns={canManageRuns}
          viewMode={taskViewMode}
          onViewModeChange={setTaskViewMode}
          onCreateTask={onCreateProjectTask}
          onUpdateTask={onUpdateProjectTask}
          onDeleteTask={onDeleteProjectTask}
          onLoadTaskRuns={onLoadTaskRuns}
          onInspect={(id) => openInspector(id, "transcript")}
          onApproveGate={(gate) => onAnswerGate(gate, { answer: "approved" })}
          onStopRun={onStopRun}
          onStopTask={onStopTask}
        />
      );
    }
    if (tile.kind === "library") {
      return (
        <WorkspaceLibraryPanel
          factoryId={workspace.id}
          documents={documents}
          documentsRevision={documentsRevision}
          isSampleMode={isSampleMode}
          canWrite={canManageLibrary}
          onReadContent={onReadDocumentContent}
          onListRevisions={onListDocumentRevisions}
          onUpsertDocument={onUpsertDocument}
          onDeleteDocument={onDeleteDocument}
          onRollbackDocument={onRollbackDocument}
        />
      );
    }
    return null;
  };

  const renderPaneNode = (node: MultiplexerNode): ReactNode => {
    if (node.kind === "pane") {
      const pane = node;
      const paneIndex = panes.findIndex((item) => item.id === pane.id);
      const isFocused = focusedPane?.id === pane.id;
      const paneActiveTile =
        pane.tabs.find((tile) => tile.id === pane.activeTabId) ?? pane.tabs[0] ?? null;
      const dragSourcePane = tabDrag ? findPane(paneTree, tabDrag.sourcePaneId) : null;
      const dropZones =
        tabDrag && dragSourcePane
          ? (Object.keys(DROP_ZONE_CLASSES) as DropZone[]).filter((zone) =>
              canDropTileOnPane(dragSourcePane, pane, tabDrag.tileId, zone),
            )
          : [];
      return (
        <div
          key={pane.id}
          data-pane-id={pane.id}
          onPointerDown={() => focusPane(pane.id)}
          className={cn(
            "relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
            paneCount > 1 && isFocused && "ring-1 ring-inset ring-signal/50",
          )}
        >
          <div
            data-pane-tabbar={pane.id}
            className={cn(
              "flex h-10 shrink-0 items-center gap-1 border-b border-border px-1.5 transition-colors",
              tabDrag?.overTabBar?.paneId === pane.id && "bg-signal-surface/25",
            )}
          >
            <div
              data-pane-tablist={pane.id}
              role="tablist"
              aria-label={
                paneCount > 1 ? `Pane ${paneIndex + 1} tabs` : "Factory panels"
              }
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
              {pane.tabs.map((tile) => {
                const meta = tileMeta(tile);
                const Icon = meta.icon;
                const active = tile.id === pane.activeTabId;
                return (
                  <div
                    key={tile.id}
                    data-tab-tile-id={tile.id}
                    data-tile-id={tile.id}
                    className={cn(
                      "flex shrink-0 select-none items-center rounded-md border transition-colors",
                      active
                        ? "border-foreground bg-card font-semibold text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                      tabDrag?.tileId === tile.id && "opacity-35",
                    )}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      title={meta.title ?? meta.label}
                      onPointerDown={(event) => beginTabDrag(event, pane.id, tile.id)}
                      onClick={() => {
                        if (suppressTabClickRef.current) return;
                        activateTile(pane.id, tile.id);
                      }}
                      onKeyDown={(event) => {
                        if (!event.altKey) return;
                        if (event.key === "ArrowLeft") {
                          event.preventDefault();
                          moveTabBy(pane.id, tile.id, -1);
                        } else if (event.key === "ArrowRight") {
                          event.preventDefault();
                          moveTabBy(pane.id, tile.id, 1);
                        }
                      }}
                      className="inline-flex cursor-grab touch-none items-center gap-1.5 rounded-md px-2 py-1 font-mono text-xs outline-none active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-signal"
                    >
                      <Icon className="size-3.5" aria-hidden />
                      <span className="max-w-[9rem] truncate">{meta.label}</span>
                      {meta.count !== undefined && meta.count > 0 && (
                        <span className="text-[10px] font-normal text-muted-foreground tabular-nums">
                          {meta.count}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={`Close ${meta.label} tab`}
                      title={`Close ${meta.label}`}
                      onClick={() => closeTile(pane.id, tile.id)}
                      className="mr-1 inline-flex size-4 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </div>
                );
              })}
            </div>

            <div
              ref={addMenuPaneId === pane.id ? addMenuRef : undefined}
              className="relative shrink-0"
            >
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-7 text-muted-foreground"
                aria-label="Add panel"
                title="Add panel"
                aria-haspopup="menu"
                aria-expanded={addMenuPaneId === pane.id}
                onClick={() =>
                  setAddMenuPaneId((current) => (current === pane.id ? null : pane.id))
                }
              >
                <Plus />
              </Button>
              {addMenuPaneId === pane.id && (
                <div
                  role="menu"
                  aria-label="Add panel"
                  className="absolute top-full right-0 z-40 mt-1 w-44 rounded-md border border-border bg-popover p-1 shadow-md"
                >
                  {BASE_PANELS.map(({ kind, label, icon: Icon }) => {
                    const open = Boolean(findPaneByTile(paneTree, kind));
                    return (
                      <button
                        key={kind}
                        type="button"
                        role="menuitem"
                        aria-label={label}
                        onClick={() => addTile(kind, pane.id)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs text-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal"
                      >
                        <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                        <span className="flex-1">{label}</span>
                        {open && <Check className="size-3.5 text-status-ok" aria-hidden />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {isFocused && paneActiveTile && panelSupportsExpand(paneActiveTile.kind) && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="hidden size-7 shrink-0 text-muted-foreground lg:inline-flex"
                aria-label={isExpanded ? "Restore split view" : "Expand panel"}
                title={isExpanded ? "Restore split view" : "Expand panel"}
                onClick={() => setIsExpanded((value) => !value)}
              >
                {isExpanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </Button>
            )}
          </div>

          <div
            data-pane-body={pane.id}
            className="relative min-h-0 flex-1 overflow-hidden"
          >
            {paneActiveTile ? (
              <section
                role="tabpanel"
                aria-label={PANEL_ARIA_LABELS[paneActiveTile.kind]}
                className="h-full min-h-0 overflow-y-auto"
              >
                {renderTileContent(paneActiveTile, pane.id)}
              </section>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
                <p>No panels open.</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setAddMenuPaneId(pane.id)}
                >
                  <Plus className="size-3.5" aria-hidden />
                  Add a panel
                </Button>
              </div>
            )}
            {tabDrag && dropZones.length > 0 && (
              <div className="pointer-events-none absolute inset-0 z-30">
                {dropZones.map((zone) => {
                  const active =
                    tabDrag.dropTarget?.paneId === pane.id &&
                    tabDrag.dropTarget.zone === zone;
                  return (
                    <div
                      key={zone}
                      data-drop-zone={zone}
                      data-active={active ? "true" : undefined}
                      className={cn(
                        "absolute flex items-center justify-center rounded-md border font-mono text-[10px] tracking-wider uppercase transition-colors",
                        DROP_ZONE_CLASSES[zone],
                        active
                          ? "border-2 border-signal bg-signal/20 text-foreground"
                          : "border-dashed border-border/70 bg-background/10 text-transparent",
                      )}
                    >
                      {active ? DROP_ZONE_LABELS[zone] : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      );
    }
    const isRow = node.direction === "row";
    return (
      <div
        key={node.id}
        className={cn(
          "flex min-h-0 min-w-0 flex-1 overflow-hidden",
          isRow ? "flex-row" : "flex-col",
        )}
      >
        <div
          style={{ flexGrow: node.ratio, flexBasis: 0 }}
          className="flex min-h-0 min-w-0 overflow-hidden"
        >
          {renderPaneNode(node.first)}
        </div>
        <SplitDivider
          direction={node.direction}
          ratio={node.ratio}
          onRatioChange={(ratio) => handleSplitRatioChange(node.id, ratio)}
        />
        <div
          style={{ flexGrow: 1 - node.ratio, flexBasis: 0 }}
          className="flex min-h-0 min-w-0 overflow-hidden"
        >
          {renderPaneNode(node.second)}
        </div>
      </div>
    );
  };

  const isFullWidthPanel = isExpanded && activeTile !== null && panelSupportsExpand(activeTile.kind);

  return (
    <div
      ref={rootRef}
      className="relative flex h-full min-w-0 flex-1 bg-background text-sm leading-relaxed text-foreground"
    >
      <section
        aria-label="Factory Manager"
        className={cn(
          "@container flex min-w-0 flex-1 flex-col",
          isMultiplexerOpen && "max-lg:invisible",
          isExpanded && "lg:hidden",
        )}
      >
        <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-border bg-background px-2 sm:gap-2 sm:px-3 lg:hidden">
          <Button asChild size="icon" variant="ghost" className="text-foreground">
            <Link href={HOME_ROUTE} aria-label="All runs">
              <ArrowLeft />
            </Link>
          </Button>
          <div className="ml-auto flex items-center gap-0.5">
            {canCreateFactory && onNewFactory && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="text-muted-foreground"
                aria-label="New factory"
                title="New factory"
                onClick={onNewFactory}
              >
                <Plus />
              </Button>
            )}
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="text-muted-foreground"
              aria-label="Open panels"
              title="Open panels"
              onClick={() => setIsMultiplexerOpen(true)}
            >
              <PanelRightOpen />
            </Button>
            <ThemeToggle />
          </div>
        </header>

        {/* Repo pills (0..N repos) + optional goal + SSE indicator */}
        <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border bg-muted/40 px-3 py-1.5 font-mono text-[11px]">
          {headerStart && <div className="hidden lg:flex">{headerStart}</div>}
          <nav aria-label="Factory breadcrumb" className="flex min-w-0 items-center gap-1 truncate">
            {organizationName && (
              <>
                <span className="truncate text-muted-foreground">{organizationName}</span>
                <span className="text-muted-foreground">/</span>
              </>
            )}
            {teamName && (
              <>
                <span className="truncate text-muted-foreground">{teamName}</span>
                <span className="text-muted-foreground">/</span>
              </>
            )}
            <span className="inline-flex items-center gap-1 truncate font-semibold text-foreground">
              {workspace.kind === "personal" ? (
                <Lock className="size-3 shrink-0 text-signal-text" aria-hidden />
              ) : (
                <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              )}
              {workspace.name}
            </span>
            <span
              className={cn(
                "ml-1 shrink-0 rounded-sm border px-1 py-0.5 text-[9px] tracking-wider uppercase",
                workspace.kind === "personal"
                  ? "border-signal/40 text-signal-text"
                  : "border-border text-muted-foreground",
              )}
            >
              {workspace.kind === "personal" ? "Personal" : "Shared"}
            </span>
            {factoryRole && (
              <span className="shrink-0 rounded-sm border border-border px-1 py-0.5 text-[9px] tracking-wider text-muted-foreground uppercase">
                {factoryRole}
              </span>
            )}
            {detail.effectiveFactory && (
              <span
                data-testid="manager-effective-factory"
                title={detail.effectiveFactory.reason}
                className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-sm border border-border px-1 py-0.5 text-[10px] text-muted-foreground"
              >
                <span className="size-1.5 rounded-full bg-signal" aria-hidden />
                {detail.effectiveFactory.factoryName}
                <span className="text-muted-foreground/70">· {detail.effectiveFactory.source}</span>
              </span>
            )}
          </nav>
          {accessHref && workspace.kind !== "personal" && (
            <Link
              href={accessHref}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-signal hover:text-foreground"
            >
              <Users className="size-3" aria-hidden />
              Members
            </Link>
          )}
          {workspace.repos.length > 0 ? (
            <ul aria-label="Factory repositories" className="flex flex-wrap items-center gap-1.5">
              {workspace.repos.map((repo, idx) => (
                <li
                  key={`${formatFactoryRepoLabel(repo)}-${idx}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-foreground"
                >
                  <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="max-w-[16rem] truncate">{formatFactoryRepoLabel(repo)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-muted-foreground">
              <FolderGit2 className="size-3 shrink-0" aria-hidden />
              No repos · Docs / research factory
            </span>
          )}
          {workspace.goal && (
            <span
              className="hidden min-w-0 truncate text-muted-foreground md:inline"
              title={workspace.goal}
            >
              {workspace.goal}
            </span>
          )}
          {!isSampleMode && (
            <span
              className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[10px] tracking-wider text-muted-foreground uppercase"
              title={streamConnected ? "Live SSE connected" : "Reconnecting"}
            >
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  streamConnected ? "bg-status-ok" : "bg-status-warn",
                )}
              />
              {streamConnected ? "Live" : "Syncing"}
            </span>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-background px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
          <span data-testid="private-manager-context" className="inline-flex items-center gap-1.5 text-foreground">
            <Lock className="size-3 text-signal-text" aria-hidden />
            Factory Manager chat
            <span className="rounded-sm border border-signal/45 bg-signal-surface px-1 py-0.5 text-[9px] font-semibold tracking-wider text-signal-text uppercase">
              Private to you
            </span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span>Shared:</span>
            <span className="text-foreground">Tasks · Library · Repos · Runs</span>
          </span>
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            tabIndex={0}
            role="region"
            aria-label="Factory Manager messages"
            className="relative h-full overflow-y-auto outline-none focus-visible:ring-1 focus-visible:ring-signal focus-visible:ring-inset"
          >
            <WorkspaceMessageList
              workspace={workspace}
              messages={messages}
              pendingMessages={pendingMessages}
              runs={runs}
              tasks={tasks}
              gates={gates}
              inspectedId={inspectedId}
              isCoordinatorWorking={isCoordinatorWorking}
              canWrite={canMessage}
              onInspect={(id) => openInspector(id, "transcript")}
              onQuickPrompt={(prompt) => {
                void onSendMessage(prompt);
              }}
            />
          </div>
          {isBehind && (
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label="Jump to latest"
              title="Jump to latest"
              className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-card"
              onClick={jumpToLatest}
            >
              <ArrowDown />
            </Button>
          )}
        </div>

        <div className="mx-auto w-full max-w-[44rem] shrink-0 space-y-2 px-3 pt-1 pb-3 sm:px-4 sm:pb-4">
          {isStale && !error && (
            <p role="alert" className="font-mono text-xs text-muted-foreground">
              Can&apos;t reach the server, so this factory may be out of date. Trying again.
            </p>
          )}
          {error && (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
            >
              <span className="min-w-0 break-words">{error}</span>
              <button
                type="button"
                aria-label="Dismiss"
                onClick={onDismissError}
                className="mt-0.5 shrink-0 hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>
          )}
          {composerNode}
        </div>
      </section>

      {!isExpanded && (
        <ResizeHandle
          label="Resize panels"
          edge="left"
          width={multiplexerWidth}
          minWidth={MULTIPLEXER_MIN_WIDTH}
          maxWidth={maxMultiplexerWidth}
          onWidthChange={(width) => setLayout((prev) => ({ ...prev, width }))}
        />
      )}

      <aside
        ref={panelRef}
        tabIndex={-1}
        aria-label="Factory multiplexer panel"
        style={
          isWideScreen && !isFullWidthPanel ? { width: `${multiplexerWidth}px` } : undefined
        }
        className={cn(
          "absolute inset-0 z-20 flex min-w-0 flex-col bg-background outline-none lg:static lg:flex",
          !isMultiplexerOpen && "max-lg:hidden",
          isFullWidthPanel ? "lg:flex-1" : "lg:shrink-0",
        )}
      >
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {paneTree ? (
            renderPaneNode(paneTree)
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <p>No panels open.</p>
            </div>
          )}
        </div>
        <div className="flex shrink-0 gap-2 border-t border-border p-3 lg:hidden">
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            onClick={() => setIsMultiplexerOpen(false)}
          >
            Back to Factory Manager
          </Button>
        </div>
      </aside>
      {tabDrag &&
        (() => {
          const tile = findTile(paneTree, tabDrag.tileId);
          const meta = tile ? tileMeta(tile) : null;
          if (!meta) return null;
          const Icon = meta.icon;
          return (
            <div
              data-tab-drag-ghost
              className="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-md border border-foreground bg-card px-2 font-mono text-xs font-semibold text-foreground shadow-lg"
              style={{
                left: tabDrag.x - tabDrag.grabOffsetX,
                top: tabDrag.y - tabDrag.grabOffsetY,
                width: Math.max(tabDrag.width, 90),
                height: tabDrag.height,
              }}
            >
              <Icon className="size-3.5" aria-hidden />
              <span className="truncate">{meta.label}</span>
              {tabDrag.dropTarget && (
                <span className="ml-auto rounded-md bg-signal-surface px-1 text-[10px] font-semibold text-signal-text uppercase">
                  {tabDrag.dropTarget.zone}
                </span>
              )}
            </div>
          );
        })()}
    </div>
  );
}
