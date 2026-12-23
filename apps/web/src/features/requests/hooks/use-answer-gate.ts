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

export interface GateAnswer {
  answer: "approved" | "revise";
  note?: string;
}

/**
 * The server holds the answer request open until the agent finishes or needs someone again, so
 * a proxy can drop it after the answer went through. Check the task before reporting an error.
 */
export function useAnswerGate({
  onChanged,
  onError,
}: {
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [answering, setAnswering] = useState<ReadonlyMap<string, GateAnswer>>(new Map());

  /** Resolves to false when the answer never reached the server. */
  const answerGate = useCallback(
    async (gate: GateRecord, answer: GateAnswer): Promise<boolean> => {
      setAnswering((current) => new Map(current).set(gate.id, answer));
      let failure: string | null = null;
      try {
        await api.respondToGate(gate.id, answer);
      } catch (err) {
        if (!(await isAnswered(gate))) failure = err instanceof Error ? err.message : String(err);
      }
      await onChanged();
      if (failure) {
        const what = answer.answer === "approved" ? "approval" : "message";
        onError(`That ${what} didn't go through. ${failure}`);
      }
      setAnswering((current) => new Map([...current].filter(([id]) => id !== gate.id)));
      return failure === null;
    },
    [onChanged, onError],
  );

  return { answering, answerGate };
}
