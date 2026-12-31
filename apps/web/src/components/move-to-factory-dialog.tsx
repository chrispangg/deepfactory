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
import type { FactorySummaryItem } from "@/types/api";

export function MoveToFactoryDialog({
  open,
  onOpenChange,
  factories,
  currentFactoryId,
  itemLabel,
  onMove,
  onNewFactory,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factories: FactorySummaryItem[];
  currentFactoryId?: string;
  itemLabel: string;
  onMove: (factoryId: string) => Promise<boolean>;
  onNewFactory?: () => void;
}) {
  const activeFactories = factories.filter((item) => item.factory.status !== "archived");
  const [selectedId, setSelectedId] = useState<string>(
    () =>
      activeFactories.find((item) => item.factory.id !== currentFactoryId)?.factory.id ??
      activeFactories[0]?.factory.id ??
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
      if (prev && prev !== currentFactoryId && activeFactories.some((item) => item.factory.id === prev)) {
        return prev;
      }
      return (
        activeFactories.find((item) => item.factory.id !== currentFactoryId)?.factory.id ??
        activeFactories[0]?.factory.id ??
        ""
      );
    });
  }, [open, currentFactoryId, factories]);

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
          <DialogTitle>Move run to factory</DialogTitle>
          <DialogDescription>
            Attach &ldquo;{itemLabel}&rdquo; to a Factory Manager factory so its status, approvals, and completion wakes appear there.
          </DialogDescription>
        </DialogHeader>

        {activeFactories.length === 0 ? (
          <div className="space-y-3 py-2">
            <p className="font-mono text-xs text-muted-foreground">
              No active factories yet. Create one first to attach this run.
            </p>
            {onNewFactory && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onOpenChange(false);
                  onNewFactory();
                }}
              >
                <Plus className="size-3.5" aria-hidden />
                New factory
              </Button>
            )}
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 font-mono text-xs text-muted-foreground">
                Target factory
              </legend>
              <div className="max-h-60 space-y-1.5 overflow-y-auto">
                {activeFactories.map(({ factory, activeRunsCount, activeBlueprintRunsCount }) => {
                  const isCurrent = factory.id === currentFactoryId;
                  const isSelected = factory.id === selectedId;
                  const activeCount = activeRunsCount + activeBlueprintRunsCount;
                  return (
                    <label
                      key={factory.id}
                      className={cn(
                        "flex cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 transition-colors",
                        isSelected
                          ? "border-signal bg-signal-surface text-foreground"
                          : "border-border bg-card text-foreground hover:bg-muted",
                      )}
                    >
                      <input
                        type="radio"
                        name="target-factory"
                        value={factory.id}
                        checked={isSelected}
                        onChange={() => setSelectedId(factory.id)}
                        disabled={submitting}
                        className="sr-only"
                      />
                      <FolderKanban className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-sans text-sm font-medium">
                          {factory.name}
                        </span>
                        <span className="block truncate font-mono text-[11px] text-muted-foreground">
                          {factory.repos.length > 0
                            ? factory.repos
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
                className="rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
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
                disabled={!selectedId || selectedId === currentFactoryId || submitting}
              >
                {submitting ? "Moving..." : "Move to factory"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
