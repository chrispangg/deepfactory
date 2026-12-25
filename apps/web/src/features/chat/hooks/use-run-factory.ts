import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { getSampleRunFactory } from "@/lib/sample-data";
import type { RunFactoryResponse } from "@/types/api";
import type { ChatSource } from "../utils/chat-source";

export interface RunFactoryState {
  data: RunFactoryResponse | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

/**
 * Loads the pinned factory version (Blueprint + source files) for one run or task.
 * Lazy: only fetches once `enabled` becomes true, and caches until the chat changes.
 */
export function useRunFactory(
  source: ChatSource | null,
  isSampleMode: boolean,
  enabled: boolean,
): RunFactoryState {
  const targetKind = source?.kind;
  const targetId =
    source?.kind === "task"
      ? source.detail.task.id
      : source?.kind === "run"
        ? source.detail.run.id
        : undefined;
  const cacheKey = targetKind && targetId ? `${targetKind}:${targetId}` : null;

  const [state, setState] = useState<{
    key: string | null;
    data: RunFactoryResponse | null;
    loading: boolean;
    error: string | null;
  }>({
    key: null,
    data: null,
    loading: false,
    error: null,
  });

  const load = useCallback(async () => {
    if (!cacheKey || !targetKind || !targetId) return;
    if (isSampleMode) {
      setState({ key: cacheKey, data: getSampleRunFactory(), loading: false, error: null });
      return;
    }
    setState((prev) => ({
      key: cacheKey,
      data: prev.key === cacheKey ? prev.data : null,
      loading: true,
      error: null,
    }));
    try {
      const data =
        targetKind === "task"
          ? await api.getTaskFactory(targetId)
          : await api.getRunFactory(targetId);
      setState({ key: cacheKey, data, loading: false, error: null });
    } catch (err) {
      setState((prev) => ({
        key: cacheKey,
        data: prev.key === cacheKey ? prev.data : null,
        loading: false,
        error: err instanceof Error ? err.message : "Could not load this run's factory.",
      }));
    }
  }, [cacheKey, isSampleMode, targetId, targetKind]);

  useEffect(() => {
    if (!enabled || !cacheKey) return;
    if (state.key === cacheKey && (state.data || state.loading)) return;
    void load();
  }, [enabled, cacheKey, state.key, state.data, state.loading, load]);

  if (isSampleMode && enabled && cacheKey) {
    return {
      data: getSampleRunFactory(),
      loading: false,
      error: null,
      reload: load,
    };
  }

  return {
    data: state.key === cacheKey ? state.data : null,
    loading: state.key === cacheKey ? state.loading : false,
    error: state.key === cacheKey ? state.error : null,
    reload: load,
  };
}
