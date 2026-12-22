"use client";

import { Loader2, Play, Sparkles } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

interface RunTaskDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stageNames: string[];
  stateStoreLabel?: string;
  onSubmit: (prompt: string, startStage?: string) => Promise<void>;
}

const PRESET_PROMPTS = [
  {
    label: "Schema Migration (Triggers Gate)",
    prompt: "Add database schema migration for user billing preferences with rollback SQL",
  },
  {
    label: "Idempotent Webhook Fix",
    prompt: "Make Stripe webhook ingestion idempotent with delivery ID deduplication",
  },
];

export function RunTaskDialog({
  open,
  onOpenChange,
  stageNames,
  stateStoreLabel,
  onSubmit,
}: RunTaskDialogProps) {
  const [prompt, setPrompt] = useState(PRESET_PROMPTS[0]!.prompt);
  const [startStage, setStartStage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(prompt.trim(), startStage || undefined);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Play className="h-4 w-4 text-emerald-400" />
            Launch Blueprint Task
          </DialogTitle>
          <DialogDescription className="text-xs text-zinc-400">
            Creates a durable task snapshot in {stateStoreLabel ?? "the configured StateStore"} and
            executes stages through the configured SandboxProvider and HarnessAdapter.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-zinc-300" htmlFor="task-prompt-input">
                Task Prompt
              </label>
              <div className="flex flex-wrap gap-1.5">
                {PRESET_PROMPTS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setPrompt(preset.prompt)}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-600 hover:text-white"
                  >
                    <Sparkles className="h-2.5 w-2.5 text-amber-400" />
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <Textarea
              id="task-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the engineering task for the factory..."
              className="min-h-[96px] bg-zinc-900/90 text-sm"
            />
          </div>

          {stageNames.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="start-stage-select">
                Entry Stage (optional)
              </label>
              <select
                id="start-stage-select"
                value={startStage}
                onChange={(e) => setStartStage(e.target.value)}
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              >
                <option value="">Default Blueprint start ({stageNames[0]})</option>
                {stageNames.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting || !prompt.trim()}
              className="bg-emerald-600 text-white hover:bg-emerald-500"
            >
              {submitting ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  Running Blueprint...
                </>
              ) : (
                <>
                  <Play className="mr-1.5 h-3.5 w-3.5" />
                  Run Task
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
