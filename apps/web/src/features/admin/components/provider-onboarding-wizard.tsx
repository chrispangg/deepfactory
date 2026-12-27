"use client";

import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { BrandMark } from "@/components/brand-mark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { ADMIN_ROUTES, HOME_ROUTE } from "@/lib/control-plane-routes";
import { cn } from "@/lib/utils";
import type {
  HarnessOption,
  OnboardingStatus,
  ProviderDefaults,
  ProviderDefaultsRequest,
  ProviderId,
  ProviderModelsResponse,
  ProviderRow,
  ProvidersListResponse,
} from "@/types/api";
import { ProviderKeyField } from "./provider-key-dialog";

type WizardStep = "add-key" | "choose-default" | "done";

const PRACTICE_AGENT = "Practice agent (no key)";

interface ProviderOnboardingWizardProps {
  /** The signed-in admin's name, shown on step 2. */
  signedInAs: string | null;
  /** Snapshot from `GET /api/v1/onboarding` when the wizard mounted. Drives the resume step. */
  initialStatus: OnboardingStatus;
  /** Reloads the onboarding state in the Control Plane context. */
  refreshOnboarding: () => Promise<void>;
  /** Called after the run defaults were saved, so the shell's health data stays current. */
  onDefaultsSaved?: () => void | Promise<void>;
  /** Called before the completion state is propagated, so the page keeps rendering step 4. */
  onCompleted: () => void;
}

/** The step a returning admin lands on. Steps 2-4 of the four-step flow (step 1 is sign-in). */
function initialStep(status: OnboardingStatus): WizardStep {
  if (status.step === "choose-default") return "choose-default";
  if (status.step === "done" || status.status === "done") return "done";
  return "add-key";
}

/** Mirrors `modelForHarness` in packages/core/src/provider-catalogue.ts. */
function modelStringFor(provider: string, model: string, harness: string): string {
  if (!model) return model;
  return harness === "pi" || harness === "opencode" ? `${provider}/${model}` : model;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const SELECT_CLASS =
  "h-9 w-full rounded-[2px] border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-50";

const LABEL_CLASS =
  "block font-mono text-[11px] tracking-wider text-muted-foreground uppercase";

function StepHeader({
  step,
  signedInAs,
}: {
  step: WizardStep;
  signedInAs: string | null;
}) {
  const stepNumber = step === "add-key" ? 2 : step === "choose-default" ? 3 : 4;
  const title =
    step === "add-key"
      ? "Add a provider API key"
      : step === "choose-default"
        ? "Choose your default model"
        : "Finish setup";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
        <span>Step {stepNumber} of 4</span>
        <span>{title}</span>
      </div>
      {step === "add-key" && signedInAs && (
        <p className="font-mono text-[11px] text-muted-foreground">Signed in as {signedInAs}.</p>
      )}
    </div>
  );
}

/**
 * The first-run admin onboarding wizard (spec §7). Only admins on a server with no provider
 * credentials ever reach it: the shell redirects everyone else away. Secrets are write-only here —
 * a saved key is only ever shown as the server's mask (`••••last4`), never re-displayed.
 */
