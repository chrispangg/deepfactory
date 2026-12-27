import type { HarnessAdapter } from "@deepagentsdk/factory-protocol";
import type { ResolvedWorker } from "@deepagentsdk/factory-spec";
import { modelForHarness } from "./provider-catalogue.ts";
import {
  getActiveProviderCredentialStore,
  providerAuthEnv,
  type ProviderCredentialStore,
} from "./provider-credentials.ts";

/**
 * Provider keys for a worker that uses `auth.source: environment` (the default): stored credentials
 * from Settings → Providers first, then this process's environment. Returns only the keys the
 * harness declares, never the rest of the environment. With nothing stored this is exactly the
 * environment lookup it always was.
 */
export function resolveEnvironmentAuth(
  harness: HarnessAdapter,
  worker: ResolvedWorker | undefined,
  env: Record<string, string | undefined> = providerAuthEnv(),
): Record<string, string> {
  const configured = worker?.execution.kind === "harness" ? worker.execution.harness : undefined;
  if (configured?.type === harness.type && configured.auth?.source === "secret") return {};

  const keys: Record<string, string> = {};
  for (const name of harness.environmentAuthKeys ?? []) {
    const value = env[name];
    if (value) keys[name] = value;
  }
  return keys;
}

/**
 * Model settings a run takes from its worker. A run that switches to another agent CLI doesn't
 * take them, because the worker's model name belongs to the original CLI's provider.
 */
export function resolveWorkerModel(
  worker: ResolvedWorker | undefined,
  harnessType: string,
): { model?: string; reasoningLevel?: string } {
  // The mock agent uses no model, so naming the worker's would mislead whoever reads the run.
  if (!worker || harnessType === "mock") return {};
  if (worker.execution.kind === "model") return { model: worker.execution.model };
  const { type, model, reasoningLevel } = worker.execution.harness;
  if (harnessType !== type) return {};
  return { model, ...(reasoningLevel ? { reasoningLevel } : {}) };
}

export interface ResolveRunAgentOptions {
  /** The credential store to consult; defaults to the active one set at bootstrap. */
  credentials?: ProviderCredentialStore;
}

/**
 * Which agent and model a new run gets. `planAgent` in `apps/web/src/lib/agents.ts` tells people
 * the same before they start one, so change them together.
 *
 * Order: what the request asks for → the server's override → the worker's own harness → the stored
 * default harness (when its provider has a credential) → the practice agent when there is a
 * credential store and no model provider key anywhere → `claude-code`.
 */
export function resolveRunAgent(
  request: { harness?: string; model?: string; reasoningLevel?: string },
  worker: ResolvedWorker | undefined,
  forceHarnessType?: string,
  options: ResolveRunAgentOptions = {},
): { harnessType: string; model?: string; reasoningLevel?: string } {
  const store = options.credentials ?? getActiveProviderCredentialStore();
  const defaults = store?.defaults() ?? null;
  const storedHarness =
    defaults?.harness &&
    defaults.harness.trim() &&
    (defaults.harness === "mock" ||
      (defaults.provider !== null && store!.sourceOf(defaults.provider) !== "none"))
      ? defaults.harness
      : undefined;
  const mockFallback = store && !storedHarness && !store.hasModelProviderCredential() ? "mock" : undefined;
  const askedHarness = request.harness?.trim();
  const workerHarness = worker?.execution.kind === "harness" ? worker.execution.harness.type : undefined;
  const askedModel = request.model?.trim();
  const askedReasoning = request.reasoningLevel?.trim();

  const harnessType =
    askedHarness || forceHarnessType || workerHarness || storedHarness || mockFallback || "claude-code";

  if (harnessType === "mock") {
    // The practice agent uses no model of its own. A model named by the caller (or a server that
    // was told to run mock) is kept as it always was; the zero-credential fallback names none.
    const keepAsked = Boolean(askedHarness || forceHarnessType || workerHarness === "mock");
    return {
      harnessType,
      ...(keepAsked && askedModel ? { model: askedModel } : {}),
      ...(askedReasoning ? { reasoningLevel: askedReasoning } : {}),
    };
  }

  const inherited = resolveWorkerModel(worker, harnessType);
  let model = askedModel || inherited.model;
  if (
    !model &&
    defaults &&
    storedHarness &&
    harnessType === storedHarness &&
    defaults.provider !== null &&
    defaults.model
  ) {
    model = modelForHarness(defaults.provider, defaults.model, harnessType);
  }
  const reasoningLevel = askedReasoning || inherited.reasoningLevel;
  return {
    harnessType,
    ...(model ? { model } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
  };
}
