import type {
  BudgetSettingsOverrides,
  BudgetSettingsSaveInput,
  SavedBudgetSettingsRecord,
  StateStore,
  TaskBudget,
} from "@deepagentsdk/factory-protocol";
import type { RunBudgetConfig } from "./auth-guardrails.ts";
import { DEFAULT_REPO_BUDGET, type RepoBudget } from "./repo-budget.ts";

/** Deployment-level budgets from `runtime.yaml` and environment variables (hard ceilings). */
export type DeploymentBudgets = RunBudgetConfig &
  TaskBudget & {
    repos?: Partial<RepoBudget>;
  };

export type BudgetUnit = "tokens" | "usd";
export type BudgetSource = "deployment" | "saved" | "default" | "unset";

export interface BudgetFieldPolicy {
  /** Deployment ceiling from runtime.yaml / env, when explicitly set. */
  deployment: number | null;
  /** Admin saved override, when set. */
  saved: number | null;
  /** Built-in default (repo factory ceilings only). */
  defaultValue: number | null;
  /** The value execution and display use. Null means the limit is not set. */
  effective: number | null;
  source: BudgetSource;
  /** True when an explicit deployment value is authoritative and cannot be changed in Settings. */
  locked: boolean;
  unit: BudgetUnit;
}

export interface EffectiveBudgetPolicy {
  agentRun: {
    maxRunTokens: BudgetFieldPolicy;
    maxRunCostUsd: BudgetFieldPolicy;
  };
  blueprintRun: {
    maxTaskTokens: BudgetFieldPolicy;
    maxTaskCostUsd: BudgetFieldPolicy;
  };
  repos: {
    maxTaskTokens: BudgetFieldPolicy;
    maxTaskCostUsd: BudgetFieldPolicy;
    maxDayCostUsd: BudgetFieldPolicy;
  };
}

export interface BudgetFieldPayload extends BudgetFieldPolicy {
  key: string;
  label: string;
  scope: string;
}

export interface BudgetSettingsPayload {
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  sections: {
    agentRun: BudgetFieldPayload[];
    blueprintRun: BudgetFieldPayload[];
    repos: BudgetFieldPayload[];
  };
}

function positiveLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function resolveField(
  deployment: number | null,
  saved: number | null,
  defaultValue: number | null,
  unit: BudgetUnit,
): BudgetFieldPolicy {
  return {
    deployment,
    saved,
    defaultValue,
    unit,
    effective: deployment ?? saved ?? defaultValue,
    source:
      deployment !== null
        ? "deployment"
        : saved !== null
          ? "saved"
          : defaultValue !== null
            ? "default"
            : "unset",
    locked: deployment !== null,
  };
}

/** Resolves deployment ceilings, saved admin overrides and built-in defaults in one place. */
export function resolveEffectiveBudgetPolicy(
  deployment: DeploymentBudgets = {},
  saved: BudgetSettingsOverrides = {},
): EffectiveBudgetPolicy {
  const depRepo = deployment.repos ?? {};
  const savedRepo = saved.repos ?? {};
  return {
    agentRun: {
      maxRunTokens: resolveField(
        positiveLimit(deployment.maxRunTokens),
        positiveLimit(saved.agentRun?.maxRunTokens),
        null,
        "tokens",
      ),
      maxRunCostUsd: resolveField(
        positiveLimit(deployment.maxRunCostUsd),
        positiveLimit(saved.agentRun?.maxRunCostUsd),
        null,
        "usd",
      ),
    },
    blueprintRun: {
      maxTaskTokens: resolveField(
        positiveLimit(deployment.maxTaskTokens),
        positiveLimit(saved.blueprintRun?.maxTaskTokens),
        null,
        "tokens",
      ),
      maxTaskCostUsd: resolveField(
        positiveLimit(deployment.maxTaskCostUsd),
        positiveLimit(saved.blueprintRun?.maxTaskCostUsd),
        null,
        "usd",
      ),
    },
    repos: {
      maxTaskTokens: resolveField(
        positiveLimit(depRepo.maxTaskTokens),
        positiveLimit(savedRepo.maxTaskTokens),
        DEFAULT_REPO_BUDGET.maxTaskTokens,
        "tokens",
      ),
      maxTaskCostUsd: resolveField(
        positiveLimit(depRepo.maxTaskCostUsd),
        positiveLimit(savedRepo.maxTaskCostUsd),
        DEFAULT_REPO_BUDGET.maxTaskCostUsd,
        "usd",
      ),
      maxDayCostUsd: resolveField(
        positiveLimit(depRepo.maxDayCostUsd),
        positiveLimit(savedRepo.maxDayCostUsd),
        DEFAULT_REPO_BUDGET.maxDayCostUsd,
        "usd",
      ),
    },
  };
}

