import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { SandboxLimits, TaskBudget } from "@deepagentsdk/factory-protocol";
import {
  normalizeControlPlaneApiKeyEntry,
  type ControlPlaneApiKeyEntry,
  type ControlPlaneAuthConfig,
  type RunBudgetConfig,
} from "./auth-guardrails.ts";
import type { CustomHarnessConfig } from "./custom-harnesses.ts";
import type { InlineSubagentsConfig } from "./in-sandbox-subagents.ts";
import type { ModelPrices } from "./model-usage.ts";
import { parseRepoBudget, type RepoBudget } from "./repo-budget.ts";
import { parseRunLimits } from "./run-limits.ts";
import type { RepoFactorySettings } from "./repo-factory-limits.ts";
import { parseTaskBudget } from "./task-limit.ts";
import { parseWorkflowConfig, type RuntimeWorkflowConfig } from "./workflow-types.ts";
export { parseWorkflowConfig } from "./workflow-types.ts";
export type { RuntimeWorkflowConfig } from "./workflow-types.ts";

export type RuntimeStateConfig =
  | { provider: "sqlite"; path?: string }
  | { provider: "postgres"; url: string; notifyChannel?: string; maxConnections?: number };

export type RuntimeArtifactConfig =
  | { provider: "local-fs"; root?: string }
  | { provider: "azure-blob"; accountUrl: string; containerName: string };

export type RuntimeSecretConfig =
  | { provider: "env"; dotenvPath?: string }
  | { provider: "azure-key-vault"; vaultUrl: string };

export type RuntimeSandboxConfig =
  | {
      provider: "docker";
      repoCacheDir?: string;
      imagePrefix?: string;
      workspaceDir?: string;
      proxyListenHost?: string;
      containerProxyHost?: string;
      /** Container ID/name or "auto" for sibling-container EgressProxy networking in Docker Compose / Dokploy. */
      controlPlaneContainer?: string;
      /** Whether each sandbox gets a Docker network that leads only to its own proxy (default true). */
      useInternalNetwork?: boolean;
      /** Hosts on a private network that every sandbox may reach. A list, or text with commas. */
      privateHosts?: string[];
    }
  | { provider: "local"; baseTempDir?: string }
  | {
      provider: "azure-aca-sessions";
      poolManagementEndpoint: string;
      acrRegistry?: string;
      poolEndpointsByName?: Record<string, string>;
      tenantId?: string;
      clientId?: string;
      clientSecret?: string;
    }
  | {
      /** Sandboxes created through the ComputeSDK sandbox router (https://computesdk.com). */
      provider: "computesdk";
      /** ComputeSDK org API key. Falls back to the Settings → Providers credential or COMPUTESDK_API_KEY. */
      apiKey?: string;
      /** Built-in starter/template slug, e.g. "claude-code", "opencode", "pi", "fullstack-agent". */
      template?: string;
      /** Software modules composed into each sandbox, e.g. ["node", "github-cli"]. */
      modules?: string[];
      /** Router size: "small" | "medium" | "large" | "xlarge" | "2xlarge" | "3xlarge". */
      size?: string;
      /** Walk exactly this provider order instead of letting the router choose. */
      providerOrder?: string[];
      /** Sandbox lifetime in minutes — the router destroys the sandbox when it runs out. */
      lifetimeMinutes?: number;
      /** Directory a run works in inside the sandbox (default "/workspace"). */
      workspaceDir?: string;
      /** Override for the ComputeSDK platform API base URL. */
      baseUrl?: string;
    };

export interface RuntimeNotifierConfig {
  provider: "teams";
  webhookUrl: string;
  controlPlaneUrl?: string;
}

export interface RuntimeHarnessesConfig {
  /** Optional harness override (e.g. "mock", "claude-code", "codex", "opencode", "gemini-cli", "pi", or "auto" to use each worker's spec harness). */
  defaultOverride?: string;
  adapters?: Record<string, { binary?: string; runtimeDir?: string }>;
  /** Declarative custom CLI harnesses loaded from runtime.yaml without writing TypeScript. */
  custom?: CustomHarnessConfig[];
}

export interface RuntimeWorkerConfig {
  /** "all" (default: API + background worker pool), "api" (enqueue only), or "worker" (poll & execute only). */
  mode?: "all" | "api" | "worker";
  concurrency?: number;
  leaseTtlSec?: number;
  pollIntervalMs?: number;
}

