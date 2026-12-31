"use client";

import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  GitPullRequestArrow,
  Loader2,
  Lock,
  Plus,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  formatFactoryRepoLabel,
  parseRepoEntry,
} from "@/components/new-factory-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type {
  FactoryInfo,
  FactoryResolutionInfo,
  PromoteFactoryPrRequest,
  PromoteFactoryPrResponse,
  RunRepoSpec,
  UpdateFactoryRequest,
  FactoryDefinitionMode,
  FactoryRecord,
  FactoryRole,
  FactoryStatus,
  FactoryUserContextRecord,
} from "@/types/api";

const FIELD_LABEL_CLASS = "block font-mono text-xs text-muted-foreground";
const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

function repoKey(repo: RunRepoSpec): string {
  if (repo.owner && repo.name) return `${repo.codeForge ?? "github"}:${repo.owner}/${repo.name}`;
  return `${repo.codeForge ?? "github"}:${repo.cloneUrl ?? ""}`;
}

export function WorkspaceSettingsPanel({
  workspace,
  factory,
  effectiveFactory,
  canWrite,
  factoryRole,
  managerContext,
  accessHref,
  onUpdateManagerContext,
  onSave,
  onPromoteFactoryPr,
}: {
  workspace: FactoryRecord;
  factory: FactoryInfo | undefined;
  effectiveFactory?: FactoryResolutionInfo;
  canWrite: boolean;
  factoryRole?: FactoryRole | null;
  managerContext?: FactoryUserContextRecord;
  accessHref?: string;
  onUpdateManagerContext: (patch: {
    preferences?: Record<string, unknown>;
    sessionSummary?: string | null;
  }) => Promise<boolean>;
  onSave: (patch: UpdateFactoryRequest) => Promise<boolean>;
  onPromoteFactoryPr: (
    body: PromoteFactoryPrRequest,
  ) => Promise<PromoteFactoryPrResponse | null>;
}) {
  const [name, setName] = useState(workspace.name);
  const [goal, setGoal] = useState(workspace.goal ?? "");
  const [instructions, setInstructions] = useState(workspace.instructions ?? "");
  const [repos, setRepos] = useState<RunRepoSpec[]>(workspace.repos);
  const [definitionMode, setDefinitionMode] = useState<FactoryDefinitionMode>(
    workspace.definitionMode,
  );
  const [definitionName, setDefinitionName] = useState(workspace.definitionName ?? "");
  const [status, setStatus] = useState<FactoryStatus>(workspace.status);
  const [customRepo, setCustomRepo] = useState("");
  const [customBranch, setCustomBranch] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [privateInstructions, setPrivateInstructions] = useState(
    typeof managerContext?.preferences.privateInstructions === "string"
      ? managerContext.preferences.privateInstructions
      : "",
  );
  const [includeSharedLibrary, setIncludeSharedLibrary] = useState(
    managerContext?.preferences.includeSharedLibrary !== false,
  );
  const [sessionSummary, setSessionSummary] = useState(managerContext?.sessionSummary ?? "");
  const [savingPrivate, setSavingPrivate] = useState(false);
  const [savedPrivate, setSavedPrivate] = useState(false);
  const privateInstructionsId = useId();
  const includeSharedLibraryId = useId();
  const sessionSummaryId = useId();

  // Promote to factory/ PR state
  const [promoteRepoIdx, setPromoteRepoIdx] = useState(0);
  const [promotePreview, setPromotePreview] = useState<Extract<
    PromoteFactoryPrResponse,
    { ok: true; dryRun: true }
  > | null>(null);
  const [promoteResult, setPromoteResult] =
    useState<PromoteFactoryPrResponse | null>(null);
  const [promotePrTitle, setPromotePrTitle] = useState("");
  const [promotingState, setPromotingState] = useState<"idle" | "previewing" | "submitting">("idle");
  const [expandedFile, setExpandedFile] = useState<string | null>(null);

  const nameId = useId();
  const goalId = useId();
  const instructionsId = useId();
  const repoPickerId = useId();
  const customRepoId = useId();
  const factoryChoiceId = useId();
  const definitionNameId = useId();
  const statusId = useId();
  const promoteRepoId = useId();
  const promoteTitleId = useId();

  useEffect(() => {
    setName(workspace.name);
    setGoal(workspace.goal ?? "");
    setInstructions(workspace.instructions ?? "");
    setRepos(workspace.repos);
    setDefinitionMode(workspace.definitionMode);
    setDefinitionName(workspace.definitionName ?? "");
    setStatus(workspace.status);
    setPromoteRepoIdx(0);
  }, [workspace]);

  useEffect(() => {
    setPrivateInstructions(
      typeof managerContext?.preferences.privateInstructions === "string"
        ? managerContext.preferences.privateInstructions
        : "",
    );
    setIncludeSharedLibrary(managerContext?.preferences.includeSharedLibrary !== false);
    setSessionSummary(managerContext?.sessionSummary ?? "");
  }, [
    managerContext?.updatedAt,
    managerContext?.preferences.includeSharedLibrary,
    managerContext?.preferences.privateInstructions,
    managerContext?.sessionSummary,
    workspace.id,
  ]);

  const handleSavePrivate = async () => {
    setSavingPrivate(true);
    setSavedPrivate(false);
    const ok = await onUpdateManagerContext({
      preferences: {
        privateInstructions: privateInstructions.trim(),
        includeSharedLibrary,
      },
      sessionSummary: sessionSummary.trim() ? sessionSummary : null,
    });
    setSavingPrivate(false);
    if (ok) {
      setSavedPrivate(true);
      window.setTimeout(() => setSavedPrivate(false), 3_000);
    }
  };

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
      definitionMode,
      definitionName: definitionName.trim() ? definitionName.trim() : null,
      status,
      expectedVersion: workspace.version,
    });
    setSaving(false);
    if (ok) {
      setSavedNote(true);
      window.setTimeout(() => setSavedNote(false), 3_000);
    }
  };

  const selectedPromoteRepo = workspace.repos[promoteRepoIdx] ?? workspace.repos[0];

  const handlePreviewPromote = async () => {
    if (!canWrite || !selectedPromoteRepo) return;
    setPromotingState("previewing");
    setPromoteResult(null);
    const res = await onPromoteFactoryPr({
      repo: selectedPromoteRepo,
      dryRun: true,
    });
    setPromotingState("idle");
    if (res && res.ok && res.dryRun) {
      setPromotePreview(res);
      setPromotePrTitle(res.prTitle ?? `Add factory/ configuration from ${workspace.name}`);
      setExpandedFile(res.files[0]?.path ?? null);
    } else if (res) {
      setPromoteResult(res);
    }
  };

  const handleConfirmPromote = async () => {
    if (!canWrite || !selectedPromoteRepo) return;
    setPromotingState("submitting");
    const res = await onPromoteFactoryPr({
      repo: selectedPromoteRepo,
      dryRun: false,
      ...(promotePrTitle.trim() ? { title: promotePrTitle.trim() } : {}),
    });
    setPromotingState("idle");
    if (res) {
      setPromoteResult(res);
    }
  };

  return (
    <div className="space-y-5 p-4">
      <section
        aria-label="Private Factory Manager context"
        data-testid="private-manager-context-settings"
        className="space-y-3 rounded-md border border-signal/35 bg-signal-surface/15 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 font-mono text-xs font-semibold text-foreground">
            <Lock className="size-3.5 text-signal-text" aria-hidden />
            Manager context
            <span className="rounded-sm border border-signal/45 bg-card px-1 py-0.5 text-[9px] tracking-wider text-signal-text uppercase">
              Private to you
            </span>
          </h3>
          <div className="flex items-center gap-2">
            {factoryRole && (
              <span className="rounded-sm border border-border px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                {factoryRole}
              </span>
            )}
            {accessHref && workspace.kind !== "personal" && (
              <Link
                href={accessHref}
                className="inline-flex items-center gap-1 font-mono text-[11px] text-signal-text underline-offset-4 hover:underline"
              >
                <Users className="size-3" aria-hidden />
                Members
              </Link>
            )}
          </div>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={privateInstructionsId} className={FIELD_LABEL_CLASS}>
            Private instructions
          </label>
          <Textarea
            id={privateInstructionsId}
            rows={3}
            placeholder="Rules for your Factory Manager only..."
            value={privateInstructions}
            onChange={(e) => setPrivateInstructions(e.target.value)}
            disabled={savingPrivate}
            className="font-sans text-xs"
          />
        </div>
        <label
          htmlFor={includeSharedLibraryId}
          className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground"
        >
          <input
            id={includeSharedLibraryId}
            type="checkbox"
            checked={includeSharedLibrary}
            onChange={(e) => setIncludeSharedLibrary(e.target.checked)}
            disabled={savingPrivate}
            className="size-3.5 accent-[var(--signal)]"
          />
          Include shared MEMORY.md
        </label>
        <div className="space-y-1.5">
          <label htmlFor={sessionSummaryId} className={FIELD_LABEL_CLASS}>
            Private session summary
          </label>
          <Textarea
            id={sessionSummaryId}
            rows={3}
            placeholder="Rolling summary (only you can read it)..."
            value={sessionSummary}
            onChange={(e) => setSessionSummary(e.target.value)}
            disabled={savingPrivate}
            className="font-mono text-[11px]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={savingPrivate}
            onClick={() => void handleSavePrivate()}
            className="h-7 font-mono text-[11px]"
          >
            {savingPrivate && <Loader2 className="mr-1.5 size-3 animate-spin" aria-hidden />}
            Save context
          </Button>
          {savedPrivate && (
            <span role="status" className="font-mono text-[11px] text-status-ok">
              Saved
            </span>
          )}
        </div>
      </section>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>
            Factory name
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
            onChange={(e) => setStatus(e.target.value as FactoryStatus)}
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
                const label = formatFactoryRepoLabel(repo);
                return (
                  <li
                    key={`${repoKey(repo)}-${index}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary px-2 py-1 font-mono text-[11px] text-foreground"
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
                <option value="">Add from factory definition...</option>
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
            placeholder="Factory focus"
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
            placeholder="Durable rules and preferences for the Factory Manager..."
            className="font-sans text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={factoryChoiceId} className={FIELD_LABEL_CLASS}>
            Factory definition
          </label>
          <select
            id={factoryChoiceId}
            value={definitionMode}
            onChange={(e) => setDefinitionMode(e.target.value as FactoryDefinitionMode)}
            disabled={!canWrite || saving}
            className={SELECT_CLASS}
          >
            <option value="auto">Auto (repo definition if present)</option>
            <option value="server">Server definition</option>
            <option value="repo">Repository definition only</option>
          </select>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={definitionNameId} className={FIELD_LABEL_CLASS}>
            Factory definition name
          </label>
          <Input
            id={definitionNameId}
            value={definitionName}
            onChange={(e) => setDefinitionName(e.target.value)}
            disabled={!canWrite || saving}
            placeholder="Server Factory definition name (optional)"
            className="font-mono text-xs"
          />
          {effectiveFactory && (
            <div
              data-testid="factory-effective-factory-note"
              className="mt-1 space-y-0.5 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-[11px] text-muted-foreground"
            >
              <div className="flex flex-wrap items-center gap-1.5 font-mono">
                <span className="size-1.5 rounded-full bg-signal" aria-hidden />
                <span className="text-muted-foreground uppercase">Effective</span>
                <span className="font-semibold text-foreground">{effectiveFactory.factoryName}</span>
                <span className="rounded-sm border border-border px-1 text-[10px]">
                  source: {effectiveFactory.source}
                </span>
              </div>
              <p className="line-clamp-2 leading-snug" title={effectiveFactory.reason}>
                {effectiveFactory.reason}
              </p>
            </div>
          )}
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
      </form>

      {/* Promote to factory/ PR */}
      <section
        aria-label="Promote to factory PR"
        className="space-y-3 rounded-md border border-border bg-card p-3"
      >
        <div className="flex items-start gap-2">
          <GitPullRequestArrow className="mt-0.5 size-4 shrink-0 text-signal-text" aria-hidden />
          <div className="min-w-0">
            <h3 className="font-mono text-xs font-semibold text-foreground uppercase">
              Promote to factory/ PR
            </h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Export this factory&apos;s instructions, memory, and default workers as an Open
              Factory Spec <code>factory/</code> definition pull request on your repository.
            </p>
          </div>
        </div>

        {workspace.repos.length === 0 ? (
          <p className="font-mono text-[11px] text-muted-foreground">
            Attach and save at least one repository above to promote this factory into a{" "}
            <code>factory/</code> PR.
          </p>
        ) : (
          <div className="space-y-2.5">
            {workspace.repos.length > 1 && (
              <div className="space-y-1">
                <label htmlFor={promoteRepoId} className={FIELD_LABEL_CLASS}>
                  Target repository
                </label>
                <select
                  id={promoteRepoId}
                  value={promoteRepoIdx}
                  onChange={(e) => {
                    setPromoteRepoIdx(Number(e.target.value));
                    setPromotePreview(null);
                    setPromoteResult(null);
                  }}
                  disabled={!canWrite || promotingState !== "idle"}
                  className={SELECT_CLASS}
                >
                  {workspace.repos.map((repo, idx) => (
                    <option key={`${repoKey(repo)}-${idx}`} value={idx}>
                      {formatFactoryRepoLabel(repo)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {canWrite && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={promotingState !== "idle"}
                  onClick={() => void handlePreviewPromote()}
                  className="font-mono text-xs"
                >
                  {promotingState === "previewing" ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      Generating preview...
                    </>
                  ) : (
                    <>
                      <GitPullRequestArrow className="size-3.5" aria-hidden />
                      Promote to factory/ PR
                    </>
                  )}
                </Button>
                {promotePreview && (
                  <button
                    type="button"
                    onClick={() => {
                      setPromotePreview(null);
                      setPromoteResult(null);
                    }}
                    className="font-mono text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    Close preview
                  </button>
                )}
              </div>
            )}

            {promotePreview && (
              <div className="space-y-3 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                  <span className="font-semibold text-foreground">
                    {promotePreview.mode === "update" ? "Update existing" : "Bootstrap"} factory/ (
                    {promotePreview.files.length} files)
                  </span>
                  <span
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 text-[10px] uppercase",
                      promotePreview.validation.ok
                        ? "border-status-ok/45 bg-status-ok-surface text-status-ok"
                        : "border-status-fail/50 bg-status-fail-surface text-status-fail",
                    )}
                  >
                    {promotePreview.validation.ok ? "Spec valid" : "Spec errors"}
                  </span>
                </div>

                {promotePreview.validation.problems.length > 0 && (
                  <ul className="space-y-1 rounded-md border border-status-fail/50 bg-status-fail-surface p-2 font-mono text-[11px] text-status-fail">
                    {promotePreview.validation.problems.map((problem, i) => (
                      <li key={i}>{problem}</li>
                    ))}
                  </ul>
                )}

                <ul aria-label="Generated factory files" className="divide-y divide-border rounded-md border border-border">
                  {promotePreview.files.map((file) => {
                    const isOpen = expandedFile === file.path;
                    const Chevron = isOpen ? ChevronDown : ChevronRight;
                    return (
                      <li key={file.path}>
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => setExpandedFile(isOpen ? null : file.path)}
                          className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-mono text-[11px] text-foreground hover:bg-muted/60"
                        >
                          <Chevron className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                          <span className="truncate">{file.path}</span>
                        </button>
                        {isOpen && (
                          <pre className="max-h-48 overflow-auto border-t border-border bg-card p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                            {file.content}
                          </pre>
                        )}
                      </li>
                    );
                  })}
                </ul>

                {!promotePreview.canOpenPr && promotePreview.reason && (
                  <p
                    role="note"
                    className="rounded-md border border-status-warn/45 bg-status-warn-surface px-2.5 py-2 font-mono text-[11px] text-status-warn"
                  >
                    {promotePreview.reason}
                  </p>
                )}

                <div className="space-y-1">
                  <label htmlFor={promoteTitleId} className={FIELD_LABEL_CLASS}>
                    Pull request title
                  </label>
                  <Input
                    id={promoteTitleId}
                    value={promotePrTitle}
                    onChange={(e) => setPromotePrTitle(e.target.value)}
                    disabled={promotingState !== "idle"}
                    className="h-8 font-mono text-xs"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      promotingState !== "idle" ||
                      !promotePreview.validation.ok ||
                      !promotePreview.canOpenPr
                    }
                    onClick={() => void handleConfirmPromote()}
                    className="font-mono text-xs"
                  >
                    {promotingState === "submitting" ? (
                      <>
                        <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        Opening PR...
                      </>
                    ) : (
                      "Open factory/ PR"
                    )}
                  </Button>
                </div>

                {promoteResult && (
                  <div
                    role={promoteResult.ok ? "status" : "alert"}
                    className={cn(
                      "rounded-md border px-3 py-2 font-mono text-xs",
                      promoteResult.ok
                        ? "border-status-ok/45 bg-status-ok-surface text-status-ok"
                        : "border-status-warn/50 bg-status-warn-surface text-status-warn",
                    )}
                  >
                    {promoteResult.ok && !promoteResult.dryRun ? (
                      <div className="space-y-1">
                        <p className="flex items-center gap-1.5 font-semibold">
                          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                          Opened PR #{promoteResult.pr.number}
                        </p>
                        {promoteResult.branch && (
                          <p className="text-[11px]">Branch: {promoteResult.branch}</p>
                        )}
                        {promoteResult.pr.url && (
                          <a
                            href={promoteResult.pr.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 underline hover:text-foreground"
                          >
                            View pull request
                            <ExternalLink className="size-3" aria-hidden />
                          </a>
                        )}
                      </div>
                    ) : !promoteResult.ok ? (
                      <p>{promoteResult.error ?? "Could not open pull request."}</p>
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <dl className="space-y-1 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground">
        <div className="flex justify-between gap-2">
          <dt>Factory ID</dt>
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
    </div>
  );
}