/** One limit with a per-request override. Explicit deployment ceilings stay authoritative. */
function resolveWithOverride(field: BudgetFieldPolicy, override: number | undefined): number | undefined {
  if (override === undefined || !Number.isFinite(override) || override < 0)
    return field.effective ?? undefined;
  // Zero opts out of a saved default. A deployment ceiling still applies.
  if (override === 0) return field.deployment ?? undefined;
  return Math.min(override, field.deployment ?? Infinity);
}

/** Per-run Agent Run limits across deployment ceilings, saved defaults and a request override. */
export function resolveRunBudgetWithPolicy(
  policy: EffectiveBudgetPolicy,
  override?: RunBudgetConfig,
): RunBudgetConfig | undefined {
  const maxRunTokens = resolveWithOverride(policy.agentRun.maxRunTokens, override?.maxRunTokens);
  const maxRunCostUsd = resolveWithOverride(policy.agentRun.maxRunCostUsd, override?.maxRunCostUsd);
  if (maxRunTokens === undefined && maxRunCostUsd === undefined) return undefined;
  return {
    ...(maxRunTokens !== undefined ? { maxRunTokens } : {}),
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
  };
}

/** Whole Blueprint Run limits across deployment ceilings, saved defaults and a task override. */
export function resolveTaskLimitWithPolicy(policy: EffectiveBudgetPolicy, override?: TaskBudget): TaskBudget {
  const maxTaskTokens = resolveWithOverride(policy.blueprintRun.maxTaskTokens, override?.maxTaskTokens);
  const maxTaskCostUsd = resolveWithOverride(policy.blueprintRun.maxTaskCostUsd, override?.maxTaskCostUsd);
  return {
    ...(maxTaskTokens !== undefined ? { maxTaskTokens } : {}),
    ...(maxTaskCostUsd !== undefined ? { maxTaskCostUsd } : {}),
  };
}

/** Repo factory ceilings for a single effective policy. */
export function repoBudgetFromPolicy(policy: EffectiveBudgetPolicy): RepoBudget {
  return {
    maxTaskTokens: policy.repos.maxTaskTokens.effective ?? DEFAULT_REPO_BUDGET.maxTaskTokens,
    maxTaskCostUsd: policy.repos.maxTaskCostUsd.effective ?? DEFAULT_REPO_BUDGET.maxTaskCostUsd,
    maxDayCostUsd: policy.repos.maxDayCostUsd.effective ?? DEFAULT_REPO_BUDGET.maxDayCostUsd,
  };
}

const FIELD_META: Array<{
  section: keyof EffectiveBudgetPolicy;
  key: string;
  label: string;
  scope: string;
}> = [
  {
    section: "agentRun",
    key: "maxRunTokens",
    label: "Max tokens per run",
    scope: "Each Agent Run",
  },
  {
    section: "agentRun",
    key: "maxRunCostUsd",
    label: "Max cost per run (USD)",
    scope: "Each Agent Run",
  },
  {
    section: "blueprintRun",
    key: "maxTaskTokens",
    label: "Max tokens per Blueprint Run",
    scope: "Whole Blueprint Run, including stages, child runs and previous attempts",
  },
  {
    section: "blueprintRun",
    key: "maxTaskCostUsd",
    label: "Max cost per Blueprint Run (USD)",
    scope: "Whole Blueprint Run, including stages, child runs and previous attempts",
  },
  {
    section: "repos",
    key: "maxTaskTokens",
    label: "Max tokens per repo factory task",
    scope: "Each task of a repo's own factory",
  },
  {
    section: "repos",
    key: "maxTaskCostUsd",
    label: "Max cost per repo factory task (USD)",
    scope: "Each task of a repo's own factory",
  },
  {
    section: "repos",
    key: "maxDayCostUsd",
    label: "Max daily cost per repo factory (USD)",
    scope: "Each repo's own factory, from midnight to midnight UTC",
  },
];