export type RuntimeInlineSubagentsConfig = InlineSubagentsConfig;

export interface RuntimeBlueprintConfig {
  /** Stages a task may run without an approval before it fails (default 100). */
  maxSteps?: number;
  /**
   * Who decides Blueprint transitions and gates: the factory's foreman worker as an agent run
   * (`agent`, default), or the evaluator (`rules`). Mock agents always use `rules`.
   */
  foreman?: "agent" | "rules";
  /** Most foreman turns one task may take before its decisions fall back to the evaluator. */
  maxForemanTurns?: number;
}

export type CoordinatorExecutionMode = "direct" | "sandbox";

export interface RuntimeCoordinatorStoreConfig {
  /** Maximum number of Library documents stored per workspace (default 500). */
  maxFiles?: number;
  /** Maximum total Library storage per workspace in MiB (default 100). */
  maxTotalMb?: number;
  /** Maximum size in bytes of a single Library document (default 10 MiB). */
  maxFileBytes?: number;
}

export interface RuntimeCoordinatorConfig {
  /** Set to false to opt out of the Factory Manager workspace API & feature (default true). */
  enabled?: boolean;
  /** "direct" (default server-side LLM tool-calling loop) or "sandbox" (no-repo CLI harness over MCP). */
  executionMode?: CoordinatorExecutionMode;
  /** Maximum concurrent Factory Manager turns across workspaces on the dedicated coordinator lane (default 4). */
  maxConcurrentTurns?: number;
  /** Per-workspace wake cap per hour before the circuit breaker defers wakes (default 30). */
  maxWakesPerHour?: number;
  /** Debounce coalescing window in ms for background wake events (default 3000; user messages use 0ms). */
  debounceMs?: number;
  /** Maximum simultaneously active child runs and Blueprint tasks per workspace (default 10). */
  maxActiveChildrenPerWorkspace?: number;
  /** Optional UTC daily spend cap (USD) per workspace across coordinator turns and workspace runs. */
  maxDailySpendUsd?: number;
  /** Optional Workspace Store ("Library") per-workspace storage quotas. */
  store?: RuntimeCoordinatorStoreConfig;
}

export interface RuntimeLlmConfig {
  /** "anthropic" | "openai" | "heuristic" (default: auto-detects from API keys unless mock harness is forced). */
  provider?: "anthropic" | "openai" | "heuristic";
  model?: string;
  apiKeySecret?: string;
  baseUrl?: string;
}

/** Factories that repos bring themselves. They need strict sandbox network isolation or an explicit opt-in, and sign-in. */
export interface RuntimeRepoFactoriesConfig extends RepoFactorySettings {
  /** Set to false to run everything with the server's own factory. */
  enabled?: boolean;
  /**
   * Allow repo factories on sandbox providers that don't enforce network policy, or Docker without
   * its internal network. Untrusted repo factory prompts and agents can then reach arbitrary hosts
   * and private network addresses. Defaults to false.
   */
  allowUnenforcedNetwork?: boolean;
  /** Where `secrets set` keeps the secrets given to each repo. */
  secretsDir?: string;
}

/** Global provider credentials saved from Settings → Providers. */
export interface RuntimeProvidersConfig {
  /** Where the encrypted credentials file lives (default `.factory/provider-credentials.json`). */
  credentialsFile?: string;
}

/** Global controls for outbound webhook notifications (Settings → Notifications). */
export interface RuntimeNotificationsConfig {
  /** Feature flag; false hides the API/feature and stops delivery (default true). */
  enabled?: boolean;
  /** Allow http:// and private/loopback destinations for local bridges (default false). */
  allowPrivateTargets?: boolean;
  /** Where the AEAD key file lives (default `.factory/notification-secrets`). */
  secretsDir?: string;
}

