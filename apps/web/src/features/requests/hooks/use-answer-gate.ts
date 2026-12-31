import { useCallback, useState } from "react";
import { ApiError, api } from "@/lib/api-client";
import type { GateRecord } from "@/types/api";

const CHECK_AGAIN_MS = 1_500;
/** Long enough for a server that restarts. */
const GIVE_UP_MS = 60_000;

/** Whether the server saved the answer. Undefined if it can't be reached to find out. */
async function isAnswered(gate: GateRecord): Promise<boolean | undefined> {
  const giveUpAt = Date.now() + GIVE_UP_MS;
  for (;;) {
    try {
      const { gates } = await api.getTaskDetail(gate.blueprintRunId);
      return gates.some((g) => g.id === gate.id && g.status !== "open");
    } catch (err) {
      const isRefused = err instanceof ApiError && err.status !== undefined && err.status < 500;
      if (isRefused || Date.now() >= giveUpAt) return undefined;
    }
    await new Promise((resolve) => setTimeout(resolve, CHECK_AGAIN_MS));
  }
}

export interface GateAnswer {
  answer: "approved" | "revise";
  note?: string;
}

/**
 * The server can save an answer and then stop, or a proxy can drop the connection, before the reply
 * comes back. So after an error, ask the task whether the answer arrived.
 */
export function useAnswerGate({
  onChanged,
  onError,
}: {
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [answering, setAnswering] = useState<ReadonlyMap<string, GateAnswer>>(new Map());

  /** Resolves to false when the answer didn't reach the server, or nobody can tell. */
  const answerGate = useCallback(
    async (gate: GateRecord, answer: GateAnswer): Promise<boolean> => {
      setAnswering((current) => new Map(current).set(gate.id, answer));
      const what = answer.answer === "approved" ? "approval" : "message";
      let failure: string | null = null;
      try {
        await api.respondToGate(gate.id, answer);
      } catch (err) {
        const arrived = await isAnswered(gate);
        const reason = err instanceof Error ? err.message : String(err);
        if (arrived === false) failure = `That ${what} didn't go through. ${reason}`;
        else if (arrived === undefined) {
          failure = `${reason} That ${what} may have arrived, so check before you send it again.`;
        }
      }
      await onChanged();
      if (failure) onError(failure);
      setAnswering((current) => new Map([...current].filter(([id]) => id !== gate.id)));
      return failure === null;
    },
    [onChanged, onError],
  );

  return { answering, answerGate };
}