/** Builds the admin settings payload from one resolved policy and the saved metadata. */
export function buildBudgetSettingsPayload(
  policy: EffectiveBudgetPolicy,
  saved: SavedBudgetSettingsRecord | null,
): BudgetSettingsPayload {
  const sections: BudgetSettingsPayload["sections"] = {
    agentRun: [],
    blueprintRun: [],
    repos: [],
  };
  for (const meta of FIELD_META) {
    const fields: Record<string, BudgetFieldPolicy> = policy[meta.section];
    sections[meta.section].push({
      ...fields[meta.key]!,
      key: meta.key,
      label: meta.label,
      scope: meta.scope,
    });
  }
  return {
    version: saved?.version ?? 0,
    updatedAt: saved?.updatedAt ?? null,
    updatedBy: saved?.updatedBy ?? null,
    sections,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export type BudgetSettingsParseResult =
  | {
      ok: true;
      expectedVersion: number;
      overrides: BudgetSettingsOverrides;
    }
  | {
      ok: false;
      status: 400 | 409;
      code: string;
      error: string;
    };

function validateInputValue(
  field: string,
  unit: BudgetUnit,
  raw: unknown,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return {
      ok: false,
      error: `Field '${field}' must be a positive number${unit === "tokens" ? " (whole tokens)" : " in USD"}.`,
    };
  }
  if (unit === "tokens" && (!Number.isSafeInteger(raw) || raw < 1)) {
    return { ok: false, error: `Field '${field}' must be a positive whole number of tokens.` };
  }
  return { ok: true, value: raw };
}

/**
 * Validates a `PUT /api/v1/settings/budgets` body. Unknown fields are rejected, explicit
 * deployment ceilings are locked, and `expectedVersion` must match the current saved version.
 */
export function parseBudgetSettingsInput(
  raw: unknown,
  current: SavedBudgetSettingsRecord | null,
  deployment: DeploymentBudgets = {},
): BudgetSettingsParseResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_BUDGET_SETTINGS",
      error: "Request body must be a JSON object.",
    };
  }
  for (const key of Object.keys(raw)) {
    if (!["expectedVersion", "agentRun", "blueprintRun", "repos"].includes(key)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_BUDGET_SETTINGS",
        error: `Unknown field '${key}'. Allowed fields: expectedVersion, agentRun, blueprintRun, repos.`,
      };
    }
  }
  const expectedVersion = raw.expectedVersion;
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_BUDGET_SETTINGS",
      error: "Field 'expectedVersion' must be a non-negative integer.",
    };
  }
  const currentVersion = current?.version ?? 0;
  if (expectedVersion !== currentVersion) {
    return {
      ok: false,
      status: 409,
      code: "BUDGET_SETTINGS_CONFLICT",
      error: `Budget settings changed elsewhere (expected version ${expectedVersion}, current version ${currentVersion}). Reload before saving.`,
    };
  }

  const policy = resolveEffectiveBudgetPolicy(deployment, current ?? {});
  const overrides: BudgetSettingsOverrides = {};
  let changed = false;
  for (const section of Object.keys(policy) as Array<keyof EffectiveBudgetPolicy>) {
    const fields: Record<string, BudgetFieldPolicy> = policy[section];
    const patch = Object.hasOwn(raw, section) ? raw[section] : {};
    if (!isPlainObject(patch)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_BUDGET_SETTINGS",
        error: `'${section}' must be an object.`,
      };
    }
    const values: Record<string, number> = { ...current?.[section] };
    for (const [key, value] of Object.entries(patch)) {
      const name = `${section}.${key}`;
      if (!Object.hasOwn(fields, key)) {
        return { ok: false, status: 400, code: "INVALID_BUDGET_SETTINGS", error: `Unknown field '${name}'.` };
      }
      const field = fields[key]!;
      if (field.locked && value !== null) {
        return {
          ok: false,
          status: 400,
          code: "BUDGET_FIELD_LOCKED",
          error: `'${name}' is locked by deployment configuration.`,
        };
      }
      changed = true;
      if (value === null) {
        delete values[key];
      } else {
        const validated = validateInputValue(name, field.unit, value);
        if (!validated.ok)
          return { ok: false, status: 400, code: "INVALID_BUDGET_SETTINGS", error: validated.error };
        values[key] = validated.value;
      }
    }
    if (Object.keys(values).length) overrides[section] = values;
  }
  if (!changed)
    return {
      ok: false,
      status: 400,
      code: "INVALID_BUDGET_SETTINGS",
      error: "Supply at least one budget field.",
    };
  return { ok: true, expectedVersion, overrides };
}

/** Reads saved settings from the StateStore and resolves one effective policy for every caller. */
export class BudgetPolicy {
  private readonly stateStore: StateStore;
  private readonly deployment: DeploymentBudgets;

  constructor(options: { stateStore: StateStore; deploymentBudgets?: DeploymentBudgets }) {
    this.stateStore = options.stateStore;
    this.deployment = options.deploymentBudgets ?? {};
  }

  getDeploymentBudgets() {
    return this.deployment;
  }

  getSaved() {
    return this.stateStore.getBudgetSettings();
  }

  async getEffective() {
    const saved = await this.getSaved();
    return { saved, policy: resolveEffectiveBudgetPolicy(this.deployment, saved ?? {}) };
  }

  async getEffectivePolicy() {
    return (await this.getEffective()).policy;
  }

  save(input: BudgetSettingsSaveInput) {
    return this.stateStore.saveBudgetSettings({ ...input, expectedVersion: input.expectedVersion || null });
  }
}
