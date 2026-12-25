"use client";

import { AlertTriangle, CheckCircle2, KeyRound, Loader2, Lock, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api-client";
import { SAMPLE_MODE_WRITE_NOTICE, SAMPLE_REPO_SECRETS } from "@/lib/sample-data";
import type { RepoIdentity, RepoSecretsEntry, RepoSecretsListResponse } from "@/types/api";

interface RepoSecretsViewProps {
  isSampleMode: boolean;
  isAdmin: boolean;
  factoryRepos: Array<{ codeForge: string; owner: string; name: string }>;
  snapshotRevision: number;
  onNotice?: (message: string) => void;
}

function repoKey(repo: RepoIdentity): string {
  return `${repo.codeForge}:${repo.owner}/${repo.name}`;
}

export function RepoSecretsView({
  isSampleMode,
  isAdmin,
  factoryRepos,
  snapshotRevision,
  onNotice,
}: RepoSecretsViewProps) {
  const datalistId = useId();
  const [data, setData] = useState<RepoSecretsListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [codeForge, setCodeForge] = useState("github");
  const [repoInput, setRepoInput] = useState("");
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; message: string } | null>(null);

  const loadSecrets = useCallback(async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    if (isSampleMode) {
      setData(SAMPLE_REPO_SECRETS);
      setCodeForge((prev) =>
        SAMPLE_REPO_SECRETS.forges.includes(prev) ? prev : (SAMPLE_REPO_SECRETS.forges[0] ?? "github"),
      );
      setLoadError(null);
      setLoading(false);
      return;
    }
    try {
      const res = await api.listRepoSecrets();
      setData(res);
      if (res.forges.length > 0) {
        setCodeForge((prev) => (res.forges.includes(prev) ? prev : res.forges[0]!));
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, isSampleMode]);

  useEffect(() => {
    void loadSecrets();
  }, [loadSecrets, snapshotRevision]);

  const suggestedRepos = useMemo(() => {
    const names = new Set<string>();
    for (const r of factoryRepos) {
      if (r.codeForge === codeForge) names.add(`${r.owner}/${r.name}`);
    }
    for (const entry of data?.repos ?? []) {
      if (entry.repo.codeForge === codeForge) {
        names.add(`${entry.repo.owner}/${entry.repo.name}`);
      }
    }
    return [...names].sort();
  }, [factoryRepos, data, codeForge]);

  if (!isAdmin) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-3xl p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-6">
            <div className="flex items-start gap-3">
              <Lock className="mt-0.5 size-5 shrink-0 text-zinc-400" aria-hidden />
              <div className="space-y-1.5">
                <h1 className="text-base font-semibold text-zinc-100">Admin access required</h1>
                <p className="text-sm leading-relaxed text-zinc-400">
                  Only administrators can view or manage per-repository secrets. Sign in with an
                  admin account to configure secrets for repository factories.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const upsertEntry = (repo: RepoIdentity, secrets: string[]) => {
    setData((prev) => {
      if (!prev) return prev;
      const key = repoKey(repo);
      const others = prev.repos.filter((e) => repoKey(e.repo) !== key);
      const nextRepos: RepoSecretsEntry[] =
        secrets.length > 0 ? [...others, { repo, secrets }] : others;
      nextRepos.sort((a, b) => repoKey(a.repo).localeCompare(repoKey(b.repo)));
      return { ...prev, repos: nextRepos };
    });
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedRepo = repoInput.trim();
    const trimmedName = secretName.trim();
    if (!trimmedRepo || !trimmedName || !secretValue) return;

    if (isSampleMode) {
      setFeedback({ kind: "error", message: SAMPLE_MODE_WRITE_NOTICE });
      onNotice?.(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const res = await api.setRepoSecret({
        codeForge,
        repo: trimmedRepo,
        secretName: trimmedName,
        value: secretValue,
      });
      upsertEntry(res.repo, res.secrets);
      setSecretName("");
      setSecretValue("");
      setFeedback({
        kind: "ok",
        message: `Saved ${trimmedName} for ${res.repo.owner}/${res.repo.name} (${res.repo.codeForge}).`,
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        message: err instanceof Error ? err.message : "Could not save secret.",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async (repo: RepoIdentity, name: string) => {
    if (isSampleMode) {
      setFeedback({ kind: "error", message: SAMPLE_MODE_WRITE_NOTICE });
      onNotice?.(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }

    const key = `${repoKey(repo)}:${name}`;
    setRemovingKey(key);
    setFeedback(null);
    try {
      const res = await api.removeRepoSecret({
        codeForge: repo.codeForge,
        repo: `${repo.owner}/${repo.name}`,
        secretName: name,
      });
      upsertEntry(res.repo, res.secrets);
      setFeedback({
        kind: "ok",
        message: `Removed ${name} from ${res.repo.owner}/${res.repo.name}.`,
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        message: err instanceof Error ? err.message : "Could not remove secret.",
      });
    } finally {
      setRemovingKey(null);
    }
  };

  const forges = data?.forges.length ? data.forges : ["github"];
  const repos = data?.repos ?? [];
  const canSubmit =
    Boolean(repoInput.trim()) && Boolean(secretName.trim()) && secretValue.length > 0 && !saving;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-8 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <KeyRound className="h-4 w-4 text-emerald-400" aria-hidden />
            Repo secrets
          </h1>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-zinc-400">
            Write-only secrets scoped to a single repository&apos;s{" "}
            <code className="font-mono text-zinc-300">factory/</code> workers. Values are stored
            write-only on the server and never shown again after saving.
          </p>
        </div>

        {data && !data.repoFactoriesEnabled && data.repoFactoriesOffReason && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden />
            <p className="min-w-0 break-words">
              Repository factories are currently off on this server ({data.repoFactoriesOffReason}).
              Secrets saved here will be available once repository factories are enabled.
            </p>
          </div>
        )}

        {loadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-xs text-rose-100"
          >
            <span>{loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void loadSecrets()}>
              Try again
            </Button>
          </div>
        )}

        {/* Add or update form */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 sm:p-5">
          <h2 className="text-sm font-semibold text-zinc-100">Add or update a secret</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Saving an existing secret name for the same repository overwrites its value.
          </p>

          <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[10rem_1fr]">
              <label className="space-y-1.5 text-xs">
                <span className="block text-zinc-300">Code forge</span>
                <select
                  aria-label="Code forge"
                  value={codeForge}
                  onChange={(e) => setCodeForge(e.target.value)}
                  className="h-9 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-100 focus-visible:border-zinc-500 focus-visible:outline-none"
                >
                  {forges.map((forge) => (
                    <option key={forge} value={forge}>
                      {forge}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1.5 text-xs">
                <span className="block text-zinc-300">Repository</span>
                <Input
                  aria-label="Repository"
                  list={datalistId}
                  value={repoInput}
                  onChange={(e) => setRepoInput(e.target.value)}
                  placeholder="owner/name"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-9 border-zinc-700 bg-zinc-950 font-mono text-xs text-zinc-100 placeholder:text-zinc-500"
                />
                <datalist id={datalistId}>
                  {suggestedRepos.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1.5 text-xs">
                <span className="block text-zinc-300">Secret name</span>
                <Input
                  aria-label="Secret name"
                  value={secretName}
                  onChange={(e) => setSecretName(e.target.value)}
                  placeholder="NPM_READ_TOKEN"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-9 border-zinc-700 bg-zinc-950 font-mono text-xs text-zinc-100 placeholder:text-zinc-500"
                />
              </label>

              <label className="space-y-1.5 text-xs">
                <span className="block text-zinc-300">Secret value</span>
                <Input
                  aria-label="Secret value"
                  type="password"
                  autoComplete="new-password"
                  value={secretValue}
                  onChange={(e) => setSecretValue(e.target.value)}
                  placeholder="Write-only value"
                  className="h-9 border-zinc-700 bg-zinc-950 font-mono text-xs text-zinc-100 placeholder:text-zinc-500"
                />
              </label>
            </div>

            {feedback && (
              <div
                role={feedback.kind === "error" ? "alert" : "status"}
                className={
                  feedback.kind === "ok"
                    ? "flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-100"
                    : "flex items-center gap-2 rounded-lg border border-rose-500/35 bg-rose-950/30 px-3 py-2 text-xs text-rose-100"
                }
              >
                {feedback.kind === "ok" && (
                  <CheckCircle2 className="size-3.5 shrink-0 text-emerald-400" aria-hidden />
                )}
                <span className="min-w-0 break-words">{feedback.message}</span>
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                size="sm"
                disabled={!canSubmit}
                className="h-8 bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-500"
              >
                {saving ? (
                  <>
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                    Saving...
                  </>
                ) : (
                  <>
                    <Plus className="mr-1.5 size-3.5" aria-hidden />
                    Save secret
                  </>
                )}
              </Button>
            </div>
          </form>
        </section>

        {/* Configured repositories */}
        <section className="space-y-3">
          <div className="text-[11px] font-medium tracking-wider text-zinc-400 uppercase">
            Configured repositories ({repos.length})
          </div>

          {loading ? (
            <div className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/30 p-6 text-xs text-zinc-400">
              <Loader2 className="size-4 animate-spin text-emerald-400" aria-hidden />
              Loading repository secrets...
            </div>
          ) : repos.length === 0 ? (
            <div className="space-y-1.5 rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-6 text-center">
              <p className="text-sm font-medium text-zinc-300">No repository secrets stored yet</p>
              <p className="text-xs text-zinc-500">
                Add one using the form above or run{" "}
                <code className="font-mono text-zinc-300">
                  deepfactory secrets set owner/name SECRET_NAME
                </code>{" "}
                from the CLI.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {repos.map((entry) => {
                const key = repoKey(entry.repo);
                return (
                  <div
                    key={key}
                    className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-sm font-medium break-all text-zinc-100">
                        {entry.repo.owner}/{entry.repo.name}
                      </span>
                      <Badge
                        variant="outline"
                        className="border-zinc-700 font-mono text-[10px] text-zinc-400"
                      >
                        {entry.repo.codeForge}
                      </Badge>
                    </div>
                    <ul className="mt-3 divide-y divide-zinc-800/80 rounded-lg border border-zinc-800/80 bg-zinc-950/60">
                      {entry.secrets.map((name) => {
                        const rowKey = `${key}:${name}`;
                        const isRemoving = removingKey === rowKey;
                        return (
                          <li
                            key={name}
                            className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                          >
                            <span className="min-w-0 font-mono break-all text-zinc-200">{name}</span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={removingKey !== null}
                              aria-label={`Remove ${name} from ${entry.repo.owner}/${entry.repo.name}`}
                              onClick={() => void handleRemove(entry.repo, name)}
                              className="h-7 shrink-0 px-2 text-xs text-zinc-400 hover:text-rose-300"
                            >
                              {isRemoving ? (
                                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                              ) : (
                                <Trash2 className="size-3.5" aria-hidden />
                              )}
                              Remove
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
