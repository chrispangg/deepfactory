"use client";

import { Check, FolderKanban, Plus } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { WorkspaceSummaryItem } from "@/types/api";

export function MoveToWorkspaceDialog({
  open,
  onOpenChange,
  workspaces,
  currentWorkspaceId,
  itemLabel,
  onMove,
  onNewWorkspace,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaces: WorkspaceSummaryItem[];
  currentWorkspaceId?: string;
  itemLabel: string;
  onMove: (workspaceId: string) => Promise<boolean>;
  onNewWorkspace?: () => void;
}) {
  const activeWorkspaces = workspaces.filter((item) => item.workspace.status !== "archived");
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      activeWorkspaces.find((item) => item.workspace.id !== currentWorkspaceId)?.workspace.id ??
      activeWorkspaces[0]?.workspace.id ??
      "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSelectedId("");
      setError(null);
      return;
    }
    setError(null);
    setSelectedId((prev) => {
      if (prev && prev !== currentWorkspaceId && activeWorkspaces.some((item) => item.workspace.id === prev)) {
        return prev;
      }
      return (
        activeWorkspaces.find((item) => item.workspace.id !== currentWorkspaceId)?.workspace.id ??
        activeWorkspaces[0]?.workspace.id ??
        ""
      );
    });
  }, [open, currentWorkspaceId, workspaces]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedId) return;
    setSubmitting(true);
    setError(null);
    try {
      const ok = await onMove(selectedId);
      if (ok) onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Move run to workspace</DialogTitle>
          <DialogDescription>
            Attach &ldquo;{itemLabel}&rdquo; to a Factory Manager workspace so its status, approvals, and completion wakes appear there.
          </DialogDescription>
        </DialogHeader>

        {activeWorkspaces.length === 0 ? (
          <div className="space-y-3 py-2">
            <p className="font-mono text-xs text-muted-foreground">
              No active workspaces yet. Create one first to attach this run.
            </p>
            {onNewWorkspace && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onOpenChange(false);
                  onNewWorkspace();
                }}
              >
                <Plus className="size-3.5" aria-hidden />
                New workspace
              </Button>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 font-mono text-xs text-muted-foreground">
                Target workspace
              </legend>
              <div className="max-h-60 space-y-1.5 overflow-y-auto">
                {activeWorkspaces.map(({ workspace, activeRunsCount, activeTasksCount }) => {
                  const isCurrent = workspace.id === currentWorkspaceId;
                  const isSelected = workspace.id === selectedId;
                  const activeCount = activeRunsCount + activeTasksCount;
                  return (
                    <label
                      key={workspace.id}
                      className={cn(
                        "flex cursor-pointer items-center gap-2.5 rounded-[2px] border px-3 py-2 transition-colors",
                        isSelected
                          ? "border-signal bg-signal-surface text-foreground"
                          : "border-border bg-card text-foreground hover:bg-muted",
                      )}
                    >
                      <input
                        type="radio"
                        name="target-workspace"
                        value={workspace.id}
                        checked={isSelected}
                        onChange={() => setSelectedId(workspace.id)}
                        disabled={submitting}
                        className="sr-only"
                      />
                      <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-sans text-sm font-medium">
                          {workspace.name}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-muted-foreground">
                          {workspace.repos.length > 0
                            ? workspace.repos
                                .map((r) => (r.owner && r.name ? `${r.owner}/${r.name}` : r.cloneUrl))
                                .filter(Boolean)
                                .join(", ")
                            : "No repos"}
                          {activeCount > 0 ? ` · ${activeCount} active` : ""}
                        </span>
                      </span>
                      {isCurrent && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground uppercase">
                          Current
                        </span>
                      )}
                      {isSelected && <Check className="size-3.5 shrink-0 text-signal-text" aria-hidden />}
                    </label>
                  );
                })}
              </div>
            </fieldset>

            {error && (
              <p
                role="alert"
                className="rounded-[2px] border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
              >
                {error}
              </p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!selectedId || selectedId === currentWorkspaceId || submitting}
              >
                {submitting ? "Moving..." : "Move to workspace"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
