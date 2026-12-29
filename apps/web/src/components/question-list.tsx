"use client";

import { Check, Send } from "lucide-react";
import { useState } from "react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { UserQuestionAnswer, UserQuestionRecord } from "@/types/api";

export type QuestionAnswerInput = Pick<UserQuestionAnswer, "question" | "selected" | "other">;

interface DraftItem {
  selected: string[];
  other: string;
}

function initialDraft(record: UserQuestionRecord): DraftItem[] {
  return record.questions.map((item) => ({
    selected: item.options.filter((option) => option.recommended).map((option) => option.label),
    other: "",
  }));
}

function QuestionCard({
  record,
  label,
  isAnswering,
  onAnswer,
}: {
  record: UserQuestionRecord;
  label: string;
  isAnswering: boolean;
  onAnswer: (record: UserQuestionRecord, answers: QuestionAnswerInput[]) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<DraftItem[]>(() => initialDraft(record));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const busy = isAnswering || isSubmitting;

  const canSubmit = record.questions.every((_, index) => {
    const item = draft[index];
    return Boolean(item && (item.selected.length > 0 || item.other.trim()));
  });

  const updateSelected = (questionIndex: number, label: string, multiSelect: boolean) => {
    setDraft((current) =>
      current.map((item, index) => {
        if (index !== questionIndex) return item;
        if (multiSelect) {
          const selected = item.selected.includes(label)
            ? item.selected.filter((value) => value !== label)
            : [...item.selected, label];
          return { ...item, selected };
        }
        return { ...item, selected: [label], other: "" };
      }),
    );
  };

  const updateOther = (questionIndex: number, value: string, multiSelect: boolean) => {
    setDraft((current) =>
      current.map((item, index) => {
        if (index !== questionIndex) return item;
        return {
          ...item,
          other: value,
          ...(value && !multiSelect ? { selected: [] } : {}),
        };
      }),
    );
  };

  const handleSubmit = async () => {
    if (!canSubmit || busy) return;
    setIsSubmitting(true);
    try {
      await onAnswer(
        record,
        record.questions.map((item, index) => {
          const value = draft[index]!;
          const other = value.other.trim();
          return {
            question: item.question,
            selected: value.selected,
            ...(other ? { other } : {}),
          };
        }),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <li className="flex flex-col gap-3 px-4 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-mono text-xs font-semibold text-signal-text">{label}</h3>
        <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
          Question
        </span>
      </div>
      {record.questions.map((item, questionIndex) => {
        const value = draft[questionIndex] ?? { selected: [], other: "" };
        const multiSelect = item.multiSelect === true;
        return (
          <fieldset key={`${record.id}-${questionIndex}`} className="space-y-2">
            <legend className="w-full">
              {item.header && (
                <span className="mb-1 inline-block font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                  {item.header}
                </span>
              )}
              <span className="block font-medium text-foreground">
                <Markdown text={item.question} />
              </span>
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {item.options.map((option) => {
                const isSelected = value.selected.includes(option.label);
                return (
                  <button
                    key={option.label}
                    type="button"
                    role={multiSelect ? "checkbox" : "radio"}
                    aria-checked={isSelected}
                    disabled={busy}
                    onClick={() => updateSelected(questionIndex, option.label, multiSelect)}
                    className={cn(
                      "flex items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:opacity-60",
                      isSelected
                        ? "border-signal bg-card text-foreground"
                        : "border-border bg-background text-foreground hover:border-signal",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center border",
                        multiSelect ? "rounded-md" : "rounded-full",
                        isSelected
                          ? "border-signal bg-signal text-signal-foreground"
                          : "border-border-strong bg-card",
                      )}
                      aria-hidden
                    >
                      {isSelected && <Check className="size-3" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block text-sm leading-snug",
                          option.recommended && "font-medium",
                        )}
                      >
                        {option.label}
                      </span>
                      {option.description && (
                        <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                          {option.description}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
            <label className="block">
              <span className="sr-only">
                {item.header ? `${item.header}: ` : ""}Other answer
              </span>
              <input
                type="text"
                value={value.other}
                disabled={busy}
                onChange={(event) => updateOther(questionIndex, event.target.value, multiSelect)}
                placeholder="Or write your own answer..."
                className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-sans text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-60"
              />
            </label>
          </fieldset>
        );
      })}
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          variant="signal"
          disabled={!canSubmit || busy}
          onClick={() => void handleSubmit()}
        >
          <Send className="size-3.5" />
          {busy ? "Sending answer..." : "Send answer"}
        </Button>
      </div>
    </li>
  );
}

/** Open AskUserQuestion records shown above a chat composer. */
export function QuestionList({
  questions,
  answering,
  labelFor,
  onAnswer,
}: {
  questions: UserQuestionRecord[];
  /** IDs of questions whose answer is on its way to the server. */
  answering?: ReadonlySet<string>;
  labelFor?: (record: UserQuestionRecord) => string;
  onAnswer: (
    record: UserQuestionRecord,
    answers: QuestionAnswerInput[],
  ) => Promise<boolean>;
}) {
  const open = questions.filter((record) => record.status === "open");
  if (open.length === 0) return null;
  return (
    <div className="max-h-[55dvh] overflow-y-auto bg-signal-surface">
      <ul aria-label="Questions" className="divide-y divide-border">
        {open.map((record) => (
          <QuestionCard
            key={record.id}
            record={record}
            label={labelFor?.(record) ?? "Agent question"}
            isAnswering={answering?.has(record.id) ?? false}
            onAnswer={onAnswer}
          />
        ))}
      </ul>
    </div>
  );
}
