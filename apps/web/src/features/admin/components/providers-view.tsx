"use client";

import { AlertTriangle, CheckCircle2, KeySquare, Loader2, Lock, RefreshCw, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getAgentName } from "@/lib/agents";
import { ApiError, api } from "@/lib/api-client";
import { ONBOARDING_ROUTE } from "@/lib/control-plane-routes";
import { formatAge } from "@/lib/requests";
import {
  SAMPLE_MODE_WRITE_NOTICE,
  SAMPLE_PROVIDER_MODELS,
  SAMPLE_PROVIDERS,
} from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type {
  HarnessOption,
  ProviderDefaults,
  ProviderDefaultsRequest,
  ProviderId,
  ProviderModelsResponse,
  ProviderRow,
  ProvidersListResponse,
} from "@/types/api";
import { ProviderKeyDialog } from "./provider-key-dialog";

interface ProvidersViewProps {
  isSampleMode: boolean;
  isAdmin: boolean;
  /** From `/api/health` → `providers.defaults`; used until the list request answers. */
  providerDefaults: ProviderDefaults | null;
  /** Changes after every snapshot load, which refetches the list. */
  snapshotRevision: number;
  onBanner?: (message: string) => void;
  /** Called after any credential or default change, so the shell can refresh onboarding state. */
  onProvidersChanged?: () => void;
}

interface ModelsState {
  status: "loading" | "ready" | "error";
  data?: ProviderModelsResponse;
  error?: string;
}

interface Draft {
  harness: string;
  provider: ProviderId | null;
  model: string | null;
}

const SAMPLE_DISABLED_TITLE = "Sample data is read-only.";
const PRACTICE_AGENT = "mock";

/**
 * The model string a harness receives. Kept in step with `modelForHarness()` in
 * `packages/core/src/provider-catalogue.ts`: Pi and OpenCode want `provider/model`, the rest take
 * the bare upstream id.
 */
