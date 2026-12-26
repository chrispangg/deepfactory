"use client";

import { FolderGit2, Plus, X } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type {
  CreateWorkspaceRequest,
  FactoryInfo,
  RunRepoSpec,
  WorkspaceFactoryChoice,
} from "@/types/api";

const FIELD_LABEL_CLASS = "block font-mono text-xs text-muted-foreground";
const SELECT_CLASS =
  "h-9 w-full rounded-[2px] border border-border bg-background px-2.5 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none [&>option]:bg-popover [&>option]:text-popover-foreground";

export function formatWorkspaceRepoLabel(repo: RunRepoSpec): string {
  const base =
    repo.owner && repo.name
      ? `${repo.owner}/${repo.name}`
      : repo.cloneUrl?.trim() || "repository";
  return repo.baseBranch ? `${base}@${repo.baseBranch}` : base;
}

export function parseRepoEntry(raw: string, baseBranch?: string): RunRepoSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const branch = baseBranch?.trim() || undefined;
  const ownerAndName = trimmed.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
  if (ownerAndName) {
    return {
      codeForge: "github",
      owner: ownerAndName[1],
      name: ownerAndName[2],
      ...(branch ? { baseBranch: branch } : {}),
    };
  }
  return {
    codeForge: "github",
    cloneUrl: trimmed,
    ...(branch ? { baseBranch: branch } : {}),
  };
}

function repoKey(repo: RunRepoSpec): string {
  if (repo.owner && repo.name) return `${repo.codeForge ?? "github"}:${repo.owner}/${repo.name}`;
  return `${repo.codeForge ?? "github"}:${repo.cloneUrl ?? ""}`;
}

