import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api-client";
import { getSampleWorkspaceDetail } from "@/lib/sample-data";
import type {
  UpdateWorkspaceRequest,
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

export function useForemanWorkspace(
  workspaceId: string,
  isSampleMode: boolean,
  onWorkspaceMutated?: () => Promise<void>,
) {
  const [detail, setDetail] = useState<WorkspaceDetailResponse | null>(() =>
    isSampleMode ? getSampleWorkspaceDetail(workspaceId) : null,
  );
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

  const reload = useCallback(async (): Promise<void> => {
    if (isSampleMode) {
      setDetail(getSampleWorkspaceDetail(workspaceId));
      return;
    }
    const state = loadRef.current;
    state.again = true;
    state.active ??= (async () => {
      while (state.again) {
        state.again = false;
        try {
          const next = await api.getWorkspace(workspaceId, { messagesLimit: 100 });
          setDetail(next);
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

  // Workspace-scoped SSE stream for live coordinator messages, wakes, child runs, and gates.
  useEffect(() => {
    if (isSampleMode || !workspaceId) return;
    const es = new EventSource(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/stream`);
    let reloadTimer: number | undefined;
    const scheduleReload = () => {
      window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => void reload(), RELOAD_DELAY_MS);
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
          // Assistant turn may have spawned/stopped child runs or tasks; refresh workspace detail.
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

    for (const type of ["run_updated", "task_updated", "gate_opened", "gate_answered"]) {
      es.addEventListener(type, scheduleReload);
    }

    es.onerror = () => {
      setStreamConnected(false);
      scheduleReload();
    };

    return () => {
      window.clearTimeout(reloadTimer);
      es.close();
    };
  }, [workspaceId, isSampleMode, reload]);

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

  return {
    detail,
    loadError,
    actionError,
    setActionError,
    streamConnected,
    pendingMessages,
    isCoordinatorWorking,
    reload,
    sendMessage,
    updateWorkspace,
    stopRun,
    stopTask,
  };
}