export interface RuntimeProfileConfig {
  state: RuntimeStateConfig;
  artifacts: RuntimeArtifactConfig;
  secrets: RuntimeSecretConfig;
  sandbox: RuntimeSandboxConfig;
  harnesses?: RuntimeHarnessesConfig;
  worker?: RuntimeWorkerConfig;
  blueprint?: RuntimeBlueprintConfig;
  inlineSubagents?: RuntimeInlineSubagentsConfig;
  /** Server-side dynamic workflow limits (spec §4.6). */
  workflow?: RuntimeWorkflowConfig;
  coordinator?: RuntimeCoordinatorConfig;
  llm?: RuntimeLlmConfig;
  notifiers?: RuntimeNotifierConfig[];
  auth?: ControlPlaneAuthConfig;
  budgets?: RunBudgetConfig &
    TaskBudget & {
      /** What a repo's own factory may spend (default US$20 or 10 million tokens a task, and US$50 a day). */
      repos?: Partial<RepoBudget>;
    };
  /** What one run may use (default 2 vCPUs, 4 GB of memory, 10 GB of disk and 2 hours). */
  limits?: Partial<SandboxLimits>;
  /** Prices by model name, in US dollars for a million tokens, for models DeepFactory doesn't know. */
  modelPrices?: ModelPrices;
  repoFactories?: RuntimeRepoFactoriesConfig;
  providers?: RuntimeProvidersConfig;
  notifications?: RuntimeNotificationsConfig;
  server?: {
    host?: string;
    port?: number;
    /** Base URL reachable from inside sandboxes for the Multi-Agent MCP bridge (e.g. http://host.docker.internal:4310). */
    internalUrl?: string;
    /**
     * Public HTTPS base URL that reaches this server from outside (e.g. through a Cloudflare Tunnel or
     * a domain with TLS). Remote sandboxes (ComputeSDK, Azure ACA) call the model gateway and the
     * Multi-Agent MCP bridge through it, so their agents stop calling model providers themselves.
     * The server must be reachable at this address at `/model-gateway/` and `/api/v1/mcp/multi-agent`.
     */
    publicUrl?: string;
    /** Shared HMAC secret for signing run-scoped MCP tokens across replicas. */
    mcpTokenSecret?: string;
  };
}

const ENV_PLACEHOLDER_RE = /\$\{([A-Z0-9_]+)(?::-(.*?))?\}/g;

function interpolateValue(
  value: unknown,
  env: Record<string, string | undefined>,
  missing: Set<string>,
): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_PLACEHOLDER_RE, (_m, varName: string, fallback: string | undefined) => {
      const resolved = env[varName];
      if (resolved !== undefined && resolved !== "") return resolved;
      if (fallback !== undefined) return fallback;
      missing.add(varName);
      return "";
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, env, missing));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateValue(v, env, missing);
    }
    return out;
  }
  return value;
}

function coerceBoolean(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    if (norm === "true" || norm === "1" || norm === "yes") return true;
    if (norm === "false" || norm === "0" || norm === "no") return false;
  }
  return undefined;
}

export function parseHostList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return items.map((item) => String(item).trim()).filter(Boolean);
}

