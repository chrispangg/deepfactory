import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api-client";
import {
  getSampleProjectDocumentContent,
  getSampleProjectDocumentRevisions,
  getSampleProjectDocuments,
  getSampleProjectTasks,
  getSampleTaskRuns,
  getSampleWorkspaceDetail,
} from "@/lib/sample-data";
import type {
  CreateTaskRequest,
  LibraryDocumentContentResponse,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  RunSummary,
  TaskRecord,
  PromoteFactoryPrRequest,
  PromoteFactoryPrResponse,
  RollbackLibraryDocumentRequest,
  UpdateTaskRequest,
  UpdateFactoryRequest,
  UpsertLibraryDocumentRequest,
  FactoryDetailResponse,
  FactoryMessageRecord,
  FactoryRecord,
} from "@/types/api";

const RELOAD_DELAY_MS = 200;
const RETRY_DELAY_MS = 3_000;
const WORKING_POLL_MS = 2_000;
const ACTIVE_RUN_POLL_MS = 4_000;
const REPLY_WAIT_TIMEOUT_MS = 90_000;

export interface PendingWorkspaceMessage {
  tempId: string;
  content: string;
  createdAt: string;
}

export interface TaskMutationResult {
  ok: boolean;
  task?: TaskRecord;
  conflict?: {
    currentVersion?: number;
    task?: TaskRecord;
  };
  error?: string;
}

export interface DocumentMutationResult {
  ok: boolean;
  document?: LibraryDocumentRecord;
  revision?: LibraryDocumentRevisionRecord;
  conflict?: {
    currentVersion?: number;
    currentEtag?: string;
    document?: LibraryDocumentRecord;
  };
  error?: string;
}

function mergeMessages(
  current: FactoryMessageRecord[],
  incoming: FactoryMessageRecord,
): FactoryMessageRecord[] {
  const index = current.findIndex((item) => item.id === incoming.id || item.seq === incoming.seq);
  const next =
    index >= 0
      ? current.map((item, i) => (i === index ? incoming : item))
      : [...current, incoming];
  return next.sort((a, b) => a.seq - b.seq);
}

function hasActiveLease(workspace: FactoryRecord | undefined): boolean {
  if (!workspace?.leaseOwner || !workspace.leaseExpiresAt) return false;
  const expiresAt = Date.parse(workspace.leaseExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "cancelling"]);
const ACTIVE_TASK_STATUSES = new Set(["queued", "running"]);

