import type { HarnessAdapter } from "@deepagentsdk/factory-protocol";
import type { ResolvedWorker } from "@deepagentsdk/factory-spec";

/**
 * Provider keys from this process's environment for a worker that uses `auth.source: environment`
 * (the default). Returns only the keys the harness declares, never the rest of the environment.
 */
export function resolveEnvironmentAuth(
  harness: HarnessAdapter,
  worker: ResolvedWorker | undefined,
  env: Record<string, string | undefined> = process.env,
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

/**
 * Which agent and model a new run gets. `planAgent` in `apps/web/src/lib/agents.ts` tells people
 * the same before they start one, so change them together.
 */
export function resolveRunAgent(
  request: { harness?: string; model?: string; reasoningLevel?: string },
  worker: ResolvedWorker | undefined,
  forceHarnessType?: string,
): { harnessType: string; model?: string; reasoningLevel?: string } {
  const harnessType =
    request.harness?.trim() ||
    forceHarnessType ||
    (worker?.execution.kind === "harness" ? worker.execution.harness.type : undefined) ||
    "claude-code";
  const inherited = resolveWorkerModel(worker, harnessType);
  const model = request.model?.trim() || inherited.model;
  const reasoningLevel = request.reasoningLevel?.trim() || inherited.reasoningLevel;
  return {
    harnessType,
    ...(model ? { model } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
  };
}
