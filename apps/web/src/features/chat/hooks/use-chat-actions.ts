import { useCallback, useMemo, useState } from "react";
import { api } from "@/lib/api-client";
import type { TaskBudget } from "@/types/api";

/**
 * Everything you can do to a run or task from its chat. Each action resolves to false when it didn't go
 * through, and `error` says why.
 */
export function useChatActions({
  reload,
  onSampleWrite,
}: {
  reload: (options?: { fresh?: boolean }) => Promise<void>;
  /** Set in sample mode, where nothing can be changed. */
  onSampleWrite: (() => void) | null;
}) {
  const [error, setError] = useState<string | null>(null);

  const attempt = useCallback(
    async (action: () => Promise<unknown>): Promise<boolean> => {
      if (onSampleWrite) {
        onSampleWrite();
        return false;
      }
      setError(null);
      try {
        await action();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [onSampleWrite],
  );

  const actions = useMemo(() => {
    const change = (action: () => Promise<unknown>) =>
      attempt(async () => {
        await action();
        await reload({ fresh: true });
      });
    return {
      send: (runId: string, content: string) =>
        change(() => api.sendRunFollowUp(runId, { content, author: "web-user" })),
      stop: (runId: string) => change(() => api.cancelRun(runId)),
      stopBlueprintRun: (blueprintRunId: string) => change(() => api.cancelTask(blueprintRunId)),
      retryBlueprintRun: (blueprintRunId: string, budget?: TaskBudget) =>
        change(() => api.retryBlueprintRun(blueprintRunId, budget)),
      interrupt: (runId: string) => change(() => api.interruptRun(runId)),
      score: (runId: string) => change(() => api.scoreRun(runId)),
      startSubAgent: (runId: string, prompt: string) =>
        change(() => api.spawnChildRun(runId, { prompt })),
    };
  }, [attempt, reload]);

  return { actions, attempt, error, setError };
}

export type ChatActions = ReturnType<typeof useChatActions>["actions"];
