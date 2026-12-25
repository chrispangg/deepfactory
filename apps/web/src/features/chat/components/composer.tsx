import { ArrowUp, Square } from "lucide-react";
import { type FormEvent, type ReactNode, type RefObject, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** What you typed in each chat, kept while you look at another one. */
const drafts = new Map<string, string>();

export function Composer({
  chatId,
  inputRef,
  placeholder,
  disabled = false,
  hint,
  approval,
  onSend,
  onStop,
}: {
  chatId: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  placeholder: string;
  disabled?: boolean;
  hint?: ReactNode;
  /** The question and buttons shown above the box while an agent waits for an answer. */
  approval?: ReactNode;
  /** Resolves to false when the message didn't go through, so the text comes back. */
  onSend: (text: string) => Promise<boolean>;
  onStop?: () => void;
}) {
  const [text, setText] = useState(() => drafts.get(chatId) ?? "");
  const update = (next: string) => {
    setText(next);
    if (next) drafts.set(chatId, next);
    else drafts.delete(chatId);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const message = text.trim();
    if (!message || disabled) return;
    update("");
    if (await onSend(message)) return;
    const typedSince = drafts.get(chatId);
    update(typedSince ? `${message}\n\n${typedSince}` : message);
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label="Message"
      className={cn(
        "rounded-[2px] border bg-card transition-colors",
        approval
          ? "border-signal focus-within:border-signal"
          : "border-border focus-within:border-foreground",
      )}
    >
      {approval}
      <div className={cn("flex items-end gap-2 p-2 pl-3.5", approval && "border-t border-border")}>
        <textarea
          ref={inputRef}
          rows={1}
          aria-label={placeholder}
          placeholder={placeholder}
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
          className="field-sizing-content max-h-48 min-h-8 flex-1 resize-none bg-transparent py-1.5 font-sans text-[15px] leading-5 text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-60 sm:text-sm"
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
            disabled={!text.trim() || disabled}
            aria-label="Send"
            title="Send (Ctrl or ⌘ + Enter)"
          >
            <ArrowUp className="size-4" />
          </Button>
        )}
      </div>
      {hint && <p className="border-t border-border px-3.5 py-2 font-mono text-[11px] text-muted-foreground">{hint}</p>}
    </form>
  );
}