function coerceNumber(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim().length > 0) {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeInterpolatedProfile(raw: Record<string, unknown>): RuntimeProfileConfig {
  const profile = raw as unknown as RuntimeProfileConfig;

  if (profile.server && typeof profile.server === "object") {
    const coercedPort = coerceNumber((profile.server as { port?: unknown }).port);
    if (coercedPort !== undefined) {
      profile.server.port = coercedPort;
    }
    const publicUrl = (profile.server as { publicUrl?: unknown }).publicUrl;
    if (typeof publicUrl === "string") {
      const trimmed = publicUrl.trim().replace(/\/+$/, "");
      if (trimmed === "") delete profile.server.publicUrl;
      else if (!/^https?:\/\/[^/]+$/.test(trimmed)) {
        throw new Error(`server.publicUrl must be an http(s) base URL, like https://factory.example.com, not '${publicUrl}'.`);
      } else profile.server.publicUrl = trimmed;
    } else if (publicUrl !== undefined) {
      throw new Error("server.publicUrl must be a string.");
    }
  }

  if (profile.state.provider === "postgres") {
    const maxConn = coerceNumber((profile.state as { maxConnections?: unknown }).maxConnections);
    if (maxConn !== undefined) {
      profile.state.maxConnections = maxConn;
    }
  }

  if (profile.sandbox.provider === "docker") {
    const useInternal = coerceBoolean(
      (profile.sandbox as { useInternalNetwork?: unknown }).useInternalNetwork,
    );
    if (useInternal !== undefined) {
      profile.sandbox.useInternalNetwork = useInternal;
    }
    profile.sandbox.privateHosts = parseHostList(profile.sandbox.privateHosts);
  }

  if (Array.isArray(profile.notifiers)) {
    profile.notifiers = profile.notifiers.filter(
      (n) => typeof n?.webhookUrl === "string" && n.webhookUrl.trim().length > 0,
    );
  }

  if (profile.worker && typeof profile.worker === "object") {
    const conc = coerceNumber((profile.worker as { concurrency?: unknown }).concurrency);
    if (conc !== undefined) profile.worker.concurrency = conc;
    const ttl = coerceNumber((profile.worker as { leaseTtlSec?: unknown }).leaseTtlSec);
    if (ttl !== undefined) profile.worker.leaseTtlSec = ttl;
    const poll = coerceNumber((profile.worker as { pollIntervalMs?: unknown }).pollIntervalMs);
    if (poll !== undefined) profile.worker.pollIntervalMs = poll;
  }

  if (profile.inlineSubagents !== undefined) {
    profile.inlineSubagents = parseInlineSubagentsConfig(profile.inlineSubagents);
  }

  if (profile.workflow !== undefined) {
    profile.workflow = parseWorkflowConfig(profile.workflow);
  }

  if (profile.blueprint && typeof profile.blueprint === "object") {
    const raw = (profile.blueprint as { maxSteps?: unknown }).maxSteps;
    const maxSteps = coerceNumber(raw);
    if (maxSteps !== undefined) profile.blueprint.maxSteps = maxSteps;
    else if (raw === "") delete profile.blueprint.maxSteps;
    const foreman = (profile.blueprint as { foreman?: unknown }).foreman;
    if (typeof foreman === "string") {
      const normalized = foreman.trim().toLowerCase();
      if (normalized === "agent" || normalized === "rules") profile.blueprint.foreman = normalized;
      else if (normalized !== "") throw new Error(`blueprint.foreman must be 'agent' or 'rules', not '${foreman}'.`);
      else delete profile.blueprint.foreman;
    }
    const turns = coerceNumber((profile.blueprint as { maxForemanTurns?: unknown }).maxForemanTurns);
    if (turns !== undefined) profile.blueprint.maxForemanTurns = turns;
  }

  if (profile.coordinator && typeof profile.coordinator === "object") {
    const enabled = coerceBoolean((profile.coordinator as { enabled?: unknown }).enabled);
    if (enabled !== undefined) profile.coordinator.enabled = enabled;
    const rawExecutionMode = (profile.coordinator as { executionMode?: unknown }).executionMode;
    if (rawExecutionMode !== undefined) {
      const normalized = typeof rawExecutionMode === "string" ? rawExecutionMode.trim() : "";
      if (normalized === "") {
        delete profile.coordinator.executionMode;
      } else if (normalized === "direct" || normalized === "sandbox") {
        profile.coordinator.executionMode = normalized;
      } else {
        throw new Error(
          `runtime.yaml 'coordinator.executionMode' must be 'direct' or 'sandbox', not '${String(rawExecutionMode)}'.`,
        );
      }
    }
    const maxConcurrentTurns = coerceNumber(
      (profile.coordinator as { maxConcurrentTurns?: unknown }).maxConcurrentTurns,
    );
    if (maxConcurrentTurns !== undefined) profile.coordinator.maxConcurrentTurns = maxConcurrentTurns;
    const maxWakesPerHour = coerceNumber(
      (profile.coordinator as { maxWakesPerHour?: unknown }).maxWakesPerHour,
    );
    if (maxWakesPerHour !== undefined) profile.coordinator.maxWakesPerHour = maxWakesPerHour;
    const debounceMs = coerceNumber((profile.coordinator as { debounceMs?: unknown }).debounceMs);
    if (debounceMs !== undefined) profile.coordinator.debounceMs = debounceMs;
    const rawMaxChildren = (
      profile.coordinator as { maxActiveChildrenPerWorkspace?: unknown }
    ).maxActiveChildrenPerWorkspace;
    if (rawMaxChildren !== undefined) {
      const maxActiveChildren = coerceNumber(rawMaxChildren);
      if (rawMaxChildren === "") {
        delete profile.coordinator.maxActiveChildrenPerWorkspace;
      } else if (
        maxActiveChildren === undefined ||
        !Number.isInteger(maxActiveChildren) ||
        maxActiveChildren <= 0
      ) {
        throw new Error(
          `runtime.yaml 'coordinator.maxActiveChildrenPerWorkspace' must be a whole number above 0, not '${String(rawMaxChildren)}'.`,
        );
      } else {
        profile.coordinator.maxActiveChildrenPerWorkspace = maxActiveChildren;
      }
    }
    const rawMaxDailySpendUsd = (
      profile.coordinator as { maxDailySpendUsd?: unknown }
    ).maxDailySpendUsd;
    if (rawMaxDailySpendUsd !== undefined) {
      const maxDailySpendUsd = coerceNumber(rawMaxDailySpendUsd);
      if (rawMaxDailySpendUsd === "") {
        delete profile.coordinator.maxDailySpendUsd;
      } else if (maxDailySpendUsd === undefined || maxDailySpendUsd <= 0) {
        throw new Error(
          `runtime.yaml 'coordinator.maxDailySpendUsd' must be a number above 0, not '${String(rawMaxDailySpendUsd)}'.`,
        );
      } else {
        profile.coordinator.maxDailySpendUsd = maxDailySpendUsd;
      }
    }
    const rawStore = (profile.coordinator as { store?: unknown }).store;
    if (rawStore !== undefined) {
      profile.coordinator.store = parseCoordinatorStoreConfig(rawStore);
    }
  }

  if (profile.harnesses?.custom !== undefined) {
    if (!Array.isArray(profile.harnesses.custom)) {
      throw new Error("runtime.yaml 'harnesses.custom' must be an array of CustomHarnessConfig entries.");
    }
    for (const entry of profile.harnesses.custom) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof entry.type !== "string" ||
        entry.type.trim().length === 0 ||
        typeof entry.binary !== "string" ||
        entry.binary.trim().length === 0
      ) {
        throw new Error(
          "Each entry in runtime.yaml 'harnesses.custom' must declare non-empty 'type' and 'binary' strings.",
        );
      }
    }
  }

  if (profile.auth && typeof profile.auth === "object") {
    const enabled = coerceBoolean((profile.auth as { enabled?: unknown }).enabled);
    if (enabled !== undefined) profile.auth.enabled = enabled;
    const ttl = coerceNumber((profile.auth as { sessionTtlSec?: unknown }).sessionTtlSec);
    if (ttl !== undefined) profile.auth.sessionTtlSec = ttl;
    const secureCookie = coerceBoolean((profile.auth as { secureCookie?: unknown }).secureCookie);
    if (secureCookie !== undefined) profile.auth.secureCookie = secureCookie;
    if (profile.auth.apiKeys !== undefined) {
      if (!Array.isArray(profile.auth.apiKeys)) {
        throw new Error("runtime.yaml 'auth.apiKeys' must be a list.");
      }
      const normalized: ControlPlaneApiKeyEntry[] = [];
      for (let index = 0; index < profile.auth.apiKeys.length; index += 1) {
        const entry = normalizeControlPlaneApiKeyEntry(
          profile.auth.apiKeys[index] as {
            key?: unknown;
            user?: unknown;
            role?: unknown;
            factories?: unknown;
          },
          `runtime.yaml 'auth.apiKeys[${index}]'`,
          { defaultRole: "operator" },
        );
        if (entry) normalized.push(entry);
      }
      profile.auth.apiKeys = normalized;
    }
    const authRaw = profile.auth as Record<string, unknown>;
    if (typeof authRaw.publicUrl === "string") {
      const trimmed = authRaw.publicUrl.trim().replace(/\/+$/, "");
      if (trimmed) profile.auth.publicUrl = trimmed;
      else delete profile.auth.publicUrl;
    }
    if (typeof authRaw.sessionSecret === "string") {
      profile.auth.sessionSecret = authRaw.sessionSecret.trim();
      if (!profile.auth.sessionSecret) delete profile.auth.sessionSecret;
    }
    if (typeof authRaw.trustedOrigins === "string") {
      profile.auth.trustedOrigins = authRaw.trustedOrigins
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
    } else if (Array.isArray(authRaw.trustedOrigins)) {
      profile.auth.trustedOrigins = authRaw.trustedOrigins.map((origin) => String(origin).trim()).filter(Boolean);
    }
    for (const provider of ["google", "github"] as const) {
      const rawProvider = authRaw[provider];
      if (rawProvider && typeof rawProvider === "object") {
        const record = rawProvider as Record<string, unknown>;
        const clientId = typeof record.clientId === "string" ? record.clientId.trim() : "";
        const clientSecret = typeof record.clientSecret === "string" ? record.clientSecret.trim() : "";
        profile.auth[provider] = {
          ...(clientId ? { clientId } : {}),
          ...(clientSecret ? { clientSecret } : {}),
        };
      }
    }
  }

  if (profile.budgets && typeof profile.budgets === "object") {
    for (const key of ["maxRunCostUsd", "maxRunTokens", "maxTaskCostUsd", "maxTaskTokens"] as const) {
      const raw: unknown = profile.budgets[key];
      const limit = coerceNumber(raw);
      if (limit !== undefined) profile.budgets[key] = limit;
      else if (raw === "") delete profile.budgets[key];
    }
    parseTaskBudget(profile.budgets, "budgets");
    if ("repos" in profile.budgets) profile.budgets.repos = parseRepoBudget(profile.budgets.repos);
  }
  profile.limits = parseRunLimits(profile.limits);

  for (const [model, price] of Object.entries(profile.modelPrices ?? {})) {
    const { input, output, cacheRead = 0, cacheWrite = 0 } = price ?? {};
    if (![input, output, cacheRead, cacheWrite].every((value) => typeof value === "number" && value >= 0)) {
      throw new Error(`runtime.yaml 'modelPrices.${model}' must have 'input' and 'output' prices, as numbers from 0 up.`);
    }
  }

  if (profile.repoFactories) profile.repoFactories = parseRepoFactories(profile.repoFactories);
  if (profile.providers !== undefined) profile.providers = parseProviders(profile.providers);
  if (profile.notifications !== undefined) {
    profile.notifications = parseNotificationsConfig(profile.notifications);
  }
  return profile;
}