export function useFactoryManagerWorkspace(
  factoryId: string,
  isSampleMode: boolean,
  onWorkspaceMutated?: () => Promise<void>,
) {
  const [detail, setDetail] = useState<FactoryDetailResponse | null>(() =>
    isSampleMode ? getSampleWorkspaceDetail(factoryId) : null,
  );
  const [projectTasks, setProjectTasks] = useState<TaskRecord[]>(() =>
    isSampleMode ? getSampleProjectTasks(factoryId) : [],
  );
  const [documents, setDocuments] = useState<LibraryDocumentRecord[]>(() =>
    isSampleMode ? getSampleProjectDocuments(factoryId) : [],
  );
  const [documentsRevision, setDocumentsRevision] = useState(0);
  const [loadError, setLoadError] = useState<{ message: string; notFound: boolean } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [streamConnected, setStreamConnected] = useState(false);
  const [pendingMessages, setPendingMessages] = useState<PendingWorkspaceMessage[]>([]);
  const [waitingAfterSeq, setWaitingAfterSeq] = useState<number | null>(null);

  const detailRef = useRef(detail);
  detailRef.current = detail;
  const waitingAfterSeqRef = useRef(waitingAfterSeq);
  waitingAfterSeqRef.current = waitingAfterSeq;

  const loadRef = useRef<{ active: Promise<void> | null; again: boolean }>({
    active: null,
    again: false,
  });

  const reloadProjectTasks = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setProjectTasks(getSampleProjectTasks(factoryId));
      return;
    }
    try {
      const { tasks } = await api.listTasks(factoryId, { limit: 200 });
      setProjectTasks(tasks);
    } catch {
      // Non-fatal if workspace is transiently unreachable
    }
  }, [factoryId, isSampleMode]);

  const reloadDocuments = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setDocuments(getSampleProjectDocuments(factoryId));
      setDocumentsRevision((n) => n + 1);
      return;
    }
    try {
      const { documents: nextDocs } = await api.listLibraryDocuments(factoryId, { limit: 200 });
      setDocuments(nextDocs);
      setDocumentsRevision((n) => n + 1);
    } catch {
      // Non-fatal if workspace is transiently unreachable
    }
  }, [factoryId, isSampleMode]);

  const reload = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setDetail(getSampleWorkspaceDetail(factoryId));
      setProjectTasks(getSampleProjectTasks(factoryId));
      setDocuments(getSampleProjectDocuments(factoryId));
      return;
    }
    const state = loadRef.current;
    state.again = true;
    state.active ??= (async () => {
      while (state.again) {
        state.again = false;
        try {
          const [next, tasksRes, docsRes] = await Promise.all([
            api.getFactoryDetail(factoryId, { messagesLimit: 100 }),
            api.listTasks(factoryId, { limit: 200 }).catch(() => null),
            api.listLibraryDocuments(factoryId, { limit: 200 }).catch(() => null),
          ]);
          setDetail(next);
          if (tasksRes) setProjectTasks(tasksRes.tasks);
          if (docsRes) {
            setDocuments(docsRes.documents);
            setDocumentsRevision((n) => n + 1);
          }
          setLoadError(null);
          const waitingSeq = waitingAfterSeqRef.current;
          if (
            waitingSeq !== null &&
            next.messages.some((m) => m.role !== "user" && m.seq > waitingSeq)
          ) {
            setWaitingAfterSeq(null);
          }
          if (next.factory.status !== "active") {
            setWaitingAfterSeq(null);
          }
        } catch (err) {
          setLoadError({
            message: err instanceof Error ? err.message : String(err),
            notFound: err instanceof ApiError && err.status === 404,
          });
        }
      }
      state.active = null;
    })();
    await state.active;
  }, [factoryId, isSampleMode]);

  useEffect(() => {
    setDetail(isSampleMode ? getSampleWorkspaceDetail(factoryId) : null);
    setProjectTasks(isSampleMode ? getSampleProjectTasks(factoryId) : []);
    setDocuments(isSampleMode ? getSampleProjectDocuments(factoryId) : []);
    setDocumentsRevision(0);
    setLoadError(null);
    setActionError(null);
    setPendingMessages([]);
    setWaitingAfterSeq(null);
    void reload();
  }, [factoryId, isSampleMode, reload]);

  // Retry initial/stale load errors when not a 404.
  useEffect(() => {
    if (!loadError || loadError.notFound || isSampleMode) return;
    const timer = window.setTimeout(() => void reload(), RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loadError, isSampleMode, reload]);

  // Safety timeout on waiting indicator so a paused/errored turn doesn't spin forever.
  useEffect(() => {
    if (waitingAfterSeq === null) return;
    const timer = window.setTimeout(() => setWaitingAfterSeq(null), REPLY_WAIT_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [waitingAfterSeq]);

  // Workspace-scoped SSE stream for live coordinator messages, wakes, tasks, docs, runs, and gates.
  useEffect(() => {
    if (isSampleMode || !factoryId) return;
    const es = new EventSource(
      `/api/v1/factories/${encodeURIComponent(factoryId)}/stream?schema=2`,
    );
    let reloadTimer: number | undefined;
    let taskTimer: number | undefined;
    let docTimer: number | undefined;
    const scheduleReload = () => {
      window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => void reload(), RELOAD_DELAY_MS);
    };
    const scheduleTaskReload = () => {
      window.clearTimeout(taskTimer);
      taskTimer = window.setTimeout(() => void reloadProjectTasks(), RELOAD_DELAY_MS);
    };
    const scheduleDocReload = () => {
      window.clearTimeout(docTimer);
      docTimer = window.setTimeout(() => void reloadDocuments(), RELOAD_DELAY_MS);
    };

    es.addEventListener("connected", () => {
      setStreamConnected(true);
    });

    es.addEventListener("factory_message_updated", (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent<string>).data) as {
          payload?: FactoryMessageRecord;
        };
        const msg = parsed.payload;
        if (!msg || msg.factoryId !== factoryId) return;
        setDetail((current) =>
          current ? { ...current, messages: mergeMessages(current.messages, msg) } : current,
        );
        if (msg.role === "user") {
          setPendingMessages((current) => {
            const idx = current.findIndex((p) => p.content === msg.content);
            return idx >= 0 ? current.filter((_, i) => i !== idx) : current;
          });
        } else {
          const waitingSeq = waitingAfterSeqRef.current;
          if (waitingSeq !== null && msg.seq > waitingSeq) {
            setWaitingAfterSeq(null);
          }
          if (msg.toolCalls && msg.toolCalls.length > 0) {
            scheduleReload();
          }
        }
      } catch {
        scheduleReload();
      }
    });

    es.addEventListener("factory_updated", (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent<string>).data) as {
          payload?: FactoryRecord;
        };
        const ws = parsed.payload;
        if (ws && ws.id === factoryId) {
          setDetail((current) => (current ? { ...current, factory: ws } : current));
          if (ws.status !== "active") setWaitingAfterSeq(null);
        }
      } catch {
        // Fall through to scheduled reload.
      }
      scheduleReload();
    });

    es.addEventListener("task_updated", scheduleTaskReload);
    es.addEventListener("library_document_updated", scheduleDocReload);

    for (const type of [
      "run_updated",
      "blueprint_run_updated",
      "gate_opened",
      "gate_answered",
      "question_opened",
      "question_answered",
    ]) {
      es.addEventListener(type, scheduleReload);
    }

    es.onerror = () => {
      setStreamConnected(false);
      scheduleReload();
    };

    return () => {
      window.clearTimeout(reloadTimer);
      window.clearTimeout(taskTimer);
      window.clearTimeout(docTimer);
      es.close();
    };
  }, [factoryId, isSampleMode, reload, reloadProjectTasks, reloadDocuments]);

  const isCoordinatorWorking =
    pendingMessages.length > 0 ||
    waitingAfterSeq !== null ||
    hasActiveLease(detail?.factory);

  const hasActiveChildren = Boolean(
    detail &&
      (detail.runs.some((r) => ACTIVE_RUN_STATUSES.has(r.status)) ||
        detail.blueprintRuns.some((t) => ACTIVE_TASK_STATUSES.has(t.status))),
  );

  // Fallback refresh while a coordinator turn or child worker is actively running.
  useEffect(() => {
    if (isSampleMode || (!isCoordinatorWorking && !hasActiveChildren)) return;
    const interval = window.setInterval(
      () => void reload(),
      isCoordinatorWorking ? WORKING_POLL_MS : ACTIVE_RUN_POLL_MS,
    );
    return () => window.clearInterval(interval);
  }, [isSampleMode, isCoordinatorWorking, hasActiveChildren, reload]);

  const sendMessage = useCallback(
    async (content: string): Promise<boolean> => {
      const trimmed = content.trim();
      if (!trimmed) return false;
      setActionError(null);
      const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setPendingMessages((current) => [
        ...current,
        { tempId, content: trimmed, createdAt: new Date().toISOString() },
      ]);
      try {
        const { message } = await api.sendFactoryMessage(factoryId, { content: trimmed });
        setPendingMessages((current) => current.filter((p) => p.tempId !== tempId));
        setDetail((current) =>
          current ? { ...current, messages: mergeMessages(current.messages, message) } : current,
        );
        if (detailRef.current?.factory.status === "active") {
          setWaitingAfterSeq(message.seq);
        }
        return true;
      } catch (err) {
        setPendingMessages((current) => current.filter((p) => p.tempId !== tempId));
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [factoryId],
  );

  const updateFactory = useCallback(
    async (patch: UpdateFactoryRequest): Promise<boolean> => {
      setActionError(null);
      try {
        const expectedVersion =
          patch.expectedVersion ?? detailRef.current?.factory.version;
        const { factory } = await api.updateFactory(factoryId, {
          ...patch,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        setDetail((current) => (current ? { ...current, factory } : current));
        await onWorkspaceMutated?.();
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setActionError(message);
        if (err instanceof ApiError && err.status === 409) {
          await reload();
        }
        return false;
      }
    },
    [factoryId, onWorkspaceMutated, reload],
  );

  const stopRun = useCallback(
    async (runId: string): Promise<boolean> => {
      setActionError(null);
      try {
        await api.cancelRun(runId);
        await Promise.all([reload(), onWorkspaceMutated?.()]);
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [reload, onWorkspaceMutated],
  );

  const stopBlueprintRun = useCallback(
    async (blueprintRunId: string): Promise<boolean> => {
      setActionError(null);
      try {
        await api.cancelTask(blueprintRunId);
        await Promise.all([reload(), onWorkspaceMutated?.()]);
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [reload, onWorkspaceMutated],
  );

  // Project Task Board actions
  const createTask = useCallback(
    async (body: CreateTaskRequest): Promise<TaskMutationResult> => {
      try {
        const { task } = await api.createTask(factoryId, body);
        setProjectTasks((current) => [task, ...current.filter((t) => t.id !== task.id)]);
        return { ok: true, task };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    },
    [factoryId],
  );

  const updateTask = useCallback(
    async (
      taskIdOrKey: string,
      patch: UpdateTaskRequest,
    ): Promise<TaskMutationResult> => {
      try {
        const { task } = await api.updateTask(factoryId, taskIdOrKey, patch);
        setProjectTasks((current) =>
          current.map((item) => (item.id === task.id ? task : item)),
        );
        return { ok: true, task };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          const serverTask = err.data?.task as TaskRecord | undefined;
          const currentVersion =
            typeof err.data?.currentVersion === "number" ? err.data.currentVersion : undefined;
          if (serverTask) {
            setProjectTasks((current) =>
              current.map((item) => (item.id === serverTask.id ? serverTask : item)),
            );
          } else {
            await reloadProjectTasks();
          }
          return {
            ok: false,
            error: message,
            conflict: { currentVersion, task: serverTask },
          };
        }
        return { ok: false, error: message };
      }
    },
    [factoryId, reloadProjectTasks],
  );

  const deleteTask = useCallback(
    async (taskIdOrKey: string, expectedVersion?: number): Promise<TaskMutationResult> => {
      try {
        const res = await api.deleteTask(factoryId, taskIdOrKey, expectedVersion);
        setProjectTasks((current) => current.filter((item) => item.id !== res.id));
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          const serverTask = err.data?.task as TaskRecord | undefined;
          const currentVersion =
            typeof err.data?.currentVersion === "number" ? err.data.currentVersion : undefined;
          await reloadProjectTasks();
          return {
            ok: false,
            error: message,
            conflict: { currentVersion, task: serverTask },
          };
        }
        return { ok: false, error: message };
      }
    },
    [factoryId, reloadProjectTasks],
  );

  const listTaskRuns = useCallback(
    async (taskIdOrKey: string): Promise<RunSummary[]> => {
      if (isSampleMode) return getSampleTaskRuns(factoryId, taskIdOrKey);
      const { runs } = await api.listTaskRuns(factoryId, taskIdOrKey);
      return runs;
    },
    [factoryId, isSampleMode],
  );

  // Workspace Library actions
  const readDocumentContent = useCallback(
    async (target: {
      path?: string;
      id?: string;
      version?: number;
    }): Promise<LibraryDocumentContentResponse | null> => {
      if (isSampleMode) {
        return getSampleProjectDocumentContent(factoryId, target);
      }
      return api.getLibraryDocumentContent(factoryId, target);
    },
    [factoryId, isSampleMode],
  );

  const listDocumentRevisions = useCallback(
    async (documentId: string): Promise<LibraryDocumentRevisionRecord[]> => {
      if (isSampleMode) {
        return getSampleProjectDocumentRevisions(factoryId, documentId);
      }
      const { revisions } = await api.listLibraryDocumentRevisions(factoryId, documentId, 100);
      return revisions;
    },
    [factoryId, isSampleMode],
  );

  const upsertDocument = useCallback(
    async (body: UpsertLibraryDocumentRequest): Promise<DocumentMutationResult> => {
      try {
        const { document, revision } = await api.upsertLibraryDocument(factoryId, body);
        setDocuments((current) => {
          const exists = current.some((d) => d.id === document.id);
          const next = exists
            ? current.map((d) => (d.id === document.id ? document : d))
            : [...current, document];
          return next.sort((a, b) => a.path.localeCompare(b.path));
        });
        setDocumentsRevision((n) => n + 1);
        return { ok: true, document, revision };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          const serverDoc = err.data?.document as LibraryDocumentRecord | undefined;
          const currentVersion =
            typeof err.data?.currentVersion === "number" ? err.data.currentVersion : undefined;
          const currentEtag =
            typeof err.data?.currentEtag === "string" ? err.data.currentEtag : undefined;
          await reloadDocuments();
          return {
            ok: false,
            error: message,
            conflict: { currentVersion, currentEtag, document: serverDoc },
          };
        }
        return { ok: false, error: message };
      }
    },
    [factoryId, reloadDocuments],
  );

  const deleteDocument = useCallback(
    async (target: {
      id?: string;
      path?: string;
      expectedVersion?: number;
      expectedEtag?: string;
    }): Promise<DocumentMutationResult> => {
      try {
        const { document } = await api.deleteLibraryDocument(factoryId, target);
        setDocuments((current) => current.filter((d) => d.id !== document.id));
        setDocumentsRevision((n) => n + 1);
        return { ok: true, document };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          await reloadDocuments();
          return {
            ok: false,
            error: message,
            conflict: {
              currentVersion:
                typeof err.data?.currentVersion === "number"
                  ? err.data.currentVersion
                  : undefined,
              currentEtag:
                typeof err.data?.currentEtag === "string" ? err.data.currentEtag : undefined,
              document: err.data?.document as LibraryDocumentRecord | undefined,
            },
          };
        }
        return { ok: false, error: message };
      }
    },
    [factoryId, reloadDocuments],
  );

  const rollbackDocument = useCallback(
    async (
      documentId: string,
      body: RollbackLibraryDocumentRequest,
    ): Promise<DocumentMutationResult> => {
      try {
        const { document, revision } = await api.rollbackLibraryDocument(
          factoryId,
          documentId,
          body,
        );
        setDocuments((current) =>
          current.map((d) => (d.id === document.id ? document : d)),
        );
        setDocumentsRevision((n) => n + 1);
        return { ok: true, document, revision };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          await reloadDocuments();
          return {
            ok: false,
            error: message,
            conflict: {
              currentVersion:
                typeof err.data?.currentVersion === "number"
                  ? err.data.currentVersion
                  : undefined,
              currentEtag:
                typeof err.data?.currentEtag === "string" ? err.data.currentEtag : undefined,
              document: err.data?.document as LibraryDocumentRecord | undefined,
            },
          };
        }
        return { ok: false, error: message };
      }
    },
    [factoryId, reloadDocuments],
  );

  const promoteFactoryPr = useCallback(
    async (
      body: PromoteFactoryPrRequest = {},
    ): Promise<PromoteFactoryPrResponse> => {
      return api.promoteFactoryPr(factoryId, body);
    },
    [factoryId],
  );

  const updateManagerContext = useCallback(
    async (patch: {
      preferences?: Record<string, unknown>;
      sessionSummary?: string | null;
    }): Promise<boolean> => {
      setActionError(null);
      if (isSampleMode) {
        setDetail((current) =>
          current
            ? {
                ...current,
                managerContext: {
                  factoryId,
                  userId: current.managerContext?.userId ?? "local",
                  preferences: {
                    ...(current.managerContext?.preferences ?? {}),
                    ...(patch.preferences ?? {}),
                  },
                  ...(patch.sessionSummary !== undefined
                    ? patch.sessionSummary
                      ? { sessionSummary: patch.sessionSummary }
                      : {}
                    : current.managerContext?.sessionSummary
                      ? { sessionSummary: current.managerContext.sessionSummary }
                      : {}),
                  createdAt: current.managerContext?.createdAt ?? new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              }
            : current,
        );
        return true;
      }
      try {
        const { context } = await api.updateFactoryContext(factoryId, patch);
        setDetail((current) =>
          current ? { ...current, managerContext: context } : current,
        );
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [factoryId, isSampleMode],
  );

  return {
    detail,
    projectTasks,
    documents,
    documentsRevision,
    loadError,
    actionError,
    setActionError,
    streamConnected,
    pendingMessages,
    isCoordinatorWorking,
    reload,
    reloadProjectTasks,
    reloadDocuments,
    sendMessage,
    updateFactory,
    stopRun,
    stopBlueprintRun,
    createTask,
    updateTask,
    deleteTask,
    listTaskRuns,
    readDocumentContent,
    listDocumentRevisions,
    upsertDocument,
    deleteDocument,
    rollbackDocument,
    promoteFactoryPr,
    updateManagerContext,
  };
}
