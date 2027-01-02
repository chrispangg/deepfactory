import { ArrowUp, Square } from "lucide-react";
import { type FormEvent, type ReactNode, type RefObject, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** What you typed in each chat, kept while you look at another one. */
const drafts = new Map<string, string>();

/** Prepare an editable follow-up before returning to a chat, keeping any unsent text. */
export function appendComposerDraft(chatId: string, message: string) {
  const previous = drafts.get(chatId);
  if (previous?.endsWith(message)) return;
  drafts.set(chatId, previous ? `${previous}\n\n${message}` : message);
}

/** Who a message goes to. */
export interface ComposerTarget {
  key: string;
  label: string;
  placeholder: string;
}

const NO_TARGETS: ComposerTarget[] = [];

export function Composer({
  chatId,
  inputRef,
  targets = NO_TARGETS,
  targetKey,
  inlineTarget = false,
  onTargetChange,
  placeholder,
  disabled = false,
  hint,
  approval,
  onSend,
  onStop,
}: {
  chatId: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Everyone it could go to, when that can be more than one. The first is the default. */
  targets?: ComposerTarget[];
  targetKey?: string;
  /** Keep the recipient beside the draft when the available height is limited. */
  inlineTarget?: boolean;
  onTargetChange?: (key: string | undefined) => void;
  placeholder: string;
  disabled?: boolean;
  hint?: ReactNode;
  /** The questions and buttons shown above the box while stages wait for an answer. */
  approval?: ReactNode;
  /** Resolves to false when the message didn't go through, so the text comes back. */
  onSend: (text: string, target?: string) => Promise<boolean>;
  onStop?: () => void;
}) {
  const [text, setText] = useState(() => drafts.get(chatId) ?? "");
  const selectId = useId();
  // What someone typed for one stage must not go to another because the first one just finished.
  const target =
    targets.find(({ key }) => key === targetKey) ??
    (targetKey === undefined || !text ? targets[0] : undefined);
  const mustChoose = targets.length > 0 && !target;
  const showTarget = targets.length > 1 || mustChoose;
  const inline = inlineTarget && showTarget && !mustChoose;
  const update = (next: string) => {
    if (next && target && target.key !== targetKey)
      onTargetChange?.(targets.length > 1 ? target.key : undefined);
    setText(next);
    if (next) drafts.set(chatId, next);
    else drafts.delete(chatId);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const message = text.trim();
    if (!message || disabled || mustChoose) return;
    update("");
    if (await onSend(message, target?.key)) return;
    const typedSince = drafts.get(chatId);
    update(typedSince ? `${message}\n\n${typedSince}` : message);
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label="Message"
      className={cn(
        "flex min-h-0 flex-col rounded-md border bg-card transition-colors",
        approval
          ? "border-signal focus-within:border-signal"
          : "border-border focus-within:border-foreground",
      )}
    >
      {approval}
      <div className={inline ? "grid shrink-0 grid-cols-[minmax(0,2fr)_minmax(0,3fr)]" : "contents"}>
        {showTarget && (
          <div
            className={cn(
              "flex items-center gap-2 px-3.5 pt-2 font-mono text-xs",
              inline && "min-w-0 pt-0 pr-0",
              approval && "border-t border-border",
            )}
          >
            <label htmlFor={selectId} className="shrink-0 text-muted-foreground">
              To
            </label>
            <select
              id={selectId}
              value={target?.key ?? ""}
              onChange={(e) => onTargetChange?.(e.target.value)}
              className="h-7 min-w-0 rounded-md border border-border bg-card px-1.5 text-foreground focus-visible:border-signal focus-visible:outline-none"
            >
              {mustChoose && (
                <option value="" disabled>
                  Choose a target
                </option>
              )}
              {targets.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            {mustChoose && (
              <span role="status" className="text-status-warn">
                That target has moved on.
              </span>
            )}
          </div>
        )}
        <div
          className={cn(
            "flex items-end gap-2 p-2 pl-3.5",
            inline && "min-w-0",
            approval && (inline || !showTarget) && "border-t border-border",
          )}
        >
          <textarea
            ref={inputRef}
            rows={1}
            aria-label={target?.placeholder ?? placeholder}
            placeholder={target?.placeholder ?? placeholder}
            title="Ctrl or ⌘ + Enter to send"
            value={text}
            disabled={disabled}
            onChange={(e) => update(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            className={cn(
              "field-sizing-content max-h-48 min-h-8 min-w-0 flex-1 resize-none bg-transparent py-1.5 font-sans text-[15px] leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-60 sm:text-sm",
              inline && approval && "[@media(max-height:22rem)]:h-8",
            )}
          />
          {onStop && (
            <Button
              type="button"
              size="icon"
              // While something waits for approval, Approve is the button to notice.
              variant={approval ? "secondary" : "default"}
              aria-label="Stop"
              title="Stop"
              onClick={onStop}
            >
              <Square className="size-3 fill-current" />
            </Button>
          )}
          {(!onStop || text.trim()) && (
            <Button
              type="submit"
              size="icon"
              variant={text.trim() ? "default" : "secondary"}
              disabled={!text.trim() || disabled || mustChoose}
              aria-label="Send"
              title="Send (Ctrl or ⌘ + Enter)"
            >
              <ArrowUp className="size-4" />
            </Button>
          )}
        </div>
      </div>
      {hint && (
        <p className="border-t border-border px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
          {hint}
        </p>
      )}
    </form>
  );
}
