"use client";

import { Bot, GitBranch, Loader2, Sparkles } from "lucide-react";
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
import type { FactoryInfo, RunRepoSpec } from "@/types/api";

interface LaunchAgentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factory: FactoryInfo;
  onSubmit: (payload: {
    prompt: string;
    title?: string;
    worker?: string;
    harness?: string;
    model?: string;
    runner?: string;
    repo?: RunRepoSpec;
    triggerSource?: string;
  }) => Promise<void>;
}

export function LaunchAgentDialog({
  open,
  onOpenChange,
  factory,
  onSubmit,
}: LaunchAgentDialogProps) {
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [repoChoice, setRepoChoice] = useState<string>("none");
  const [customRepo, setCustomRepo] = useState("");
  const [baseBranch, setBaseBranch] = useState("main");
  const [worker, setWorker] = useState("");
  const [harness, setHarness] = useState("");
  const [model, setModel] = useState("");
  const [runner, setRunner] = useState("");
  const [autoCreatePr, setAutoCreatePr] = useState(false);
  const [prDraft, setPrDraft] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const workerNames = Object.keys(factory.workers);
  const runnerNames = Object.keys(factory.runners);

  const buildRepoSpec = (): RunRepoSpec | undefined => {
    if (repoChoice === "none") return undefined;
    if (repoChoice === "custom") {
      const trimmed = customRepo.trim();
      if (!trimmed) return undefined;
      const ownerRepo = trimmed.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
      if (ownerRepo) {
        return {
          codeForge: "github",
          owner: ownerRepo[1]!,
          name: ownerRepo[2]!,
          baseBranch: baseBranch.trim() || "main",
          autoCreatePr,
          prDraft,
        };
      }
      return {
        codeForge: "github",
        cloneUrl: trimmed,
        baseBranch: baseBranch.trim() || "main",
        autoCreatePr,
        prDraft,
      };
    }

    const found = factory.repositories.find((r) => `${r.owner}/${r.name}` === repoChoice);
    if (!found) return undefined;
    return {
      codeForge: (found.codeForge as RunRepoSpec["codeForge"]) ?? "github",
      owner: found.owner,
      name: found.name,
      baseBranch: baseBranch.trim() || "main",
      autoCreatePr,
      prDraft,
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        prompt: prompt.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(worker ? { worker } : {}),
        ...(harness ? { harness } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(runner ? { runner } : {}),
        ...(buildRepoSpec() ? { repo: buildRepoSpec() } : {}),
        triggerSource: "web",
      });
      setPrompt("");
      setTitle("");
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Bot className="h-4 w-4 text-emerald-400" />
            Launch Cloud Agent Run
          </DialogTitle>
          <DialogDescription className="text-xs text-zinc-400">
            Queues an autonomous coding agent in an isolated sandbox with workspace snapshots,
            live event streaming, follow-up turns, and optional PR delivery.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-prompt-input">
                Prompt
              </label>
              <button
                type="button"
                onClick={() =>
                  setPrompt(
                    "Inspect the repository, add comprehensive unit tests for edge cases, and summarize any bugs found.",
                  )
                }
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-600 hover:text-white"
              >
                <Sparkles className="h-2.5 w-2.5 text-amber-400" />
                Example prompt
              </button>
            </div>
            <Textarea
              id="agent-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="What should the cloud agent build, debug, or refactor?"
              className="min-h-[96px] bg-zinc-900/90 text-sm"
              required
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-title-input">
                Run Title (optional)
              </label>
              <input
                id="agent-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Auto-derived from prompt"
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-harness-select">
                Coding Harness
              </label>
              <select
                id="agent-harness-select"
                value={harness}
                onChange={(e) => setHarness(e.target.value)}
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              >
                <option value="">Auto (runtime / worker default)</option>
                <option value="claude-code">claude-code</option>
                <option value="codex">codex</option>
                <option value="mock">mock (dry-run)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-worker-select">
                Worker Preset
              </label>
              <select
                id="agent-worker-select"
                value={worker}
                onChange={(e) => setWorker(e.target.value)}
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              >
                <option value="">Default ({factory.foreman})</option>
                {workerNames.map((w) => (
                  <option key={w} value={w}>
                    {w}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-runner-select">
                Runner
              </label>
              <select
                id="agent-runner-select"
                value={runner}
                onChange={(e) => setRunner(e.target.value)}
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              >
                <option value="">Worker default</option>
                {runnerNames.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-zinc-300" htmlFor="agent-model-input">
                Model (optional)
              </label>
              <input
                id="agent-model-input"
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="e.g. claude-sonnet-4-5"
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              />
            </div>
          </div>

          {/* Git Repository Section */}
          <div className="rounded-lg border border-zinc-800/90 bg-zinc-900/40 p-3 space-y-3">
            <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
              <GitBranch className="h-3.5 w-3.5 text-zinc-400" />
              Repository Workspace (optional)
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px]">
              <select
                aria-label="Repository"
                value={repoChoice}
                onChange={(e) => setRepoChoice(e.target.value)}
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              >
                <option value="none">No repo (ephemeral scratch workspace)</option>
                {factory.repositories.map((r) => {
                  const key = `${r.owner}/${r.name}`;
                  return (
                    <option key={key} value={key}>
                      {r.codeForge}:{key}
                    </option>
                  );
                })}
                <option value="custom">Custom GitHub repo or clone URL...</option>
              </select>

              <input
                type="text"
                aria-label="Base branch"
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                disabled={repoChoice === "none"}
                placeholder="main"
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 disabled:opacity-40 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              />
            </div>

            {repoChoice === "custom" && (
              <input
                type="text"
                value={customRepo}
                onChange={(e) => setCustomRepo(e.target.value)}
                placeholder="owner/repo or https://github.com/owner/repo.git"
                className="flex h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1 font-mono text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500"
              />
            )}

            {repoChoice !== "none" && (
              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-zinc-300">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoCreatePr}
                    onChange={(e) => setAutoCreatePr(e.target.checked)}
                    className="rounded border-zinc-700 bg-zinc-900 accent-emerald-500"
                  />
                  Push branch &amp; open Pull Request on completion
                </label>
                {autoCreatePr && (
                  <label className="inline-flex items-center gap-2 cursor-pointer text-zinc-400">
                    <input
                      type="checkbox"
                      checked={prDraft}
                      onChange={(e) => setPrDraft(e.target.checked)}
                      className="rounded border-zinc-700 bg-zinc-900 accent-emerald-500"
                    />
                    Open as draft PR
                  </label>
                )}
              </div>
            )}
          </div>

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
                  Queuing Run...
                </>
              ) : (
                <>
                  <Bot className="mr-1.5 h-3.5 w-3.5" />
                  Launch Cloud Run
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
