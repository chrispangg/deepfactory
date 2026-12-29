import { useCallback, useState } from "react";
import type { QuestionAnswerInput } from "@/components/question-list";
import { api } from "@/lib/api-client";
import type { UserQuestionRecord } from "@/types/api";

/**
 * Answers an agent's AskUserQuestion record. The answer is saved before the waiting agent
 * receives it, so the UI reloads the chat once the request ends.
 */
export function useAnswerQuestion({
  onChanged,
  onError,
}: {
  onChanged: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [answering, setAnswering] = useState<ReadonlySet<string>>(new Set());

  const answerQuestion = useCallback(
    async (record: UserQuestionRecord, answers: QuestionAnswerInput[]): Promise<boolean> => {
      setAnswering((current) => new Set(current).add(record.id));
      let failure: string | null = null;
      try {
        await api.answerQuestion(record.id, { answers });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const stillOpen = await api
          .listOpenQuestions()
          .then(({ questions }) => questions.some((q) => q.id === record.id))
          .catch(() => undefined);
        if (stillOpen === false) {
          // A proxy can drop the reply after the server saved the answer.
        } else if (stillOpen === true) {
          failure = `Your answer didn't go through. ${reason}`;
        } else {
          failure = `${reason} Your answer may have arrived, so check before you send it again.`;
        }
      }
      await onChanged();
      if (failure) onError(failure);
      setAnswering((current) => {
        const next = new Set(current);
        next.delete(record.id);
        return next;
      });
      return failure === null;
    },
    [onChanged, onError],
  );

  return { answeringQuestions: answering, answerQuestion };
}