/** Strict, because a misspelt inline-subagent limit would silently leave the wrong fan-out cap. */
function parseInlineSubagentsConfig(raw: unknown): RuntimeInlineSubagentsConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("runtime.yaml 'inlineSubagents' must be a mapping.");
  }
  const parsed: RuntimeInlineSubagentsConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      key !== "enabled" &&
      key !== "maxConcurrentPerRun" &&
      key !== "maxPerRun" &&
      key !== "timeoutMs" &&
      key !== "maxSummaryChars"
    ) {
      throw new Error(`runtime.yaml has an unknown setting: 'inlineSubagents.${key}'.`);
    }
    if (value === undefined || value === null || value === "") continue;
    if (key === "enabled") {
      const enabled = coerceBoolean(value);
      if (enabled === undefined) {
        throw new Error(
          `runtime.yaml 'inlineSubagents.enabled' must be true or false, not '${String(value)}'.`,
        );
      }
      parsed.enabled = enabled;
      continue;
    }
    const num = coerceNumber(value);
    if (num === undefined) {
      throw new Error(
        `runtime.yaml 'inlineSubagents.${key}' must be a number, not '${String(value)}'.`,
      );
    }
    // Mirrors positiveInt in in-sandbox-subagents.ts: whole numbers of at least 1.
    parsed[key] = Math.max(1, Math.floor(num));
  }
  return parsed;
}