export function NewWorkspaceDialog({
  open,
  onOpenChange,
  factory,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factory: FactoryInfo | undefined;
  onCreate: (payload: CreateWorkspaceRequest) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [instructions, setInstructions] = useState("");
  const [factoryChoice, setFactoryChoice] = useState<WorkspaceFactoryChoice>("auto");
  const [repos, setRepos] = useState<RunRepoSpec[]>([]);
  const [customRepo, setCustomRepo] = useState("");
  const [customBranch, setCustomBranch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameId = useId();
  const goalId = useId();
  const instructionsId = useId();
  const repoPickerId = useId();
  const customRepoId = useId();
  const factoryChoiceId = useId();

  const knownRepos = factory?.repositories ?? [];
  const attachedKeys = new Set(repos.map(repoKey));
  const availableFactoryRepos = knownRepos.filter(
    (repo) => !attachedKeys.has(`${repo.codeForge || "github"}:${repo.owner}/${repo.name}`),
  );

  const reset = () => {
    setName("");
    setGoal("");
    setInstructions("");
    setFactoryChoice("auto");
    setRepos([]);
    setCustomRepo("");
    setCustomBranch("");
    setError(null);
  };

  const addRepo = (repo: RunRepoSpec) => {
    const key = repoKey(repo);
    setRepos((current) => (current.some((item) => repoKey(item) === key) ? current : [...current, repo]));
  };

  const handleAddCustomRepo = () => {
    const parsed = parseRepoEntry(customRepo, customBranch);
    if (!parsed) return;
    addRepo(parsed);
    setCustomRepo("");
    setCustomBranch("");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Workspace name is required.");
      return;
    }
    const pendingRepo = parseRepoEntry(customRepo, customBranch);
    const nextRepos = pendingRepo
      ? repos.some((item) => repoKey(item) === repoKey(pendingRepo))
        ? repos
        : [...repos, pendingRepo]
      : repos;

    setSubmitting(true);
    setError(null);
    try {
      const ok = await onCreate({
        name: trimmedName,
        ...(goal.trim() ? { goal: goal.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        repos: nextRepos,
        factoryChoice,
      });
      if (ok) {
        reset();
        onOpenChange(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            Start an always-available Foreman coordinator with zero YAML. Attach 0, 1, or multiple repositories.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>
              Workspace name
            </label>
            <Input
              id={nameId}
              autoFocus
              required
              placeholder="e.g. storefront, payments-api, or q1-notes"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={submitting}
              className="font-mono text-xs"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={customRepoId} className={FIELD_LABEL_CLASS}>
                Repositories (0 or more)
              </label>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {repos.length} attached
              </span>
            </div>

            {repos.length > 0 ? (
              <ul aria-label="Attached repositories" className="flex flex-wrap gap-1.5">
                {repos.map((repo, index) => {
                  const label = formatWorkspaceRepoLabel(repo);
                  return (
                    <li
                      key={`${repoKey(repo)}-${index}`}
                      className="inline-flex items-center gap-1.5 rounded-[2px] border border-border bg-secondary px-2 py-1 font-mono text-[11px] text-foreground"
                    >
                      <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="max-w-[16rem] truncate">{label}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${label}`}
                        onClick={() => setRepos((current) => current.filter((_, i) => i !== index))}
                        className="rounded-[2px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
                      >
                        <X className="size-3" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="rounded-[2px] border border-dashed border-border px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
                No repositories attached (docs, planning, or research workspace).
              </p>
            )}

            {availableFactoryRepos.length > 0 && (
              <div>
                <label htmlFor={repoPickerId} className="sr-only">
                  Add a factory repository
                </label>
                <select
                  id={repoPickerId}
                  value=""
                  disabled={submitting}
                  onChange={(e) => {
                    const selected = availableFactoryRepos.find(
                      (r) => `${r.owner}/${r.name}` === e.target.value,
                    );
                    if (!selected) return;
                    addRepo({
                      codeForge: (selected.codeForge as RunRepoSpec["codeForge"]) ?? "github",
                      owner: selected.owner,
                      name: selected.name,
                    });
                  }}
                  className={SELECT_CLASS}
                >
                  <option value="">Add a repository from factory...</option>
                  {availableFactoryRepos.map((repo) => (
                    <option key={`${repo.owner}/${repo.name}`} value={`${repo.owner}/${repo.name}`}>
                      {repo.owner}/{repo.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id={customRepoId}
                placeholder="owner/repo or https://github.com/..."
                value={customRepo}
                onChange={(e) => setCustomRepo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddCustomRepo();
                  }
                }}
                disabled={submitting}
                className="flex-1 font-mono text-xs"
              />
              <Input
                aria-label="Base branch (optional)"
                placeholder="branch (default)"
                value={customBranch}
                onChange={(e) => setCustomBranch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddCustomRepo();
                  }
                }}
                disabled={submitting}
                className="font-mono text-xs sm:w-32"
              />
              <Button
                type="button"
                variant="outline"
                disabled={!customRepo.trim() || submitting}
                onClick={handleAddCustomRepo}
                className="shrink-0 font-mono text-xs"
              >
                <Plus className="size-3.5" aria-hidden />
                Add
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor={goalId} className={FIELD_LABEL_CLASS}>
              Goal (optional)
            </label>
            <Input
              id={goalId}
              placeholder="What this workspace is focused on"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              disabled={submitting}
              className="font-sans text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={instructionsId} className={FIELD_LABEL_CLASS}>
              Standing instructions (optional)
            </label>
            <Textarea
              id={instructionsId}
              rows={3}
              placeholder="Conventions, testing expectations, or PR preferences for Foreman..."
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              disabled={submitting}
              className="font-sans text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={factoryChoiceId} className={FIELD_LABEL_CLASS}>
              Factory source
            </label>
            <select
              id={factoryChoiceId}
              value={factoryChoice}
              onChange={(e) => setFactoryChoice(e.target.value as WorkspaceFactoryChoice)}
              disabled={submitting}
              className={SELECT_CLASS}
            >
              <option value="auto">Auto (use repo factory/ when present)</option>
              <option value="server">Server factory</option>
              <option value="repo">Repository factory only</option>
            </select>
          </div>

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
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting ? "Creating..." : "Create workspace"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