export function ProviderOnboardingWizard({
  signedInAs,
  initialStatus,
  refreshOnboarding,
  onDefaultsSaved,
  onCompleted,
}: ProviderOnboardingWizardProps) {
  const router = useRouter();
  const [step, setStep] = useState<WizardStep>(() => initialStep(initialStatus));

  const [data, setData] = useState<ProvidersListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stepError, setStepError] = useState<string | null>(null);
  const [skipping, setSkipping] = useState(false);

  const loadProviders = useCallback(async () => {
    try {
      const res = await api.listProviders();
      setData(res);
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err, "Could not load the provider list."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  // Persist `in_progress` as soon as the admin is on step 2, so a refresh or a later sign-in
  // resumes here instead of starting over.
  const progressMarked = useRef(false);
  useEffect(() => {
    if (progressMarked.current) return;
    if (step !== "add-key") return;
    progressMarked.current = true;
    if (initialStatus.status !== "pending") return;
    void (async () => {
      try {
        await api.putOnboarding({ status: "in_progress", step: "add-key" });
        await refreshOnboarding();
      } catch {
        // Progress is advisory: the wizard still works if the write failed.
      }
    })();
  }, [step, initialStatus.status, refreshOnboarding]);

  const providers = useMemo(() => data?.providers ?? [], [data]);
  const modelProviders = useMemo(
    () => providers.filter((p) => p.kind === "model-provider"),
    [providers],
  );
  const serviceProviders = useMemo(
    () => providers.filter((p) => p.kind === "service"),
    [providers],
  );
  const harnesses = useMemo(() => data?.harnesses ?? [], [data]);
  const configuredIds = useMemo(
    () => new Set(providers.filter((p) => p.source !== "none").map((p) => p.id)),
    [providers],
  );
  const harnessAvailable = useCallback(
    (h: HarnessOption) => h.providers.length === 0 || h.providers.some((p) => configuredIds.has(p)),
    [configuredIds],
  );
  const availableHarnesses = useMemo(
    () => harnesses.filter(harnessAvailable),
    [harnesses, harnessAvailable],
  );
  const realHarnesses = useMemo(
    () => availableHarnesses.filter((h) => h.id !== "mock"),
    [availableHarnesses],
  );
  const harnessLabel = useCallback(
    (id: string) => {
      if (id === "mock") return "the practice agent";
      return harnesses.find((h) => h.id === id)?.name ?? id;
    },
    [harnesses],
  );

  const updateRow = useCallback((row: ProviderRow) => {
    setData((prev) =>
      prev
        ? { ...prev, providers: prev.providers.map((p) => (p.id === row.id ? row : p)) }
        : prev,
    );
  }, []);

  // ---------------------------------------------------------------------------
  // Step 2: add a key + optional test
  // ---------------------------------------------------------------------------
  const [providerId, setProviderId] = useState<ProviderId>("anthropic");
  const [providerPicked, setProviderPicked] = useState(false);
  const [keyValue, setKeyValue] = useState("");
  const [editing, setEditing] = useState(true);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [savedProviderId, setSavedProviderId] = useState<ProviderId | null>(null);

  const selected = providers.find((p) => p.id === providerId) ?? null;

  // Land on the provider that already has a key (resume) or the default one from a previous run.
  const providerInitialized = useRef(false);
  useEffect(() => {
    if (providerInitialized.current || providers.length === 0) return;
    providerInitialized.current = true;
    const preferred =
      (data?.defaults?.provider && providers.find((p) => p.id === data.defaults?.provider)) ||
      providers.find((p) => p.source === "stored") ||
      providers.find((p) => p.kind === "model-provider");
    if (preferred) setProviderId(preferred.id);
    setProviderPicked(true);
  }, [providers, data?.defaults?.provider]);

  // Any change of provider starts a fresh key/test interaction. A provider whose key is already
  // stored starts read-only (masked + Test/Replace); one with no key starts on the key field.
  const lastProviderRef = useRef<ProviderId | null>(null);
  useEffect(() => {
    if (!providerPicked) return;
    if (lastProviderRef.current === providerId) return;
    lastProviderRef.current = providerId;
    setKeyValue("");
    setKeyError(null);
    setTestResult(null);
    setNotice(null);
    setEditing((providers.find((p) => p.id === providerId)?.source ?? "none") !== "stored");
  }, [providerId, providers, providerPicked]);

  const handleSaveKey = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected) return;
    if (!keyValue.trim()) {
      setKeyError("Paste the API key to continue.");
      return;
    }
    setSaving(true);
    setKeyError(null);
    setNotice(null);
    setTestResult(null);
    try {
      const res = await api.setProviderKey(selected.id, keyValue);
      updateRow(res.provider);
      setSavedProviderId(res.provider.id);
      setKeyValue("");
      setEditing(false);
      setNotice(`Saved ${res.provider.label} key.`);
      void refreshOnboarding();
    } catch (err) {
      setKeyError(errorMessage(err, "Could not save the key."));
    } finally {
      setSaving(false);
    }
  };

  const handleTestKey = async () => {
    if (!selected) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testProvider(selected.id);
      updateRow(res.provider);
      if (res.ok) {
        setTestResult({ ok: true, message: "Tested OK" });
      } else {
        setTestResult({
          ok: false,
          message: res.error ?? "The provider rejected the key.",
        });
      }
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err, "The test request failed.") });
    } finally {
      setTesting(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Step 3: default harness + model
  // ---------------------------------------------------------------------------
  const [harnessId, setHarnessId] = useState<string | null>(null);
  const [defaultProviderId, setDefaultProviderId] = useState<ProviderId | null>(null);
  const [modelId, setModelId] = useState("");
  const [models, setModels] = useState<ProviderModelsResponse | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsError, setDefaultsError] = useState<string | null>(null);
  const [savedDefaults, setSavedDefaults] = useState<ProviderDefaults | null>(null);

  const storedDefaults = data?.defaults ?? null;

  // Seed the step-3 selections once from the stored defaults / the provider just configured.
  const defaultsInitialized = useRef(false);
  useEffect(() => {
    if (step !== "choose-default" || defaultsInitialized.current) return;
    if (loading || !data) return;
    defaultsInitialized.current = true;

    const stored = storedDefaults;
    const storedHarnessOk =
      stored?.harness && availableHarnesses.some((h) => h.id === stored.harness);
    const realIds = realHarnesses.map((h) => h.id);
    const nextHarness: string = storedHarnessOk
      ? stored!.harness
      : realIds.includes("pi")
        ? "pi"
        : (realIds[0] ?? "mock");

    if (nextHarness === "mock") {
      setHarnessId("mock");
      setDefaultProviderId(null);
      setModelId("");
      return;
    }

    const option = availableHarnesses.find((h) => h.id === nextHarness);
    const candidates = (option?.providers ?? []).filter((p) => configuredIds.has(p));
    let nextProvider: ProviderId | null = null;
    if (
      stored &&
      stored.harness === nextHarness &&
      stored.provider &&
      candidates.includes(stored.provider)
    ) {
      nextProvider = stored.provider;
    } else if (savedProviderId && candidates.includes(savedProviderId)) {
      nextProvider = savedProviderId;
    } else if (
      selected &&
      selected.kind === "model-provider" &&
      candidates.includes(selected.id)
    ) {
      nextProvider = selected.id;
    } else {
      nextProvider = candidates[0] ?? null;
    }

    setHarnessId(nextHarness);
    setDefaultProviderId(nextProvider);
    setModelId(
      stored && stored.harness === nextHarness && stored.provider === nextProvider
        ? (stored.model ?? "")
        : "",
    );
  }, [
    step,
    data,
    loading,
    storedDefaults,
    availableHarnesses,
    realHarnesses,
    configuredIds,
    savedProviderId,
    selected,
  ]);

  // Fetch the model catalogue of the selected provider (built-in fallback comes from the server).
  useEffect(() => {
    if (step !== "choose-default") return;
    if (!harnessId || harnessId === "mock" || !defaultProviderId) {
      setModels(null);
      setModelsError(null);
      setModelsLoading(false);
      return;
    }
    let active = true;
    setModelsLoading(true);
    setModelsError(null);
    void (async () => {
      try {
        const res = await api.getProviderModels(defaultProviderId);
        if (!active) return;
        setModels(res);
        setModelId((prev) => prev || res.models[0]?.id || "");
      } catch (err) {
        if (!active) return;
        setModels(null);
        setModelsError(errorMessage(err, "Could not load the model list."));
      } finally {
        if (active) setModelsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [step, defaultProviderId, harnessId]);

  const handleHarnessChange = (nextHarness: string) => {
    setHarnessId(nextHarness);
    setDefaultsError(null);
    if (nextHarness === "mock") {
      setDefaultProviderId(null);
      setModelId("");
      return;
    }
    const option = availableHarnesses.find((h) => h.id === nextHarness);
    const candidates = (option?.providers ?? []).filter((p) => configuredIds.has(p));
    const nextProvider: ProviderId | null =
      defaultProviderId && candidates.includes(defaultProviderId)
        ? defaultProviderId
        : savedProviderId && candidates.includes(savedProviderId)
          ? savedProviderId
          : (candidates[0] ?? null);
    setDefaultProviderId(nextProvider);
    setModelId(
      storedDefaults &&
        storedDefaults.harness === nextHarness &&
        storedDefaults.provider === nextProvider
        ? (storedDefaults.model ?? "")
        : "",
    );
  };

  const handleProviderChange = (nextProvider: ProviderId) => {
    setDefaultProviderId(nextProvider);
    setDefaultsError(null);
    setModelId(
      storedDefaults &&
        storedDefaults.harness === harnessId &&
        storedDefaults.provider === nextProvider
        ? (storedDefaults.model ?? "")
        : "",
    );
  };

  const modelOptions = models?.models ?? [];
  const modelInList = !modelId || modelOptions.some((m) => m.id === modelId);
  const defaultProviderRow = providers.find((p) => p.id === defaultProviderId) ?? null;

  const previewText =
    !harnessId || harnessId === "mock"
      ? "New runs will use the practice agent (no model calls)."
      : defaultProviderId && modelId
        ? `New runs will use ${harnessLabel(harnessId)} with`
        : "Pick a provider and a model for new runs.";

  // ---------------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------------
  const handleContinueToDefaults = async () => {
    setStepError(null);
    try {
      await api.putOnboarding({ status: "in_progress", step: "choose-default" });
      await refreshOnboarding();
    } catch (err) {
      setStepError(
        `Couldn't save your progress: ${errorMessage(err, "the server did not accept the update.")}`,
      );
      return;
    }
    setStep("choose-default");
  };

  const handleSaveDefaults = async () => {
    if (!harnessId) return;
    setDefaultsError(null);
    if (harnessId !== "mock" && (!defaultProviderId || !modelId)) {
      setDefaultsError("Pick a provider and a model to continue.");
      return;
    }
    setSavingDefaults(true);
    try {
      const body: ProviderDefaultsRequest =
        harnessId === "mock"
          ? { harness: "mock" }
          : { harness: harnessId, provider: defaultProviderId!, model: modelId };
      const res = await api.setProviderDefaults(body);
      setSavedDefaults(res.defaults);
      await onDefaultsSaved?.();
      await api.putOnboarding({ status: "done", step: "done" });
      onCompleted();
      await refreshOnboarding();
      setStep("done");
    } catch (err) {
      setDefaultsError(errorMessage(err, "Could not save the run defaults."));
    } finally {
      setSavingDefaults(false);
    }
  };

  const handleConfigureLater = async () => {
    setStepError(null);
    setSkipping(true);
    try {
      await api.putOnboarding({ status: "skipped" });
      await refreshOnboarding();
      router.replace(HOME_ROUTE);
    } catch (err) {
      setStepError(errorMessage(err, "Could not dismiss setup."));
      setSkipping(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const providerSelectId = useId();
  const harnessSelectId = useId();
  const defaultProviderSelectId = useId();
  const modelSelectId = useId();

  const summaryDefaults = savedDefaults ?? storedDefaults;
  const configuredProviders = providers.filter((p) => p.source !== "none");

  return (
    <div
      data-slot="onboarding-wizard"
      data-step={step}
      className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-4 px-4 py-8 sm:py-12"
    >
      <div className="flex items-center gap-2.5">
        <BrandMark size={24} />
        <div>
          <div className="font-display text-[22px] leading-none text-foreground">DeepFactory</div>
          <div className="font-mono text-[11px] text-muted-foreground">First-run setup</div>
        </div>
      </div>

      <div className="rounded-[2px] border-2 border-border-strong bg-card p-5 text-card-foreground sm:p-6">
        <StepHeader step={step} signedInAs={signedInAs} />

        {stepError && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-[2px] border border-status-fail/40 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{stepError}</span>
          </div>
        )}

        {step === "add-key" && (
          <div className="mt-4 space-y-4">
            <div className="space-y-1">
              <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                Add a provider API key
              </h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                Pick a provider and paste its API key. DeepFactory stores it encrypted on the
                server, so you never have to edit{" "}
                <code className="font-mono text-foreground">.env</code>.
              </p>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 rounded-[2px] border border-border bg-background p-4 font-mono text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
                Loading providers...
              </div>
            ) : loadError ? (
              <div
                role="alert"
                className="space-y-2 rounded-[2px] border border-status-fail/40 bg-status-fail-surface p-3 font-mono text-xs text-status-fail"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 break-words">{loadError}</span>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setLoading(true);
                    void loadProviders();
                  }}
                  className="h-7 px-2 text-xs"
                >
                  <RefreshCw className="mr-1.5 size-3 w-3" aria-hidden />
                  Retry
                </Button>
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <label htmlFor={providerSelectId} className={LABEL_CLASS}>
                    Provider
                  </label>
                  <select
                    id={providerSelectId}
                    aria-label="Provider"
                    value={providerId}
                    disabled={saving || testing}
                    onChange={(event) => setProviderId(event.target.value as ProviderId)}
                    className={SELECT_CLASS}
                  >
                    <optgroup label="Model providers">
                      {modelProviders.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                          {p.source === "stored"
                            ? " (key saved)"
                            : p.source === "env"
                              ? " (in environment)"
                              : ""}
                        </option>
                      ))}
                    </optgroup>
                    {serviceProviders.length > 0 && (
                      <optgroup label="Optional: repository & registry tokens">
                        {serviceProviders.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label} ({p.envVar})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>

                {selected && (
                  <div className="space-y-3 rounded-[2px] border border-border bg-background p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-foreground">
                        <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
                        <span>{selected.label}</span>
                        <span className="text-muted-foreground">{selected.envVar}</span>
                      </div>
                      <div data-slot="provider-key-status" className="flex items-center gap-2">
                        {selected.source === "stored" ? (
                          <>
                            <code className="rounded-[2px] border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-foreground">
                              {selected.masked ?? "••••"}
                            </code>
                            {selected.status === "ok" ? (
                              <Badge
                                variant="outline"
                                className="border-status-ok/50 font-mono text-[10px] text-status-ok"
                              >
                                Tested OK
                              </Badge>
                            ) : selected.status === "error" ? (
                              <Badge
                                variant="outline"
                                className="border-status-fail/50 font-mono text-[10px] text-status-fail"
                              >
                                Error
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="font-mono text-[10px]">
                                Not tested
                              </Badge>
                            )}
                          </>
                        ) : selected.source === "env" ? (
                          <Badge variant="outline" className="font-mono text-[10px]">
                            From environment
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="font-mono text-[10px]">
                            Not configured
                          </Badge>
                        )}
                      </div>
                    </div>

                    {selected.source === "env" && !editing && (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        Using <code className="font-mono text-foreground">{selected.envVar}</code>{" "}
                        from the environment. Add a key here to store one on the server instead.
                      </p>
                    )}
                    {selected.source === "stored" && selected.status === "error" && selected.lastError && (
                      <p className="font-mono text-xs break-words text-status-fail">
                        {selected.lastError}
                      </p>
                    )}

                    {!editing && selected.source !== "none" && (
                      <div className="flex flex-wrap items-center gap-2">
                        {selected.testable && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={testing || saving}
                            onClick={() => void handleTestKey()}
                            className="h-8 px-3 text-xs"
                          >
                            {testing ? (
                              <>
                                <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                                Testing…
                              </>
                            ) : (
                              <>
                                <ShieldCheck className="mr-1.5 size-3.5" aria-hidden />
                                Test key
                              </>
                            )}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={testing || saving}
                          onClick={() => {
                            setKeyValue("");
                            setKeyError(null);
                            setTestResult(null);
                            setNotice(null);
                            setEditing(true);
                          }}
                          className="h-8 px-3 text-xs"
                        >
                          {selected.source === "stored" ? "Replace key" : "Add stored key"}
                        </Button>
                        {!selected.testable && (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            This token has no test endpoint.
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {selected && editing && (
                  <form onSubmit={(e) => void handleSaveKey(e)} className="space-y-3">
                    {selected.source === "stored" && (
                      <p className="font-mono text-[11px] text-muted-foreground">
                        Saving replaces the current key and resets its test status.
                      </p>
                    )}
                    <ProviderKeyField
                      providerLabel={selected.label}
                      value={keyValue}
                      onChange={setKeyValue}
                      error={keyError}
                      disabled={saving}
                      autoFocus
                      placeholder={`${selected.envVar} value`}
                    />
                    <div className="flex items-center gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        disabled={saving || !keyValue.trim()}
                        className="h-8 px-3 text-xs font-semibold"
                      >
                        {saving ? (
                          <>
                            <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                            Saving...
                          </>
                        ) : (
                          "Save key"
                        )}
                      </Button>
                      {selected.source !== "none" && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={saving}
                          onClick={() => {
                            setKeyValue("");
                            setKeyError(null);
                            setEditing(false);
                          }}
                          className="h-8 px-3 text-xs"
                        >
                          Cancel
                        </Button>
                      )}
                    </div>
                  </form>
                )}

                {notice && (
                  <p role="status" className="flex items-center gap-1.5 font-mono text-xs text-status-ok">
                    <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                    {notice}
                  </p>
                )}

                {testResult && (
                  <div
                    role={testResult.ok ? "status" : "alert"}
                    data-slot="key-test-result"
                    className={cn(
                      "flex items-start gap-2 rounded-[2px] border px-3 py-2 font-mono text-xs",
                      testResult.ok
                        ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
                        : "border-status-fail/50 bg-status-fail-surface text-status-fail",
                    )}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    ) : (
                      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    )}
                    <span className="min-w-0 break-words">{testResult.message}</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {step === "choose-default" && (
          <div className="mt-4 space-y-4">
            <div className="space-y-1">
              <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                Choose your default model
              </h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                Pick the harness and model new runs use by default. Only harnesses your saved keys
                unlock are listed.
              </p>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
                <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
                Loading providers...
              </div>
            ) : (
              <>
                {realHarnesses.length === 0 && (
                  <div className="rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-xs text-muted-foreground">
                    Add a key to unlock real models. Until then, new runs use the practice agent.
                  </div>
                )}

                <div className="space-y-1.5">
                  <label htmlFor={harnessSelectId} className={LABEL_CLASS}>
                    Default harness
                  </label>
                  <select
                    id={harnessSelectId}
                    aria-label="Default harness"
                    value={harnessId ?? ""}
                    onChange={(event) => handleHarnessChange(event.target.value)}
                    className={SELECT_CLASS}
                  >
                    {availableHarnesses.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.id === "mock" ? PRACTICE_AGENT : h.name}
                      </option>
                    ))}
                  </select>
                </div>

                {harnessId && harnessId !== "mock" && (
                  <>
                    <div className="space-y-1.5">
                      <label htmlFor={defaultProviderSelectId} className={LABEL_CLASS}>
                        Provider
                      </label>
                      <select
                        id={defaultProviderSelectId}
                        aria-label="Default provider"
                        value={defaultProviderId ?? ""}
                        onChange={(event) =>
                          handleProviderChange(event.target.value as ProviderId)
                        }
                        className={SELECT_CLASS}
                      >
                        {(availableHarnesses.find((h) => h.id === harnessId)?.providers ?? [])
                          .filter((p) => configuredIds.has(p))
                          .map((p) => {
                            const row = providers.find((r) => r.id === p);
                            return (
                              <option key={p} value={p}>
                                {row?.label ?? p}
                                {row?.source === "stored" && row.masked
                                  ? ` (${row.masked})`
                                  : row?.source === "env"
                                    ? " (in environment)"
                                    : ""}
                              </option>
                            );
                          })}
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor={modelSelectId} className={LABEL_CLASS}>
                        Model
                      </label>
                      <select
                        id={modelSelectId}
                        aria-label="Model"
                        value={modelId}
                        disabled={modelsLoading || !defaultProviderId}
                        onChange={(event) => {
                          setModelId(event.target.value);
                          setDefaultsError(null);
                        }}
                        className={SELECT_CLASS}
                      >
                        {modelsLoading && <option value="">Loading models...</option>}
                        {!modelsLoading && !modelInList && (
                          <option value={modelId}>{modelId} (not in list)</option>
                        )}
                        {!modelsLoading &&
                          modelOptions.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name ? `${m.name} (${m.id})` : m.id}
                            </option>
                          ))}
                      </select>
                      {models?.source === "builtin" && (
                        <p className="font-mono text-[11px] leading-relaxed text-muted-foreground">
                          Built-in list — live catalogue unavailable
                          {models.fallbackReason ? ` (${models.fallbackReason})` : ""}.
                        </p>
                      )}
                      {modelsError && (
                        <p role="alert" className="font-mono text-xs text-status-fail">
                          {modelsError}
                        </p>
                      )}
                      {defaultProviderRow &&
                        defaultProviderRow.source === "stored" &&
                        defaultProviderRow.status !== "ok" && (
                          <p
                            data-slot="untested-caption"
                            className="font-mono text-[11px] leading-relaxed text-muted-foreground"
                          >
                            The {defaultProviderRow.label} key wasn&apos;t tested. Models come from
                            the backend&apos;s model catalogue.
                          </p>
                        )}
                      {defaultProviderRow && defaultProviderRow.source === "env" && (
                        <p className="font-mono text-[11px] leading-relaxed text-muted-foreground">
                          Using {defaultProviderRow.label} from{" "}
                          <code className="font-mono text-foreground">
                            {defaultProviderRow.envVar}
                          </code>{" "}
                          in the environment.
                        </p>
                      )}
                    </div>
                  </>
                )}

                <div
                  data-slot="default-preview"
                  className="flex items-start gap-2 rounded-[2px] border border-border bg-background px-3 py-2 text-xs text-foreground"
                >
                  <Sparkles className="mt-0.5 size-3.5 shrink-0 text-signal-text" aria-hidden />
                  <span>
                    {previewText}
                    {harnessId && harnessId !== "mock" && defaultProviderId && modelId && (
                      <>
                        {" "}
                        <code className="rounded-[2px] border border-border bg-card px-1 py-0.5 font-mono text-[11px]">
                          {modelStringFor(defaultProviderId, modelId, harnessId)}
                        </code>
                        .
                      </>
                    )}
                  </span>
                </div>

                {defaultsError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-[2px] border border-status-fail/40 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
                  >
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    <span className="min-w-0 break-words">{defaultsError}</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {step === "done" && (
          <div className="mt-4 space-y-4">
            <div className="space-y-1">
              <h1 className="font-display text-2xl leading-none tracking-wide text-foreground">
                You&apos;re all set
              </h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                DeepFactory is ready. New runs use your default harness and stored key — no{" "}
                <code className="font-mono text-foreground">.env</code> edits and no restart.
              </p>
            </div>

            <div className="space-y-2 rounded-[2px] border border-border bg-background p-3 text-xs">
              <div className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                Configured providers
              </div>
              {configuredProviders.length === 0 ? (
                <p className="text-muted-foreground">
                  None yet. You can add a key any time under Settings → Providers.
                </p>
              ) : (
                <ul className="space-y-1.5">
                  {configuredProviders.map((p) => (
                    <li
                      key={p.id}
                      data-slot="configured-provider"
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="font-mono text-foreground">{p.label}</span>
                      {p.source === "stored" ? (
                        <code className="rounded-[2px] border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                          {p.masked ?? "••••"}
                        </code>
                      ) : (
                        <span className="font-mono text-[11px] text-muted-foreground">
                          From environment ({p.envVar})
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="border-t border-border pt-2">
                <div className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                  Default for new runs
                </div>
                {summaryDefaults ? (
                  summaryDefaults.harness === "mock" || !summaryDefaults.provider ? (
                    <p className="mt-1 text-foreground">
                      {PRACTICE_AGENT} — no model calls.
                    </p>
                  ) : (
                    <p className="mt-1 text-foreground">
                      {harnessLabel(summaryDefaults.harness)} with{" "}
                      <code className="rounded-[2px] border border-border bg-card px-1 py-0.5 font-mono text-[11px]">
                        {summaryDefaults.modelString ??
                          modelStringFor(
                            summaryDefaults.provider,
                            summaryDefaults.model ?? "",
                            summaryDefaults.harness,
                          )}
                      </code>
                    </p>
                  )
                ) : (
                  <p className="mt-1 text-muted-foreground">
                    Not set — new runs use the server&apos;s factory default harness.
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button asChild size="sm" className="h-8 px-3 text-xs font-semibold">
                <Link href={HOME_ROUTE}>Go to dashboard</Link>
              </Button>
              <Button asChild size="sm" variant="outline" className="h-8 px-3 text-xs">
                <Link href={ADMIN_ROUTES.providers}>Manage providers</Link>
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={skipping || saving || testing || savingDefaults}
          onClick={() => void handleConfigureLater()}
          className="h-8 px-2 text-xs text-muted-foreground"
        >
          {skipping ? (
            <>
              <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
              Skipping...
            </>
          ) : (
            "Configure later"
          )}
        </Button>

        {step === "add-key" && (
          <Button
            type="button"
            size="sm"
            disabled={
              loading ||
              Boolean(loadError) ||
              saving ||
              testing ||
              (editing && keyValue.trim().length > 0)
            }
            onClick={() => void handleContinueToDefaults()}
            className="h-8 px-3 text-xs font-semibold"
          >
            Next: choose a model
          </Button>
        )}

        {step === "choose-default" && (
          <Button
            type="button"
            size="sm"
            disabled={loading || Boolean(loadError) || savingDefaults || modelsLoading}
            onClick={() => void handleSaveDefaults()}
            className="h-8 px-3 text-xs font-semibold"
          >
            {savingDefaults ? (
              <>
                <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
                Saving...
              </>
            ) : (
              "Save defaults"
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
