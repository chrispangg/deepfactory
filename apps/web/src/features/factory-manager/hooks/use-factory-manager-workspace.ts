import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api-client";
import {
  getSampleProjectDocumentContent,
  getSampleProjectDocumentRevisions,
  getSampleProjectDocuments,
  getSampleProjectTasks,
  getSampleWorkspaceDetail,
} from "@/lib/sample-data";
import type {
  CreateProjectTaskRequest,
  ProjectDocumentContentResponse,
  ProjectDocumentRecord,
  ProjectDocumentRevisionRecord,
  ProjectTaskRecord,
  PromoteWorkspaceFactoryPrRequest,
  PromoteWorkspaceFactoryPrResponse,
  RollbackProjectDocumentRequest,
  UpdateProjectTaskRequest,
  UpdateWorkspaceRequest,
  UpsertProjectDocumentRequest,
  WorkspaceDetailResponse,
  WorkspaceMessageRecord,
  WorkspaceRecord,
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
  task?: ProjectTaskRecord;
  conflict?: {
    currentVersion?: number;
    task?: ProjectTaskRecord;
  };
  error?: string;
}

export interface DocumentMutationResult {
  ok: boolean;
  document?: ProjectDocumentRecord;
  revision?: ProjectDocumentRevisionRecord;
  conflict?: {
    currentVersion?: number;
    currentEtag?: string;
    document?: ProjectDocumentRecord;
  };
  error?: string;
}

function mergeMessages(
  current: WorkspaceMessageRecord[],
  incoming: WorkspaceMessageRecord,
): WorkspaceMessageRecord[] {
  const index = current.findIndex((item) => item.id === incoming.id || item.seq === incoming.seq);
  const next =
    index >= 0
      ? current.map((item, i) => (i === index ? incoming : item))
      : [...current, incoming];
  return next.sort((a, b) => a.seq - b.seq);
}

function hasActiveLease(workspace: WorkspaceRecord | undefined): boolean {
  if (!workspace?.leaseOwner || !workspace.leaseExpiresAt) return false;
  const expiresAt = Date.parse(workspace.leaseExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "cancelling"]);
const ACTIVE_TASK_STATUSES = new Set(["queued", "running"]);