/** Strict, because a misspelt quota key would silently leave workspace Library storage uncapped. */
function parseCoordinatorStoreConfig(raw: unknown): RuntimeCoordinatorStoreConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("runtime.yaml 'coordinator.store' must be a mapping.");
  }
  const parsed: RuntimeCoordinatorStoreConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "maxFiles" && key !== "maxTotalMb" && key !== "maxFileBytes") {
      throw new Error(`runtime.yaml has an unknown setting: 'coordinator.store.${key}'.`);
    }
    if (value === undefined || value === null || value === "") continue;
    const num = coerceNumber(value);
    if (key === "maxTotalMb") {
      if (num === undefined || num <= 0) {
        throw new Error(
          `runtime.yaml 'coordinator.store.maxTotalMb' must be a number above 0, not '${String(value)}'.`,
        );
      }
      parsed.maxTotalMb = num;
    } else {
      if (num === undefined || !Number.isInteger(num) || num <= 0) {
        throw new Error(
          `runtime.yaml 'coordinator.store.${key}' must be a whole number above 0, not '${String(value)}'.`,
        );
      }
      parsed[key] = num;
    }
  }
  return parsed;
}

/** Strict, because a limit that is misspelt and ignored would leave repos with more than intended. */
function parseRepoFactories(raw: object): RuntimeRepoFactoriesConfig {
  const parsed: RuntimeRepoFactoriesConfig = {};
  for (const [key, value] of Object.entries(raw)) {
    const fail = (expected: string): never => {
      throw new Error(`runtime.yaml 'repoFactories.${key}' must be ${expected}.`);
    };
    if (key === "enabled") {
      parsed.enabled = coerceBoolean(value) ?? fail("true or false");
    } else if (key === "allowUnenforcedNetwork") {
      parsed.allowUnenforcedNetwork = coerceBoolean(value) ?? fail("true or false");
    } else if (key === "secretsDir") {
      parsed.secretsDir = typeof value === "string" && value.trim() ? value.trim() : fail("a folder");
    } else if (key === "hosts" || key === "images") {
      const isList = Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim());
      parsed[key] = isList ? value.map((item: string) => item.trim()) : fail("a list of names");
      if (key === "hosts" && parsed.hosts!.some((host) => host.includes("*"))) {
        fail("a list of exact host names, without *");
      }
    } else {
      throw new Error(`runtime.yaml has an unknown setting: 'repoFactories.${key}'.`);
    }
  }
  return parsed;
}