export function composeModelString(provider: ProviderId, model: string, harness: string): string {
  return harness === "pi" || harness === "opencode" ? `${provider}/${model}` : model;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function formatTested(iso: string): string {
  const age = formatAge(iso, Date.now());
  if (!age) return "";
  return age === "now" ? "just now" : `${age} ago`;
}

/**
 * Whether a harness has a usable provider right now. Derived from the current rows rather than
 * trusting `harness.available`, which is stale the moment a key is added or removed (the PUT and
 * DELETE responses only carry the one provider row). Matches the server rule in the spec (§5.2):
 * a harness is available when at least one of its providers has a source — or when it needs none
 * (the practice agent).
 */
export function isHarnessAvailable(harness: HarnessOption, rows: ProviderRow[]): boolean {
  if (harness.providers.length === 0) return true;
  return harness.providers.some((id) => rows.find((row) => row.id === id)?.source !== "none");
}

/** The draft the Run defaults card starts from when the admin has not chosen anything yet. */
function initialDraft(data: ProvidersListResponse | null): Draft {
  if (!data) return { harness: PRACTICE_AGENT, provider: null, model: null };
  const saved = data.defaults;
  if (saved) return { harness: saved.harness, provider: saved.provider, model: saved.model };
  for (const harness of data.harnesses) {
    if (!isHarnessAvailable(harness, data.providers) || harness.id === PRACTICE_AGENT) continue;
    const provider = harness.providers.find(
      (id) => data.providers.find((row) => row.id === id)?.source !== "none",
    );
    if (!provider) continue;
    const row = data.providers.find((r) => r.id === provider);
    return { harness: harness.id, provider, model: row?.defaultModel ?? null };
  }
  return { harness: PRACTICE_AGENT, provider: null, model: null };
}

export function ProvidersView({
  isSampleMode,
  isAdmin,
  providerDefaults,
  snapshotRevision,
  onBanner,
  onProvidersChanged,
}: ProvidersViewProps) {
  const [data, setData] = useState<ProvidersListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [models, setModels] = useState<Record<string, ModelsState>>({});
  const [modelsRefreshing, setModelsRefreshing] = useState<Record<string, boolean>>({});
  const requestedModels = useRef(new Set<string>());

  const [testing, setTesting] = useState<Record<string, boolean>>({});
  // A test of an env-only provider is not persisted by the server (there is no stored record to
  // update), so keep the result here until the next key change.
  const [envTestResults, setEnvTestResults] = useState<
    Record<string, { ok: boolean; error: string | null; checkedAt: string }>
  >({});
  const [savingModel, setSavingModel] = useState<Record<string, boolean>>({});
  const [keyDialog, setKeyDialog] = useState<{
    provider: ProviderRow;
    mode: "add" | "replace";
  } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ProviderRow | null>(null);
  const [removing, setRemoving] = useState(false);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsError, setDefaultsError] = useState<string | null>(null);

  const sampleNotice = useCallback(() => {
    onBanner?.(SAMPLE_MODE_WRITE_NOTICE);
  }, [onBanner]);

  const loadModels = useCallback(
    async (providerId: string, refresh = false) => {
      if (isSampleMode) {
        const sample = SAMPLE_PROVIDER_MODELS[providerId];
        if (sample) setModels((prev) => ({ ...prev, [providerId]: { status: "ready", data: sample } }));
        return;
      }
      setModels((prev) => ({
        ...prev,
        [providerId]: { status: "loading", data: prev[providerId]?.data },
      }));
      try {
        const res = await api.getProviderModels(providerId, refresh);
        setModels((prev) => ({ ...prev, [providerId]: { status: "ready", data: res } }));
      } catch (err) {
        setModels((prev) => ({
          ...prev,
          [providerId]: {
            status: "error",
            data: prev[providerId]?.data,
            error: errorMessage(err, "Could not load the model catalogue."),
          },
        }));
      }
    },
    [isSampleMode],
  );

  const loadProviders = useCallback(async () => {
    if (!isAdmin) {
      setLoading(false);
      return;
    }
    if (isSampleMode) {
      setData(SAMPLE_PROVIDERS);
      setLoadError(null);
      setLoading(false);
      return;
    }
    try {
      const res = await api.listProviders();
      setData(res);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load the provider list."));
    } finally {
      setLoading(false);
    }
  }, [isAdmin, isSampleMode]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders, snapshotRevision]);

  // One model catalogue per model provider, fetched once the list is in.
  useEffect(() => {
    if (!data) return;
    for (const row of data.providers) {
      if (!row.hasModelCatalogue) continue;
      if (requestedModels.current.has(row.id)) continue;
      requestedModels.current.add(row.id);
      void loadModels(row.id);
    }
  }, [data, loadModels]);

  const replaceRow = useCallback((next: ProviderRow) => {
    setData((prev) =>
      prev
        ? { ...prev, providers: prev.providers.map((row) => (row.id === next.id ? next : row)) }
        : prev,
    );
  }, []);

  /** After a change that can move the defaults (remove, default model of the default provider). */
  const resyncDefaults = useCallback(async () => {
    if (isSampleMode) return;
    try {
      const { defaults } = await api.getProviderDefaults();
      setData((prev) => (prev ? { ...prev, defaults } : prev));
      if (defaults) {
        setDraft({ harness: defaults.harness, provider: defaults.provider, model: defaults.model });
      } else {
        setDraft(null);
      }
    } catch {
      // The next snapshot load fetches the list again.
    }
  }, [isSampleMode]);

  const refreshModels = async (row: ProviderRow) => {
    setModelsRefreshing((prev) => ({ ...prev, [row.id]: true }));
    try {
      await loadModels(row.id, true);
    } finally {
      setModelsRefreshing((prev) => ({ ...prev, [row.id]: false }));
    }
  };

  /** Drop an env-only test result (the row's key changed, so the old result is meaningless). */
  const clearEnvTest = useCallback((id: string) => {
    setEnvTestResults((prev) => {
      if (!(id in prev)) return prev;
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const handleSaveKey = async (value: string) => {
    const target = keyDialog?.provider;
    if (!target) return;
    const res = await api.setProviderKey(target.id, value);
    replaceRow(res.provider);
    clearEnvTest(target.id);
    onBanner?.(`Saved ${res.provider.label} key.`);
    onProvidersChanged?.();
    // A new key can have its own live catalogue, so ask again.
    requestedModels.current.delete(target.id);
    void loadModels(target.id, true);
  };

  const handleTest = async (row: ProviderRow) => {
    if (isSampleMode) {
      sampleNotice();
      return;
    }
    setTesting((prev) => ({ ...prev, [row.id]: true }));
    setActionError(null);
    try {
      const res = await api.testProvider(row.id);
      const next: ProviderRow = res.ok
        ? res.provider
        : {
            ...res.provider,
            status: "error",
            lastError: res.provider.lastError ?? res.error ?? "The test failed.",
          };
      replaceRow(next);
      if (res.persisted) clearEnvTest(row.id);
      else {
        // No stored record to update: show this result on the row until the env key changes.
        setEnvTestResults((prev) => ({
          ...prev,
          [row.id]: {
            ok: res.ok,
            error: res.ok ? null : (res.error ?? "The test failed."),
            checkedAt: res.checkedAt,
          },
        }));
      }
      if (res.ok) onBanner?.(`Tested ${res.provider.label}.`);
    } catch (err) {
      const message = errorMessage(err, `Could not test ${row.label}.`);
      if (err instanceof ApiError && err.status === 409) onBanner?.(message);
      else setActionError(message);
    } finally {
      setTesting((prev) => ({ ...prev, [row.id]: false }));
    }
  };

  const handleDefaultModel = async (row: ProviderRow, defaultModel: string | null) => {
    if (isSampleMode) {
      sampleNotice();
      return;
    }
    setSavingModel((prev) => ({ ...prev, [row.id]: true }));
    setActionError(null);
    try {
      const res = await api.setProviderDefaultModel(row.id, defaultModel);
      replaceRow(res.provider);
      if (res.provider.isDefault) await resyncDefaults();
    } catch (err) {
      setActionError(errorMessage(err, `Could not save the default model for ${row.label}.`));
    } finally {
      setSavingModel((prev) => ({ ...prev, [row.id]: false }));
    }
  };

  const handleRemove = async () => {
    const target = removeTarget;
    if (!target) return;
    if (isSampleMode) {
      sampleNotice();
      return;
    }
    setRemoving(true);
    setActionError(null);
    try {
      const res = await api.removeProviderKey(target.id);
      replaceRow(res.provider);
      clearEnvTest(target.id);
      onBanner?.(`Removed ${res.provider.label} key.`);
      onProvidersChanged?.();
      setRemoveTarget(null);
      if (data?.defaults?.provider === target.id) await resyncDefaults();
      requestedModels.current.delete(target.id);
      void loadModels(target.id, true);
    } catch (err) {
      setActionError(errorMessage(err, `Could not remove the ${target.label} key.`));
      setRemoveTarget(null);
    } finally {
      setRemoving(false);
    }
  };

  const defaults = data?.defaults ?? providerDefaults;
  const activeDraft = draft ?? initialDraft(data);
  const harnesses = data?.harnesses ?? [];
  const activeHarness: HarnessOption | undefined = harnesses.find((h) => h.id === activeDraft.harness);
  const configuredProviders = useMemo(
    () => (data?.providers ?? []).filter((row) => row.source !== "none"),
    [data],
  );

  // Keep the draft's provider/model usable when the harness, providers or catalogues change.
  useEffect(() => {
    if (!data || activeDraft.harness === PRACTICE_AGENT) return;
    const harness = data.harnesses.find((h) => h.id === activeDraft.harness);
    if (!harness) return;
    const allowed = harness.providers.filter(
      (id) => data.providers.find((row) => row.id === id)?.source !== "none",
    );
    const provider = activeDraft.provider && allowed.includes(activeDraft.provider)
      ? activeDraft.provider
      : (allowed[0] ?? null);
    const catalogue = provider ? models[provider]?.data?.models : undefined;
    const modelIds = catalogue?.map((m) => m.id) ?? [];
    const keep = activeDraft.model && (modelIds.length === 0 || modelIds.includes(activeDraft.model));
    let model: string | null = keep ? activeDraft.model : null;
    if (!model && provider) {
      const row = data.providers.find((r) => r.id === provider);
      model = row?.defaultModel ?? modelIds[0] ?? null;
    }
    if (provider !== activeDraft.provider || model !== activeDraft.model) {
      setDraft({ harness: activeDraft.harness, provider, model });
    }
  }, [data, activeDraft.harness, activeDraft.provider, activeDraft.model, models]);

  const saveDefaults = async () => {
    if (isSampleMode) {
      sampleNotice();
      return;
    }
    if (activeDraft.harness !== PRACTICE_AGENT && (!activeDraft.provider || !activeDraft.model)) return;
    setSavingDefaults(true);
    setDefaultsError(null);
    const body: ProviderDefaultsRequest =
      activeDraft.harness === PRACTICE_AGENT
        ? { harness: PRACTICE_AGENT }
        : { harness: activeDraft.harness, provider: activeDraft.provider!, model: activeDraft.model! };
    try {
      const res = await api.setProviderDefaults(body);
      setData((prev) =>
        prev
          ? {
              ...prev,
              defaults: res.defaults,
              providers: prev.providers.map((row) => ({
                ...row,
                isDefault: res.defaults?.provider === row.id,
              })),
            }
          : prev,
      );
      setDraft(
        res.defaults
          ? { harness: res.defaults.harness, provider: res.defaults.provider, model: res.defaults.model }
          : null,
      );
      onBanner?.("Saved run defaults.");
      onProvidersChanged?.();
    } catch (err) {
      setDefaultsError(errorMessage(err, "Could not save the run defaults."));
    } finally {
      setSavingDefaults(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-3xl p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
          <div className="rounded-md border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <Lock className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
              <div className="space-y-1.5">
                <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                  Admin access required
                </h1>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Only administrators can view or manage provider API keys and run defaults. Sign in
                  with an admin account to configure the model providers your factory uses.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const canSaveDefaults =
    !isSampleMode &&
    !savingDefaults &&
    (activeDraft.harness === PRACTICE_AGENT || Boolean(activeDraft.provider && activeDraft.model));

  const previewText =
    activeDraft.harness === PRACTICE_AGENT
      ? "New runs will use the practice agent (no model calls)."
      : activeDraft.provider && activeDraft.model
        ? `New runs will use ${getAgentName(activeDraft.harness)} with ${composeModelString(activeDraft.provider, activeDraft.model, activeDraft.harness)}.`
        : `Choose a provider and model for ${getAgentName(activeDraft.harness)}.`;

  const modelProviders = (data?.providers ?? []).filter((row) => row.kind === "model-provider");
  const serviceTokens = (data?.providers ?? []).filter((row) => row.kind === "service");
  const sandboxProviders = (data?.providers ?? []).filter((row) => row.kind === "sandbox");

  const renderRow = (row: ProviderRow) => {
    const modelsState = models[row.id];
    const catalogue = modelsState?.data;
    const modelIds = catalogue?.models.map((m) => m.id) ?? [];
    const storedNotListed = row.defaultModel && !modelIds.includes(row.defaultModel);
    const isTesting = Boolean(testing[row.id]);
    const isSavingModel = Boolean(savingModel[row.id]);
    const isRefreshing = Boolean(modelsRefreshing[row.id]);
    const unlocks = row.unlocks;
    const hasKey = row.source !== "none";
    // An env-only provider has no stored record for the server to update, so its last test result
    // is kept in this page; a stored row's status always comes from the server.
    const envTest = row.source === "env" ? envTestResults[row.id] : undefined;
    const shown: ProviderRow = envTest
      ? {
          ...row,
          status: envTest.ok ? "ok" : "error",
          lastError: envTest.error,
          lastTestedAt: envTest.checkedAt,
        }
      : row;

    return (
      <li
        key={row.id}
        data-slot="provider-row"
        data-provider={row.id}
        className="rounded-md border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-mono text-sm font-medium text-foreground">{row.label}</h3>
              {row.isDefault && (
                <Badge variant="signal" data-slot="default-marker">
                  Default
                </Badge>
              )}
            </div>
            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{row.envVar}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span data-slot="provider-key">
              {row.source === "stored" ? (
                <code className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground">
                  {row.masked ?? "••••"}
                </code>
              ) : row.source === "env" ? (
                <Badge variant="outline">From environment</Badge>
              ) : (
                <span className="font-mono text-xs text-muted-foreground">Not configured</span>
              )}
            </span>
            <StatusBadge row={shown} />
          </div>
        </div>

        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
              Added
            </dt>
            <dd className="mt-0.5 font-mono text-foreground">
              {row.source === "stored" && row.addedAt ? (
                <span title={row.addedAt}>
                  {row.addedBy ?? "—"} · {formatDay(row.addedAt)}
                </span>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
              Default model
            </dt>
            <dd className="mt-0.5 font-mono break-all text-foreground">
              {row.defaultModel ? (
                <span
                  title={
                    row.isDefault && defaults?.provider === row.id && defaults.modelString
                      ? defaults.modelString
                      : row.defaultModel
                  }
                >
                  {row.defaultModel}
                </span>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          <div className="min-w-0 sm:col-span-2">
            <dt className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
              Unlocks
            </dt>
            <dd className="mt-1 flex flex-wrap items-center gap-1.5">
              {unlocks.length === 0 ? (
                <span className="font-mono text-xs text-muted-foreground">—</span>
              ) : (
                unlocks.map((harness) => (
                  <span
                    key={harness}
                    data-slot="unlock-chip"
                    data-harness={harness}
                    title={hasKey ? `${getAgentName(harness)} can use ${row.label}` : "Add a key to unlock"}
                    className={cn(
                      "inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[11px]",
                      hasKey
                        ? "border-border bg-background text-foreground"
                        : "border-dashed border-border text-muted-foreground/70",
                    )}
                  >
                    {getAgentName(harness)}
                  </span>
                ))
              )}
            </dd>
          </div>
        </dl>

        {shown.status === "error" && shown.lastError && (
          <p
            data-slot="provider-error"
            title={shown.lastError}
            className="mt-3 font-mono text-xs break-words text-status-fail"
          >
            {shown.lastError}
          </p>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSampleMode}
            title={isSampleMode ? SAMPLE_DISABLED_TITLE : undefined}
            onClick={() =>
              isSampleMode
                ? sampleNotice()
                : setKeyDialog({ provider: row, mode: row.source === "stored" ? "replace" : "add" })
            }
            className="h-7 px-2.5 text-xs"
          >
            {row.source === "stored" ? "Replace key" : "Add key"}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSampleMode || !row.testable || !hasKey || isTesting}
            title={
              isSampleMode
                ? SAMPLE_DISABLED_TITLE
                : !row.testable
                  ? `${row.label} has no test endpoint.`
                  : !hasKey
                    ? "Add a key first."
                    : undefined
            }
            onClick={() => void handleTest(row)}
            className="h-7 px-2.5 text-xs"
          >
            {isTesting && <Loader2 className="mr-1 size-3.5 animate-spin" aria-hidden />}
            {isTesting ? "Testing…" : "Test"}
          </Button>

          {row.source === "stored" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSampleMode}
              title={isSampleMode ? SAMPLE_DISABLED_TITLE : undefined}
              onClick={() => (isSampleMode ? sampleNotice() : setRemoveTarget(row))}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-status-fail"
            >
              <Trash2 className="mr-1 size-3.5" aria-hidden />
              Remove
            </Button>
          )}

          {row.hasModelCatalogue && (
            <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto">
              <select
                aria-label={`Default model for ${row.label}`}
                value={row.defaultModel ?? ""}
                disabled={isSampleMode || isSavingModel}
                title={isSampleMode ? SAMPLE_DISABLED_TITLE : undefined}
                onChange={(event) =>
                  void handleDefaultModel(row, event.target.value === "" ? null : event.target.value)
                }
                className="h-7 max-w-full min-w-0 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50"
              >
                <option value="">Not set</option>
                {storedNotListed && row.defaultModel && (
                  <option value={row.defaultModel}>{`${row.defaultModel} (not in list)`}</option>
                )}
                {modelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSampleMode || isRefreshing}
                title={isSampleMode ? SAMPLE_DISABLED_TITLE : "Refresh the model list from the provider"}
                onClick={() => void refreshModels(row)}
                className="h-7 px-2 text-xs text-muted-foreground"
              >
                <RefreshCw
                  className={cn("mr-1 size-3.5", isRefreshing && "animate-spin")}
                  aria-hidden
                />
                Refresh models
              </Button>
            </div>
          )}
        </div>

        {row.hasModelCatalogue && catalogue?.source === "builtin" && (
          <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            Built-in list — live catalogue unavailable
            {catalogue.fallbackReason ? ` (${catalogue.fallbackReason})` : ""}
          </p>
        )}
        {modelsState?.status === "error" && modelsState.error && (
          <p className="mt-1.5 font-mono text-[11px] text-status-fail">{modelsState.error}</p>
        )}
      </li>
    );
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-8 p-4 sm:p-6 xl:mx-0 xl:px-10 xl:py-8">
        <div>
          <h1 className="flex items-center gap-2.5 font-display text-[32px] leading-none tracking-wide text-foreground">
            <KeySquare className="h-5 w-5 text-signal-text" aria-hidden />
            Providers
          </h1>
          <p className="mt-2 max-w-2xl text-xs leading-relaxed text-muted-foreground">
            API keys for the model providers your agents use and for repository and registry tokens.
            Keys are stored encrypted on the server and never shown again after you save. A key
            saved here takes precedence over the same variable set in the environment.
          </p>
        </div>

        {loadError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-fail/50 bg-status-fail-surface px-4 py-3 font-mono text-xs text-status-fail"
          >
            <span className="min-w-0 break-words">{loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void loadProviders()}>
              Retry
            </Button>
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-fail/50 bg-status-fail-surface px-4 py-3 font-mono text-xs text-status-fail"
          >
            <span className="min-w-0 break-words">{actionError}</span>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Dismiss"
              onClick={() => setActionError(null)}
              className="h-7 px-2 text-xs"
            >
              <X className="size-3.5" aria-hidden />
            </Button>
          </div>
        )}

        {loading ? (
          <div
            aria-busy
            role="status"
            className="space-y-3"
            aria-label="Loading providers"
          >
            {[0, 1, 2].map((n) => (
              <div
                key={n}
                className="h-28 animate-pulse rounded-md border border-border bg-card"
              />
            ))}
          </div>
        ) : data ? (
          <>
            {configuredProviders.length === 0 && (
              <section
                data-slot="providers-empty"
                className="space-y-2 rounded-md border border-dashed border-border bg-card p-5 text-center"
              >
                <h2 className="font-mono text-sm font-medium text-foreground">No provider keys yet</h2>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Add a model provider key so agents can call real models. Until then runs use the
                  practice agent.
                </p>
                <div className="pt-1">
                  <Button asChild variant="signal" size="sm" className="h-8 px-3 text-xs font-semibold">
                    {/* No prefetch: the wizard route is not part of every build that has this page. */}
                    <Link href={ONBOARDING_ROUTE} prefetch={false}>
                      Start the setup wizard
                    </Link>
                  </Button>
                </div>
              </section>
            )}

            {/* Run defaults */}
            <section
              data-slot="run-defaults"
              className="rounded-md border border-border bg-card p-4 sm:p-5"
            >
              <h2 className="font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
                Run defaults
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                The agent and model new runs and factories use when they don&apos;t choose one.
              </p>

              {isSampleMode ? (
                <p className="mt-3 font-mono text-xs text-muted-foreground">
                  Sample data — defaults are read-only here.
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="space-y-1.5 text-xs">
                      <span className="block font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                        Harness
                      </span>
                      <select
                        aria-label="Default harness"
                        value={activeDraft.harness}
                        onChange={(event) => {
                          const harness = event.target.value;
                          setDefaultsError(null);
                          setDraft({
                            harness,
                            provider: harness === PRACTICE_AGENT ? null : activeDraft.provider,
                            model: harness === PRACTICE_AGENT ? null : activeDraft.model,
                          });
                        }}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none"
                      >
                        <option value={PRACTICE_AGENT}>Practice agent (no key)</option>
                        {harnesses
                          .filter((harness) => harness.id !== PRACTICE_AGENT)
                          .map((harness) => {
                            const labels = harness.providers.map((id) => providerLabel(data, id));
                            const available = isHarnessAvailable(harness, data.providers);
                            return (
                              <option key={harness.id} value={harness.id} disabled={!available}>
                                {available
                                  ? harness.name
                                  : `${harness.name} (needs ${new Intl.ListFormat("en-GB").format(labels)})`}
                              </option>
                            );
                          })}
                      </select>
                    </label>

                    <label className="space-y-1.5 text-xs">
                      <span className="block font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                        Provider
                      </span>
                      <select
                        aria-label="Default provider"
                        value={activeDraft.provider ?? ""}
                        disabled={!activeHarness || activeDraft.harness === PRACTICE_AGENT}
                        onChange={(event) => {
                          const provider = (event.target.value || null) as ProviderId | null;
                          setDefaultsError(null);
                          const row = provider ? data.providers.find((r) => r.id === provider) : undefined;
                          const ids = provider ? (models[provider]?.data?.models.map((m) => m.id) ?? []) : [];
                          setDraft({
                            harness: activeDraft.harness,
                            provider,
                            model: row?.defaultModel ?? ids[0] ?? null,
                          });
                        }}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50"
                      >
                        {activeDraft.harness === PRACTICE_AGENT && <option value="">No provider</option>}
                        {(activeHarness?.providers ?? []).map((id) => {
                          const row = data.providers.find((r) => r.id === id);
                          const usable = row?.source !== "none";
                          return (
                            <option key={id} value={id} disabled={!usable}>
                              {providerLabel(data, id)}
                              {usable ? "" : " (no key)"}
                            </option>
                          );
                        })}
                      </select>
                    </label>

                    <label className="space-y-1.5 text-xs">
                      <span className="block font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                        Model
                      </span>
                      <select
                        aria-label="Default model"
                        value={activeDraft.model ?? ""}
                        disabled={
                          !activeDraft.provider || activeDraft.harness === PRACTICE_AGENT
                        }
                        onChange={(event) => {
                          setDefaultsError(null);
                          setDraft({
                            harness: activeDraft.harness,
                            provider: activeDraft.provider,
                            model: event.target.value || null,
                          });
                        }}
                        className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50"
                      >
                        <option value="">Not set</option>
                        {(() => {
                          const ids = activeDraft.provider
                            ? (models[activeDraft.provider]?.data?.models.map((m) => m.id) ?? [])
                            : [];
                          const missing =
                            activeDraft.provider && activeDraft.model && !ids.includes(activeDraft.model)
                              ? activeDraft.model
                              : null;
                          return (
                            <>
                              {missing && <option value={missing}>{`${missing} (not in list)`}</option>}
                              {ids.map((id) => (
                                <option key={id} value={id}>
                                  {id}
                                </option>
                              ))}
                            </>
                          );
                        })()}
                      </select>
                    </label>
                  </div>

                  {activeDraft.provider && models[activeDraft.provider]?.data?.source === "builtin" && (
                    <p className="font-mono text-[11px] text-muted-foreground">
                      Built-in list — live catalogue unavailable
                      {models[activeDraft.provider]?.data?.fallbackReason
                        ? ` (${models[activeDraft.provider]?.data?.fallbackReason})`
                        : ""}
                      .
                    </p>
                  )}

                  {defaultsError && (
                    <p role="alert" className="font-mono text-xs break-words text-status-fail">
                      {defaultsError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p data-slot="defaults-preview" className="font-mono text-xs text-muted-foreground">
                      {previewText}
                    </p>
                    <Button
                      type="button"
                      variant="signal"
                      size="sm"
                      disabled={!canSaveDefaults}
                      onClick={() => void saveDefaults()}
                      className="h-8 px-3 text-xs font-semibold"
                    >
                      {savingDefaults && (
                        <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                      )}
                      Save defaults
                    </Button>
                  </div>
                </div>
              )}
            </section>

            {/* Model providers */}
            <section className="space-y-3">
              <div className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                Model providers ({modelProviders.length})
              </div>
              <ul className="space-y-3">{modelProviders.map(renderRow)}</ul>
            </section>

            {/* Service tokens */}
            <section className="space-y-3">
              <div className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                Repository &amp; registry tokens
              </div>
              <p className="text-xs text-muted-foreground">
                Used by workers&apos; <code className="font-mono text-foreground">secrets:</code> and
                Git operations. They unlock no agent.
              </p>
              <ul className="space-y-3">{serviceTokens.map(renderRow)}</ul>
            </section>

            {/* Sandbox compute providers */}
            {sandboxProviders.length > 0 && (
              <section className="space-y-3" data-slot="sandbox-providers">
                <div className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
                  Sandbox providers ({sandboxProviders.length})
                </div>
                <p className="text-xs text-muted-foreground">
                  Runs cloud agents&apos; sandboxes on managed compute. Used when the runtime&apos;s
                  {" "}
                  <code className="font-mono text-foreground">sandbox.provider</code> names it; the
                  key here beats the environment.
                </p>
                <ul className="space-y-3">{sandboxProviders.map(renderRow)}</ul>
              </section>
            )}
          </>
        ) : null}
      </div>

      <ProviderKeyDialog
        provider={
          keyDialog
            ? { id: keyDialog.provider.id, label: keyDialog.provider.label, envVar: keyDialog.provider.envVar }
            : null
        }
        mode={keyDialog?.mode ?? "add"}
        onSave={handleSaveKey}
        onClose={() => setKeyDialog(null)}
      />

      <Dialog
        open={removeTarget !== null}
        onOpenChange={(next) => {
          if (!next && !removing) setRemoveTarget(null);
        }}
      >
        <DialogContent data-slot="provider-remove-dialog" showCloseButton={!removing}>
          <DialogHeader>
            <DialogTitle>Remove {removeTarget?.label} key?</DialogTitle>
            <DialogDescription>
              Remove the stored {removeTarget?.label} key? This can&apos;t be undone.{" "}
              {removeTarget?.envVar} in the environment, if set, will be used instead.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={removing}
              onClick={() => setRemoveTarget(null)}
              className="h-8 px-3 text-xs"
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={removing}
              onClick={() => void handleRemove()}
              className="h-8 px-3 text-xs font-semibold"
            >
              {removing && <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />}
              Remove key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function providerLabel(data: ProvidersListResponse, id: ProviderId): string {
  return data.providers.find((row) => row.id === id)?.label ?? id;
}

function StatusBadge({ row }: { row: ProviderRow }) {
  if (row.source === "none" || !row.status) {
    return (
      <span data-slot="provider-status" data-status="none" className="font-mono text-xs text-muted-foreground">
        —
      </span>
    );
  }
  const tested = row.lastTestedAt
    ? { title: row.lastTestedAt, label: formatTested(row.lastTestedAt) }
    : null;
  if (row.status === "ok") {
    return (
      <span
        data-slot="provider-status"
        data-status="ok"
        title={tested ? `Last tested ${tested.label} (${tested.title})` : undefined}
      >
        <Badge className="border-status-ok/40 bg-status-ok-surface text-status-ok">
          <CheckCircle2 aria-hidden />
          Tested OK
        </Badge>
      </span>
    );
  }
  if (row.status === "error") {
    return (
      <span
        data-slot="provider-status"
        data-status="error"
        title={row.lastError ?? (tested ? `Last tested ${tested.label} (${tested.title})` : undefined)}
      >
        <Badge variant="destructive">
          <AlertTriangle aria-hidden />
          Error
        </Badge>
      </span>
    );
  }
  return (
    <span data-slot="provider-status" data-status="untested">
      <Badge variant="outline">Not tested</Badge>
    </span>
  );
}
