import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import { getSampleRunDetail, getSampleRunEvents } from "@/lib/sample-data";
import {
  buildWorkflowTranscriptData,
  isWorkflowTranscriptRunActive,
  loadWorkflowTranscript,
  shouldReloadWorkflowTranscript,
  type WorkflowTranscriptData,
} from "../utils/workflow-transcript";

export interface WorkflowTranscriptState {
  status: "idle" | "loading" | "ready" | "error";
  data?: WorkflowTranscriptData;
  error?: string;
  isRefreshing?: boolean;
}

const CHILD_POLL_MS = 2_500;

/**
 * Lazily loads and caches one child run's transcript for the workflow session view. Active child
 * runs refresh on root workflow reloads and while they are still running.
 */
export function useWorkflowTranscript(options: {
  childRunId?: string;
  isSampleMode: boolean;
  /** Changes whenever the root chat reloads (for example on a workflow_* event). */
  refreshKey?: string | number;
}) {
  const { childRunId, isSampleMode, refreshKey } = options;
  const [loaded, setLoaded] = useState<WorkflowTranscriptState & { id?: string }>({ status: "idle" });
  // A different child can be selected before its load effect runs.
  const state: WorkflowTranscriptState = loaded.id === childRunId ? loaded : { status: "loading" };
  const [attempt, setAttempt] = useState(0);
  const cacheRef = useRef(new Map<string, WorkflowTranscriptData>());

  const reload = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    const setState = (next: WorkflowTranscriptState) => setLoaded({ ...next, id: childRunId });
    if (!childRunId) {
      setState({ status: "idle" });
      return;
    }
    if (isSampleMode) {
      const detail = getSampleRunDetail(childRunId);
      if (!detail) {
        setState({ status: "error", error: `Run '${childRunId}' not found.` });
        return;
      }
      const data = buildWorkflowTranscriptData(detail, getSampleRunEvents(childRunId));
      setState({ status: "ready", data });
      return;
    }
    const cached = cacheRef.current.get(childRunId);
    if (cached && !shouldReloadWorkflowTranscript(cached)) {
      setState({ status: "ready", data: cached });
      return;
    }
    if (cached) setState({ status: "ready", data: cached, isRefreshing: true });
    else setState({ status: "loading" });
    let cancelled = false;
    void (async () => {
      try {
        const data = await loadWorkflowTranscript(api, childRunId);
        if (cancelled) return;
        cacheRef.current.set(childRunId, data);
        setState({ status: "ready", data, isRefreshing: false });
      } catch (err) {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        if (cached) setState({ status: "ready", data: cached, error: message, isRefreshing: false });
        else setState({ status: "error", error: message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [childRunId, isSampleMode, refreshKey, attempt]);

  useEffect(() => {
    if (
      !childRunId ||
      isSampleMode ||
      state.isRefreshing ||
      !isWorkflowTranscriptRunActive(state.data?.run)
    ) {
      return;
    }
    // Schedule the next poll after this load settles, even on a slow connection.
    const timer = window.setTimeout(reload, CHILD_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [childRunId, isSampleMode, state.isRefreshing, state.data?.run, reload]);

  return { state, reload };
}
