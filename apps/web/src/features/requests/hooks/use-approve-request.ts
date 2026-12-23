import { useCallback, useState } from "react";
import { api } from "@/lib/api-client";
import type { GateRecord } from "@/types/api";

async function isAnswered(gate: GateRecord): Promise<boolean> {
  try {
    const { gates } = await api.getTaskDetail(gate.taskId);
    return gates.some((g) => g.id === gate.id && g.status !== "open");
  } catch {
    return false;
  }
}

/**
 * The server holds the approve request open until the agent finishes or needs someone again, so
 * a proxy can drop it after the approval went through. Check the task before reporting an error.
 */
export function useApproveRequest({
  onChanged,
  onError,
}: {
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [approvingIds, setApprovingIds] = useState<ReadonlySet<string>>(new Set());

  const approve = useCallback(
    async (gate: GateRecord) => {
      setApprovingIds((ids) => new Set(ids).add(gate.id));
      let failure: string | null = null;
      try {
        await api.respondToGate(gate.id, { answer: "approved" });
      } catch (err) {
        if (!(await isAnswered(gate))) failure = err instanceof Error ? err.message : String(err);
      }
      await onChanged();
      if (failure) onError(`That approval didn't go through. ${failure}`);
      setApprovingIds((ids) => new Set([...ids].filter((id) => id !== gate.id)));
    },
    [onChanged, onError],
  );

  return { approvingIds, approve };
}
