import type { SandboxLimits } from "@deepagentsdk/factory-protocol";

/** What every run gets unless `runtime.yaml` says otherwise. */
export const DEFAULT_RUN_LIMITS: SandboxLimits = { vcpus: 2, memoryGb: 4, diskGb: 10, hours: 2 };

/** For tasks whose factory comes from a repo. */
export const MAX_CHILD_RUNS = 10;

/**
 * Reads `limits`, from `runtime.yaml` or the environment. Strict, because a limit that is misspelt
 * and ignored would leave runs with more than intended. An empty value counts as missing.
 */
export function parseRunLimits(raw: unknown): Partial<SandboxLimits> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("runtime.yaml 'limits' must be a mapping.");
  const limits: Partial<SandboxLimits> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_RUN_LIMITS, key)) {
      throw new Error(`runtime.yaml has an unknown setting: 'limits.${key}'.`);
    }
    const text = String(value ?? "").trim();
    if (!text) continue;
    const limit = Number(text);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(`The limit '${key}' must be a number above 0, not '${text}'.`);
    }
    limits[key as keyof SandboxLimits] = limit;
  }
  return limits;
}