/** Strict, because a misspelt credentials path would silently leave the key in a read-only folder. */
function parseProviders(raw: unknown): RuntimeProvidersConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("runtime.yaml 'providers' must be a mapping.");
  }
  const parsed: RuntimeProvidersConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== "credentialsFile") {
      throw new Error(`runtime.yaml has an unknown setting: 'providers.${key}'.`);
    }
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("runtime.yaml 'providers.credentialsFile' must be a file path.");
    }
    parsed.credentialsFile = value.trim();
  }
  return parsed;
}

function parseNotificationsConfig(raw: unknown): RuntimeNotificationsConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("runtime.yaml 'notifications' must be a mapping.");
  }
  const parsed: RuntimeNotificationsConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== "enabled" && key !== "allowPrivateTargets" && key !== "secretsDir") {
      throw new Error(`runtime.yaml has an unknown setting: 'notifications.${key}'.`);
    }
    if (value === undefined || value === null || value === "") continue;
    if (key === "enabled" || key === "allowPrivateTargets") {
      const bool = coerceBoolean(value);
      if (bool === undefined) {
        throw new Error(`runtime.yaml 'notifications.${key}' must be true or false.`);
      }
      parsed[key] = bool;
    } else {
      if (typeof value !== "string" || !value.trim()) {
        throw new Error("runtime.yaml 'notifications.secretsDir' must be a file path.");
      }
      parsed.secretsDir = value.trim();
    }
  }
  return parsed;
}

export interface LoadRuntimeOptions {
  env?: Record<string, string | undefined>;
  /** When true, missing ${ENV_VAR} placeholders fail immediately. Defaults to true. */
  strictEnv?: boolean;
}

export function parseRuntimeYaml(
  yamlText: string,
  options: LoadRuntimeOptions = {},
): RuntimeProfileConfig {
  const raw = parse(yamlText, { uniqueKeys: true }) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("runtime.yaml root must be a YAML mapping.");
  }

  const missing = new Set<string>();
  const interpolated = interpolateValue(raw, options.env ?? process.env, missing) as Record<
    string,
    unknown
  >;

  if (options.strictEnv !== false && missing.size > 0) {
    throw new Error(
      `runtime.yaml references unset environment variable(s): ${[...missing].sort().join(", ")}`,
    );
  }

  for (const requiredKey of ["state", "artifacts", "secrets", "sandbox"] as const) {
    const section = interpolated[requiredKey];
    if (
      typeof section !== "object" ||
      section === null ||
      typeof (section as { provider?: unknown }).provider !== "string"
    ) {
      throw new Error(`runtime.yaml is missing required '${requiredKey}.provider' configuration.`);
    }
  }

  return normalizeInterpolatedProfile(interpolated);
}

export function loadRuntimeProfile(
  filePath: string,
  options: LoadRuntimeOptions = {},
): RuntimeProfileConfig {
  const text = readFileSync(filePath, "utf8");
  return parseRuntimeYaml(text, options);
}