export function useFactoryManagerWorkspace(
  workspaceId: string,
  isSampleMode: boolean,
  onWorkspaceMutated?: () => Promise<void>,
) {
  const [detail, setDetail] = useState<WorkspaceDetailResponse | null>(() =>
    isSampleMode ? getSampleWorkspaceDetail(workspaceId) : null,
  );
  const [projectTasks, setProjectTasks] = useState<ProjectTaskRecord[]>(() =>
    isSampleMode ? getSampleProjectTasks(workspaceId) : [],
  );
  const [documents, setDocuments] = useState<ProjectDocumentRecord[]>(() =>
    isSampleMode ? getSampleProjectDocuments(workspaceId) : [],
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
      setProjectTasks(getSampleProjectTasks(workspaceId));
      return;
    }
    try {
      const { tasks } = await api.listProjectTasks(workspaceId, { limit: 200 });
      setProjectTasks(tasks);
    } catch {
      // Non-fatal if workspace is transiently unreachable
    }
  }, [workspaceId, isSampleMode]);

  const reloadDocuments = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setDocuments(getSampleProjectDocuments(workspaceId));
      setDocumentsRevision((n) => n + 1);
      return;
    }
    try {
      const { documents: nextDocs } = await api.listProjectDocuments(workspaceId, { limit: 200 });
      setDocuments(nextDocs);
      setDocumentsRevision((n) => n + 1);
    } catch {
      // Non-fatal if workspace is transiently unreachable
    }
  }, [workspaceId, isSampleMode]);

  const reload = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setDetail(getSampleWorkspaceDetail(workspaceId));
      setProjectTasks(getSampleProjectTasks(workspaceId));
      setDocuments(getSampleProjectDocuments(workspaceId));
      return;
    }
    const state = loadRef.current;
    state.again = true;
    state.active ??= (async () => {
      while (state.again) {
        state.again = false;
        try {
          const [next, tasksRes, docsRes] = await Promise.all([
            api.getWorkspace(workspaceId, { messagesLimit: 100 }),
            api.listProjectTasks(workspaceId, { limit: 200 }).catch(() => null),
            api.listProjectDocuments(workspaceId, { limit: 200 }).catch(() => null),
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
          if (next.workspace.status !== "active") {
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
  }, [workspaceId, isSampleMode]);

  useEffect(() => {
    setDetail(isSampleMode ? getSampleWorkspaceDetail(workspaceId) : null);
    setProjectTasks(isSampleMode ? getSampleProjectTasks(workspaceId) : []);
    setDocuments(isSampleMode ? getSampleProjectDocuments(workspaceId) : []);
    setDocumentsRevision(0);
    setLoadError(null);
    setActionError(null);
    setPendingMessages([]);
    setWaitingAfterSeq(null);
    void reload();
  }, [workspaceId, isSampleMode, reload]);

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
    if (isSampleMode || !workspaceId) return;
    const es = new EventSource(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/stream`);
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

    es.addEventListener("workspace_message_updated", (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent<string>).data) as {
          payload?: WorkspaceMessageRecord;
        };
        const msg = parsed.payload;
        if (!msg || msg.workspaceId !== workspaceId) return;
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

    es.addEventListener("workspace_updated", (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent<string>).data) as {
          payload?: WorkspaceRecord;
        };
        const ws = parsed.payload;
        if (ws && ws.id === workspaceId) {
          setDetail((current) => (current ? { ...current, workspace: ws } : current));
          if (ws.status !== "active") setWaitingAfterSeq(null);
        }
      } catch {
        // Fall through to scheduled reload.
      }
      scheduleReload();
    });

    es.addEventListener("project_task_updated", scheduleTaskReload);
    es.addEventListener("project_document_updated", scheduleDocReload);

    for (const type of [
      "run_updated",
      "task_updated",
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
  }, [workspaceId, isSampleMode, reload, reloadProjectTasks, reloadDocuments]);

  const isCoordinatorWorking =
    pendingMessages.length > 0 ||
    waitingAfterSeq !== null ||
    hasActiveLease(detail?.workspace);

  const hasActiveChildren = Boolean(
    detail &&
      (detail.runs.some((r) => ACTIVE_RUN_STATUSES.has(r.status)) ||
        detail.tasks.some((t) => ACTIVE_TASK_STATUSES.has(t.status))),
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
        const { message } = await api.sendWorkspaceMessage(workspaceId, { content: trimmed });
        setPendingMessages((current) => current.filter((p) => p.tempId !== tempId));
        setDetail((current) =>
          current ? { ...current, messages: mergeMessages(current.messages, message) } : current,
        );
        if (detailRef.current?.workspace.status === "active") {
          setWaitingAfterSeq(message.seq);
        }
        return true;
      } catch (err) {
        setPendingMessages((current) => current.filter((p) => p.tempId !== tempId));
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [workspaceId],
  );

  const updateWorkspace = useCallback(
    async (patch: UpdateWorkspaceRequest): Promise<boolean> => {
      setActionError(null);
      try {
        const expectedVersion =
          patch.expectedVersion ?? detailRef.current?.workspace.version;
        const { workspace } = await api.updateWorkspace(workspaceId, {
          ...patch,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        setDetail((current) => (current ? { ...current, workspace } : current));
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
    [workspaceId, onWorkspaceMutated, reload],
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

  const stopTask = useCallback(
    async (taskId: string): Promise<boolean> => {
      setActionError(null);
      try {
        await api.cancelTask(taskId);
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
  const createProjectTask = useCallback(
    async (body: CreateProjectTaskRequest): Promise<TaskMutationResult> => {
      try {
        const { task } = await api.createProjectTask(workspaceId, body);
        setProjectTasks((current) => [task, ...current.filter((t) => t.id !== task.id)]);
        return { ok: true, task };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
    },
    [workspaceId],
  );

  const updateProjectTask = useCallback(
    async (
      taskIdOrKey: string,
      patch: UpdateProjectTaskRequest,
    ): Promise<TaskMutationResult> => {
      try {
        const { task } = await api.updateProjectTask(workspaceId, taskIdOrKey, patch);
        setProjectTasks((current) =>
          current.map((item) => (item.id === task.id ? task : item)),
        );
        return { ok: true, task };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          const serverTask = err.data?.task as ProjectTaskRecord | undefined;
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
    [workspaceId, reloadProjectTasks],
  );

  const deleteProjectTask = useCallback(
    async (taskIdOrKey: string, expectedVersion?: number): Promise<TaskMutationResult> => {
      try {
        const res = await api.deleteProjectTask(workspaceId, taskIdOrKey, expectedVersion);
        setProjectTasks((current) => current.filter((item) => item.id !== res.id));
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ApiError && err.status === 409) {
          const serverTask = err.data?.task as ProjectTaskRecord | undefined;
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
    [workspaceId, reloadProjectTasks],
  );

  // Workspace Library actions
  const readDocumentContent = useCallback(
    async (target: {
      path?: string;
      id?: string;
      version?: number;
    }): Promise<ProjectDocumentContentResponse | null> => {
      if (isSampleMode) {
        return getSampleProjectDocumentContent(workspaceId, target);
      }
      return api.getProjectDocumentContent(workspaceId, target);
    },
    [workspaceId, isSampleMode],
  );

  const listDocumentRevisions = useCallback(
    async (documentId: string): Promise<ProjectDocumentRevisionRecord[]> => {
      if (isSampleMode) {
        return getSampleProjectDocumentRevisions(workspaceId, documentId);
      }
      const { revisions } = await api.listProjectDocumentRevisions(workspaceId, documentId, 100);
      return revisions;
    },
    [workspaceId, isSampleMode],
  );

  const upsertDocument = useCallback(
    async (body: UpsertProjectDocumentRequest): Promise<DocumentMutationResult> => {
      try {
        const { document, revision } = await api.upsertProjectDocument(workspaceId, body);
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
          const serverDoc = err.data?.document as ProjectDocumentRecord | undefined;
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
    [workspaceId, reloadDocuments],
  );

  const deleteDocument = useCallback(
    async (target: {
      id?: string;
      path?: string;
      expectedVersion?: number;
      expectedEtag?: string;
    }): Promise<DocumentMutationResult> => {
      try {
        const { document } = await api.deleteProjectDocument(workspaceId, target);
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
              document: err.data?.document as ProjectDocumentRecord | undefined,
            },
          };
        }
        return { ok: false, error: message };
      }
    },
    [workspaceId, reloadDocuments],
  );

  const rollbackDocument = useCallback(
    async (
      documentId: string,
      body: RollbackProjectDocumentRequest,
    ): Promise<DocumentMutationResult> => {
      try {
        const { document, revision } = await api.rollbackProjectDocument(
          workspaceId,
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
              document: err.data?.document as ProjectDocumentRecord | undefined,
            },
          };
        }
        return { ok: false, error: message };
      }
    },
    [workspaceId, reloadDocuments],
  );

  const promoteFactoryPr = useCallback(
    async (
      body: PromoteWorkspaceFactoryPrRequest = {},
    ): Promise<PromoteWorkspaceFactoryPrResponse> => {
      return api.promoteWorkspaceFactoryPr(workspaceId, body);
    },
    [workspaceId],
  );

  const updateManagerContext = useCallback(
    async (preferences: Record<string, unknown>): Promise<boolean> => {
      setActionError(null);
      if (isSampleMode) {
        setDetail((current) =>
          current
            ? {
                ...current,
                managerContext: {
                  workspaceId,
                  userId: current.managerContext?.userId ?? "local",
                  preferences: {
                    ...(current.managerContext?.preferences ?? {}),
                    ...preferences,
                  },
                  ...(current.managerContext?.sessionSummary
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
        const { context } = await api.updateWorkspaceContext(workspaceId, preferences);
        setDetail((current) =>
          current ? { ...current, managerContext: context } : current,
        );
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [workspaceId, isSampleMode],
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
    updateWorkspace,
    stopRun,
    stopTask,
    createProjectTask,
    updateProjectTask,
    deleteProjectTask,
    readDocumentContent,
    listDocumentRevisions,
    upsertDocument,
    deleteDocument,
    rollbackDocument,
    promoteFactoryPr,
    updateManagerContext,
  };
}
