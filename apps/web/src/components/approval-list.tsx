import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { GateRecord } from "@/types/api";
import { Markdown } from "./markdown";

export interface OpenApproval {
  gate: GateRecord;
  /** The groups and name of the stage that waits. */
  label: string;
  areChangesShown: boolean;
}

/** Every open approval. Stages or child Blueprints that run at the same time can each wait for their own answer. */
export function ApprovalList({
  approvals,
  note,
  alwaysShowLabels = false,
  canApprove = true,
  canAskForChanges = true,
  readOnlyNote,
  onApprove,
  onAskForChanges,
  onToggleChanges,
}: {
  approvals: OpenApproval[];
  /** What goes on in the meantime. */
  note?: string;
  /** Always show each approval's label heading and "Ask for changes" button even when only one gate is open. */
  alwaysShowLabels?: boolean;
  /** False for roles that can read gates but not answer them. */
  canApprove?: boolean;
  /** False when the account cannot send a revision note from the composer. */
  canAskForChanges?: boolean;
  /** Shown above the gates when this account's role cannot approve them. */
  readOnlyNote?: string;
  onApprove: (gate: GateRecord) => void;
  onAskForChanges: (gate: GateRecord) => void;
  onToggleChanges: (gate: GateRecord) => void;
}) {
  const areSeveral = approvals.length > 1;
  const showLabels = areSeveral || alwaysShowLabels;
  // A single decision can keep its buttons in reach while a long prompt scrolls.
  // For a list, keep each prompt and its own actions together in the same scroll area.
  const single = !areSeveral && !readOnlyNote;
  return (
    <div
      className={cn(
        "@container max-h-[45dvh] overflow-y-auto bg-signal-surface",
        single && "flex min-h-0 flex-col",
      )}
    >
      {readOnlyNote && (
        <p className="border-b border-border px-4 py-2 font-mono text-xs text-muted-foreground">
          {readOnlyNote}
        </p>
      )}
      {areSeveral && note && (
        <p className="border-b border-border px-4 py-2 font-mono text-xs text-muted-foreground">
          {note}
        </p>
      )}
      <ul
        aria-label="Approvals"
        className={cn("divide-y divide-border", single && "flex min-h-0 flex-col")}
      >
        {approvals.map(({ gate, label, areChangesShown }) => (
          <li
            key={gate.id}
            aria-label={label}
            className={cn(
              "flex flex-col gap-3 px-4",
              areSeveral ? "py-3" : "py-3.5",
              single &&
                "min-h-0 [@media(max-height:40rem)]:gap-2 [@media(max-height:40rem)]:px-3 [@media(max-height:40rem)]:py-2",
            )}
          >
            <div
              className={cn(single && "min-h-0 overflow-y-auto", single && showLabels && "min-h-12")}
            >
              {showLabels && (
                <h3 className="mb-1 font-mono text-xs font-semibold text-signal-text">{label}</h3>
              )}
              <Markdown text={gate.prompt} />
              {!areSeveral && note && (
                <p className="mt-1 font-mono text-xs text-muted-foreground">{note}</p>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 @max-[22rem]:gap-1 max-sm:[&>*]:flex-1 @max-[22rem]:[&>*]:px-1.5 @max-[22rem]:[&>*]:font-sans">
              <Button
                variant="outline"
                className="px-3 text-xs"
                aria-label={areSeveral ? `See changes: ${label}` : undefined}
                aria-expanded={areChangesShown}
                onClick={() => onToggleChanges(gate)}
              >
                {areChangesShown ? "Hide changes" : "See changes"}
              </Button>
              {showLabels && canAskForChanges && (
                <Button
                  variant="outline"
                  className="px-3 text-xs"
                  aria-label={areSeveral ? `Ask for changes: ${label}` : undefined}
                  onClick={() => onAskForChanges(gate)}
                >
                  Ask for changes
                </Button>
              )}
              {canApprove && (
                <Button
                  variant="signal"
                  className="px-3 text-xs font-semibold"
                  aria-label={areSeveral ? `Approve: ${label}` : undefined}
                  onClick={() => onApprove(gate)}
                >
                  Approve
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
