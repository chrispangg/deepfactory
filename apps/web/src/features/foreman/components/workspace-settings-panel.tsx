"use client";

import { FolderGit2, Plus, X } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  formatWorkspaceRepoLabel,
  parseRepoEntry,
} from "@/components/new-workspace-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type {
  FactoryInfo,
  RunRepoSpec,
  UpdateWorkspaceRequest,
  WorkspaceFactoryChoice,
  WorkspaceRecord,
  WorkspaceStatus,
} from "@/types/api";

const FIELD_LABEL_CLASS = "block font-mono text-xs text-muted-foreground";
const SELECT_CLASS =
  "h-9 w-full rounded-[2px] border border-border bg-background px-2.5 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

function repoKey(repo: RunRepoSpec): string {
  if (repo.owner && repo.name) return `${repo.codeForge ?? "github"}:${repo.owner}/${repo.name}`;
  return `${repo.codeForge ?? "github"}:${repo.cloneUrl ?? ""}`;
}

export function WorkspaceSettingsPanel({
  workspace,
  factory,
  canWrite,
  onSave,
}: {
  workspace: WorkspaceRecord;
  factory: FactoryInfo | undefined;
  canWrite: boolean;
  onSave: (patch: UpdateWorkspaceRequest) => Promise<boolean>;
}) {
  const [name, setName] = useState(workspace.name);
  const [goal, setGoal] = useState(workspace.goal ?? "");
  const [instructions, setInstructions] = useState(workspace.instructions ?? "");
  const [repos, setRepos] = useState<RunRepoSpec[]>(workspace.repos);
  const [factoryChoice, setFactoryChoice] = useState<WorkspaceFactoryChoice>(
    workspace.factoryChoice,
  );
  const [status, setStatus] = useState<WorkspaceStatus>(workspace.status);
  const [customRepo, setCustomRepo] = useState("");
  const [customBranch, setCustomBranch] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState(false);

  const nameId = useId();
  const goalId = useId();
  const instructionsId = useId();
  const repoPickerId = useId();
  const customRepoId = useId();
  const factoryChoiceId = useId();
  const statusId = useId();

  useEffect(() => {
    setName(workspace.name);
    setGoal(workspace.goal ?? "");
    setInstructions(workspace.instructions ?? "");
    setRepos(workspace.repos);
    setFactoryChoice(workspace.factoryChoice);
    setStatus(workspace.status);
  }, [workspace]);

  const knownRepos = factory?.repositories ?? [];
  const attachedKeys = new Set(repos.map(repoKey));
  const availableFactoryRepos = knownRepos.filter(
    (repo) => !attachedKeys.has(`${repo.codeForge || "github"}:${repo.owner}/${repo.name}`),
  );

  const addRepo = (repo: RunRepoSpec) => {
    const key = repoKey(repo);
    setRepos((current) =>
      current.some((item) => repoKey(item) === key) ? current : [...current, repo],
    );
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
    if (!canWrite || !name.trim()) return;
    setSaving(true);
    setSavedNote(false);
    const ok = await onSave({
      name: name.trim(),
      goal: goal.trim() ? goal.trim() : null,
      instructions: instructions.trim() ? instructions.trim() : null,
      repos,
      factoryChoice,
      status,
      expectedVersion: workspace.version,
    });
    setSaving(false);
    if (ok) {
      setSavedNote(true);
      window.setTimeout(() => setSavedNote(false), 3_000);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4 p-4">
      <div className="space-y-1.5">
        <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>
          Workspace name
        </label>
        <Input
          id={nameId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={!canWrite || saving}
          className="font-mono text-xs"
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor={statusId} className={FIELD_LABEL_CLASS}>
          Status
        </label>
        <select
          id={statusId}
          value={status}
          onChange={(e) => setStatus(e.target.value as WorkspaceStatus)}
          disabled={!canWrite || saving}
          className={SELECT_CLASS}
        >
          <option value="active">Active (responds to messages and wakes)</option>
          <option value="paused">Paused (queues wakes without running)</option>
          <option value="archived">Archived (read-only)</option>
        </select>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label htmlFor={customRepoId} className={FIELD_LABEL_CLASS}>
            Repositories (0..N)
          </label>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {repos.length}
          </span>
        </div>

        {repos.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {repos.map((repo, index) => {
              const label = formatWorkspaceRepoLabel(repo);
              return (
                <li
                  key={`${repoKey(repo)}-${index}`}
                  className="inline-flex items-center gap-1.5 rounded-[2px] border border-border bg-secondary px-2 py-1 font-mono text-[11px] text-foreground"
                >
                  <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="max-w-[14rem] truncate">{label}</span>
                  {canWrite && (
                    <button
                      type="button"
                      aria-label={`Remove ${label}`}
                      onClick={() => setRepos((current) => current.filter((_, i) => i !== index))}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="font-mono text-[11px] text-muted-foreground">No repositories attached.</p>
        )}

        {canWrite && availableFactoryRepos.length > 0 && (
          <div>
            <label htmlFor={repoPickerId} className="sr-only">
              Add factory repository
            </label>
            <select
              id={repoPickerId}
              value=""
              disabled={saving}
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
              <option value="">Add from factory...</option>
              {availableFactoryRepos.map((repo) => (
                <option key={`${repo.owner}/${repo.name}`} value={`${repo.owner}/${repo.name}`}>
                  {repo.owner}/{repo.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {canWrite && (
          <div className="flex gap-1.5">
            <Input
              id={customRepoId}
              placeholder="owner/repo"
              value={customRepo}
              onChange={(e) => setCustomRepo(e.target.value)}
              disabled={saving}
              className="flex-1 font-mono text-xs"
            />
            <Input
              aria-label="Base branch"
              placeholder="branch"
              value={customBranch}
              onChange={(e) => setCustomBranch(e.target.value)}
              disabled={saving}
              className="w-24 font-mono text-xs"
            />
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label="Add repository"
              disabled={!customRepo.trim() || saving}
              onClick={handleAddCustomRepo}
            >
              <Plus className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <label htmlFor={goalId} className={FIELD_LABEL_CLASS}>
          Goal
        </label>
        <Input
          id={goalId}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          disabled={!canWrite || saving}
          placeholder="Workspace focus"
          className="font-sans text-xs"
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor={instructionsId} className={FIELD_LABEL_CLASS}>
          Standing instructions
        </label>
        <Textarea
          id={instructionsId}
          rows={4}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          disabled={!canWrite || saving}
          placeholder="Durable rules and preferences for Foreman..."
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
          disabled={!canWrite || saving}
          className={SELECT_CLASS}
        >
          <option value="auto">Auto (repo factory if present)</option>
          <option value="server">Server factory</option>
          <option value="repo">Repository factory only</option>
        </select>
      </div>

      {canWrite && (
        <div className="flex items-center gap-3 pt-1">
          <Button type="submit" disabled={!name.trim() || saving} className="text-xs">
            {saving ? "Saving..." : "Save changes"}
          </Button>
          {savedNote && (
            <span role="status" className="font-mono text-xs text-status-ok">
              Saved
            </span>
          )}
        </div>
      )}

      <dl className="space-y-1 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground">
        <div className="flex justify-between gap-2">
          <dt>Workspace ID</dt>
          <dd className="text-foreground">{workspace.id}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt>Revision</dt>
          <dd className="text-foreground tabular-nums">v{workspace.version}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt>Wakes (window)</dt>
          <dd className="text-foreground tabular-nums">{workspace.wakeCountWindow}</dd>
        </div>
      </dl>
    </form>
  );
}
