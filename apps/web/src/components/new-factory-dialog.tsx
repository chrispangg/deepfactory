"use client";

import { ChevronRight, FolderGit2, Lock, Plus, X } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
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
  CreateFactoryRequest,
  FactoryInfo,
  OrganizationRecord,
  TeamRecord,
  RunRepoSpec,
  FactoryDefinitionMode,
} from "@/types/api";

const FIELD_LABEL_CLASS = "block font-mono text-xs text-muted-foreground uppercase tracking-wider";
const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none [&>option]:bg-popover [&>option]:text-popover-foreground";

const PICKER_NONE = "__none__";
const PICKER_CUSTOM = "__custom__";

export function formatFactoryRepoLabel(repo: RunRepoSpec): string {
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

function splitGoalAndInstructions(raw: string): { goal?: string; instructions?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] ?? trimmed;
  const goal = firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
  return {
    goal,
    instructions: trimmed,
  };
}

export function NewFactoryDialog({
  open,
  onOpenChange,
  factory,
  organizations = [],
  teams = [],
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  factory: FactoryInfo | undefined;
  organizations?: OrganizationRecord[];
  teams?: TeamRecord[];
  onCreate: (payload: CreateFactoryRequest) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [goalAndInstructions, setGoalAndInstructions] = useState("");
  const [organizationId, setOrganizationId] = useState("");
  const [teamId, setTeamId] = useState("");
  const [definitionMode, setDefinitionMode] = useState<FactoryDefinitionMode>("auto");
  const [definitionName, setDefinitionName] = useState("");
  const [repos, setRepos] = useState<RunRepoSpec[]>([]);
  const [pickerValue, setPickerValue] = useState<string>(PICKER_NONE);
  const [showCustomInput, setShowCustomInput] = useState(false);
  const [customRepo, setCustomRepo] = useState("");
  const [customBranch, setCustomBranch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameId = useId();
  const repoPickerId = useId();
  const customRepoId = useId();
  const goalInstructionsId = useId();
  const factoryChoiceId = useId();
  const definitionNameId = useId();
  const organizationIdField = useId();
  const teamIdField = useId();

  useEffect(() => {
    if (!open) return;
    setOrganizationId("");
    setTeamId("");
  }, [open]);

  const knownRepos = factory?.repositories ?? [];
  const attachedKeys = new Set(repos.map(repoKey));
  const availableFactoryRepos = knownRepos.filter(
    (repo) => !attachedKeys.has(`${repo.codeForge || "github"}:${repo.owner}/${repo.name}`),
  );

  const reset = () => {
    setName("");
    setGoalAndInstructions("");
    setDefinitionMode("auto");
    setDefinitionName("");
    setRepos([]);
    setOrganizationId("");
    setTeamId("");
    setPickerValue(PICKER_NONE);
    setShowCustomInput(false);
    setCustomRepo("");
    setCustomBranch("");
    setError(null);
  };

  const addRepo = (repo: RunRepoSpec) => {
    const key = repoKey(repo);
    setRepos((current) =>
      current.some((item) => repoKey(item) === key) ? current : [...current, repo],
    );
  };

  const handlePickerChange = (value: string) => {
    if (value === PICKER_NONE) {
      setPickerValue(PICKER_NONE);
      if (repos.length <= 1) {
        setRepos([]);
        setShowCustomInput(false);
      }
      return;
    }
    if (value === PICKER_CUSTOM) {
      setPickerValue(PICKER_CUSTOM);
      setShowCustomInput(true);
      return;
    }
    const selected = knownRepos.find((r) => `${r.owner}/${r.name}` === value);
    if (!selected) return;
    const spec: RunRepoSpec = {
      codeForge: (selected.codeForge as RunRepoSpec["codeForge"]) ?? "github",
      owner: selected.owner,
      name: selected.name,
    };
    if (repos.length === 0) {
      setRepos([spec]);
      setPickerValue(value);
    } else {
      addRepo(spec);
      setPickerValue(PICKER_NONE);
    }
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
      setError("Factory name is required.");
      return;
    }
    const pendingRepo = parseRepoEntry(customRepo, customBranch);
    const nextRepos = pendingRepo
      ? repos.some((item) => repoKey(item) === repoKey(pendingRepo))
        ? repos
        : [...repos, pendingRepo]
      : repos;

    const { goal, instructions } = splitGoalAndInstructions(goalAndInstructions);

    setSubmitting(true);
    setError(null);
    try {
      const ok = await onCreate({
        name: trimmedName,
        ...(goal ? { goal } : {}),
        ...(instructions ? { instructions } : {}),
        repos: nextRepos,
        definitionMode,
        ...(organizationId ? { organizationId } : {}),
        ...(teamId ? { teamId } : {}),
        ...(definitionName.trim() ? { definitionName: definitionName.trim() } : {}),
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

  const showSinglePickerValue =
    repos.length === 0
      ? showCustomInput
        ? PICKER_CUSTOM
        : PICKER_NONE
      : repos.length === 1 && !showCustomInput
        ? (() => {
            const first = repos[0]!;
            const match = knownRepos.find(
              (r) => r.owner === first.owner && r.name === first.name,
            );
            return match ? `${match.owner}/${match.name}` : pickerValue;
          })()
        : PICKER_NONE;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) setError(null);
        onOpenChange(next);
      }}
    >
      <DialogContent className="border-2 border-border-strong sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="font-display text-[28px] font-normal tracking-normal">
            New factory
          </DialogTitle>
          <DialogDescription className="font-sans text-xs text-muted-foreground">
            Factory Manager workspace · 0..N repos.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Field 1: Name */}
          <div className="space-y-1.5">
            <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>
              Name
            </label>
            <Input
              id={nameId}
              autoFocus
              required
              placeholder="e.g. storefront, payments-api, or q1-rfcs"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={submitting}
              className="font-mono text-xs"
            />
          </div>

          <div
            data-testid="new-factory-privacy-cue"
            className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2"
          >
            <Lock className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <div className="space-y-0.5">
              <p className="font-mono text-xs font-semibold text-foreground">
                {organizationId || teamId ? "Shared with your organization/team" : "Private — only you"}
              </p>
              <p className="font-mono text-[10px] leading-snug text-muted-foreground">
                {organizationId || teamId
                  ? "You can still manage members and invitations after creating it."
                  : "No organization or team is required. Add members, invitations, or an organization/team later to share it."}
              </p>
            </div>
          </div>

          {(organizations.length > 0 || teams.length > 0) && (
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor={organizationIdField} className={FIELD_LABEL_CLASS}>
                  Organization (optional)
                </label>
                <select
                  id={organizationIdField}
                  value={organizationId}
                  onChange={(e) => {
                    setOrganizationId(e.target.value);
                    setTeamId("");
                  }}
                  disabled={submitting}
                  className={SELECT_CLASS}
                >
                  <option value="">No organization — private</option>
                  {organizations.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor={teamIdField} className={FIELD_LABEL_CLASS}>
                  Team (optional)
                </label>
                <select
                  id={teamIdField}
                  value={teamId}
                  onChange={(e) => setTeamId(e.target.value)}
                  disabled={submitting || !organizationId}
                  className={SELECT_CLASS}
                >
                  <option value="">No team</option>
                  {teams
                    .filter((team) => !organizationId || team.organizationId === organizationId)
                    .map((team) => (
                      <option key={team.id} value={team.id}>
                        {team.name}
                      </option>
                    ))}
                </select>
              </div>
            </div>
          )}

          {/* Field 2: Repository(s) — default single picker with None + multi-repo support */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={repoPickerId} className={FIELD_LABEL_CLASS}>
                Repository(s)
              </label>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {repos.length === 0 ? "None" : `${repos.length} attached`}
              </span>
            </div>

            <select
              id={repoPickerId}
              value={showSinglePickerValue}
              disabled={submitting}
              onChange={(e) => handlePickerChange(e.target.value)}
              className={SELECT_CLASS}
            >
              <option value={PICKER_NONE}>
                {repos.length === 0
                  ? "None — docs, planning, or research factory"
                  : "Add another repository from factory definition..."}
              </option>
              {(repos.length <= 1 ? knownRepos : availableFactoryRepos).map((repo) => (
                <option
                  key={`${repo.owner}/${repo.name}`}
                  value={`${repo.owner}/${repo.name}`}
                >
                  {repo.owner}/{repo.name}
                </option>
              ))}
              <option value={PICKER_CUSTOM}>Custom repository (owner/repo or URL)...</option>
            </select>

            {repos.length > 0 && (
              <ul aria-label="Attached repositories" className="flex flex-wrap gap-1.5">
                {repos.map((repo, index) => {
                  const label = formatFactoryRepoLabel(repo);
                  return (
                    <li
                      key={`${repoKey(repo)}-${index}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2 py-1 font-mono text-[11px] text-foreground"
                    >
                      <FolderGit2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="max-w-[16rem] truncate">{label}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${label}`}
                        onClick={() =>
                          setRepos((current) => current.filter((_, i) => i !== index))
                        }
                        className="rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal"
                      >
                        <X className="size-3" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {showCustomInput || repos.length > 0 ? (
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id={customRepoId}
                  aria-label="Custom repository"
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
                  placeholder="branch"
                  value={customBranch}
                  onChange={(e) => setCustomBranch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddCustomRepo();
                    }
                  }}
                  disabled={submitting}
                  className="font-mono text-xs sm:w-28"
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
            ) : (
              <button
                type="button"
                onClick={() => setShowCustomInput(true)}
                className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
              >
                <Plus className="size-3" aria-hidden />
                Attach custom or multiple repositories
              </button>
            )}
          </div>

          {/* Field 3: Goal / Standing instructions */}
          <div className="space-y-1.5">
            <label htmlFor={goalInstructionsId} className={FIELD_LABEL_CLASS}>
              Goal / Standing instructions
            </label>
            <Textarea
              id={goalInstructionsId}
              rows={4}
              placeholder="What this factory is focused on, plus durable rules, testing expectations, or PR conventions for the Factory Manager and workers..."
              value={goalAndInstructions}
              onChange={(e) => setGoalAndInstructions(e.target.value)}
              disabled={submitting}
              className="font-sans text-xs"
            />
          </div>

          <details className="group/adv rounded-md border border-border bg-muted/30">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal [&::-webkit-details-marker]:hidden">
              <ChevronRight
                className="size-3 transition-transform group-open/adv:rotate-90"
                aria-hidden
              />
              Factory definition: <span className="text-foreground">{definitionMode}</span>
            </summary>
            <div className="space-y-2 border-t border-border p-2.5">
              <label htmlFor={factoryChoiceId} className="sr-only">
                Factory definition
              </label>
              <select
                id={factoryChoiceId}
                value={definitionMode}
                onChange={(e) => setDefinitionMode(e.target.value as FactoryDefinitionMode)}
                disabled={submitting}
                className={SELECT_CLASS}
              >
                <option value="auto">Auto (repo definition if present)</option>
                <option value="server">Server definition</option>
                <option value="repo">Repository definition only</option>
              </select>
              <div className="space-y-1">
                <label
                  htmlFor={definitionNameId}
                  className="block font-mono text-[11px] text-muted-foreground"
                >
                  Factory definition name (optional)
                </label>
                <Input
                  id={definitionNameId}
                  value={definitionName}
                  onChange={(e) => setDefinitionName(e.target.value)}
                  placeholder="Server factory definition name"
                  disabled={submitting}
                  className="font-mono text-xs"
                />
              </div>
            </div>
          </details>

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
            <Button type="submit" disabled={!name.trim() || submitting}>
              {submitting ? "Creating..." : "Create factory"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
