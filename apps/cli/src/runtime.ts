import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  AcaDynamicSessionsSandboxProvider,
  AzureBlobArtifactStore,
  AzureKeyVaultSecretProvider,
  ManagedIdentityTokenProvider,
  TeamsGateNotifier,
} from "@deepagentsdk/factory-adapter-azure";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { ComputeSdkSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-computesdk";
import { DockerSandboxProvider, LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import {
  AnthropicMessagesClient,
  AzureDevOpsCodeForgeAdapter,
  createProviderCredentialStore,
  CustomCliHarnessAdapter,
  DeterministicBlueprintEvaluator,
  GeminiCliHarnessAdapter,
  getActiveProviderCredentialStore,
  GitHubCodeForgeAdapter,
  GitLabCodeForgeAdapter,
  hasModelProviderCredential,
  HeuristicScorerJudge,
  LlmBlueprintEvaluator,
  LlmScorerJudge,
  loadRuntimeProfile,
  parseHostList,
  parseRepoBudget,
  parseRunLimits,
  PiHarnessAdapter,
  OpenAIChatClient,
  OpenCodeHarnessAdapter,
  providerAuthEnv,
  RepoFactories,
  RepoSecretStore,
  resolveInlineSubagentsConfig,
  resolveWorkflowConfig,
  ScorerEngine,
  setActiveProviderCredentialStore,
  UsageLimits,
  withProviderCredentials,
  type BlueprintEvaluator,
  type ControlPlaneRuntimeInfo,
  type InlineSubagentsConfig,
  type LlmCompletionClient,
  type ProviderCredentialStore,
  type ResolvedInlineSubagentsConfig,
  type ResolvedWorkflowConfig,
  type RuntimeProfileConfig,
  type RuntimeWorkflowConfig,
  type RuntimeRepoFactoriesConfig,
} from "@deepagentsdk/factory-core";
import type {
  ArtifactStore,
  CodeForgeAdapter,
  GateNotifier,
  HarnessAdapter,
  SandboxCapabilities,
  SandboxProvider,
  SecretProvider,
  StateStore,
} from "@deepagentsdk/factory-protocol";

export interface RuntimeBootstrapOptions {
  factoryDir: string;
  /** Optional explicit runtime.yaml path (falls back to DEEPFACTORY_RUNTIME env var). */
  runtimePath?: string;
  /** Default sandbox kind when no runtime.yaml or flag/env specifies one. */
  defaultSandbox?: "docker" | "local";
  /** Optional CLI overrides (take precedence over runtime.yaml and env vars). */
  overrides?: {
    dbPath?: string;
    artifactsDir?: string;
    secretsFile?: string;
    sandbox?: string;
    harness?: string;
    host?: string;
    port?: number;
  };
  env?: Record<string, string | undefined>;
}

export interface BootstrappedRuntime {
  profile: RuntimeProfileConfig;
  stateStore: StateStore;
  artifactStore: ArtifactStore;
  secretProvider: SecretProvider;
  /** Credentials saved in Settings → Providers (encrypted file); resolves ahead of the environment. */
  providerCredentials: ProviderCredentialStore;
  sandboxProvider: SandboxProvider;
  notifiers: GateNotifier[];
  harnesses: Record<string, HarnessAdapter>;
  codeForges: Record<string, CodeForgeAdapter>;
  repoFactories: RepoFactories;
  evaluator: BlueprintEvaluator;
  scorerEngine: ScorerEngine;
  usageLimits: UsageLimits;
  workerConfig: {
    mode: "all" | "api" | "worker";
    concurrency: number;
    leaseTtlMs: number;
    pollIntervalMs: number;
  };
  maxBlueprintSteps?: number;
  blueprintForeman?: "agent" | "rules";
  maxForemanTurns?: number;
  inlineSubagents: ResolvedInlineSubagentsConfig;
  /** Resolved dynamic workflow server limits (spec §4.6). */
  workflow: ResolvedWorkflowConfig;
  forceHarnessType?: string;
  host: string;
  port: number;
  stateSummary: string;
  runtimeInfo: ControlPlaneRuntimeInfo;
  close(): Promise<void>;
}

function resolveMaybeRelative(baseDir: string, p: string): string {
  return isAbsolute(p) ? p : resolve(baseDir, p);
}

function normalizeHarnessOverride(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  return trimmed;
}

export function createHarnessesFromConfig(
  profile?: RuntimeProfileConfig,
): Record<string, HarnessAdapter> {
  const claudeCfg = profile?.harnesses?.adapters?.["claude-code"];
  const codexCfg = profile?.harnesses?.adapters?.codex;
  const openCodeCfg = profile?.harnesses?.adapters?.opencode;
  const geminiCfg = profile?.harnesses?.adapters?.["gemini-cli"];
  const piCfg = profile?.harnesses?.adapters?.pi;
  const mockCfg = profile?.harnesses?.adapters?.mock;

  const harnesses: Record<string, HarnessAdapter> = {
    "claude-code": new ClaudeCodeHarnessAdapter({
      ...(claudeCfg?.binary ? { binary: claudeCfg.binary } : {}),
      ...(claudeCfg?.runtimeDir ? { runtimeDir: claudeCfg.runtimeDir } : {}),
    }),
    codex: new CodexHarnessAdapter({
      ...(codexCfg?.binary ? { binary: codexCfg.binary } : {}),
      ...(codexCfg?.runtimeDir ? { runtimeDir: codexCfg.runtimeDir } : {}),
    }),
    opencode: new OpenCodeHarnessAdapter({
      ...(openCodeCfg?.binary ? { binary: openCodeCfg.binary } : {}),
      ...(openCodeCfg?.runtimeDir ? { runtimeDir: openCodeCfg.runtimeDir } : {}),
    }),
    "gemini-cli": new GeminiCliHarnessAdapter({
      ...(geminiCfg?.binary ? { binary: geminiCfg.binary } : {}),
      ...(geminiCfg?.runtimeDir ? { runtimeDir: geminiCfg.runtimeDir } : {}),
    }),
    pi: new PiHarnessAdapter({
      ...(piCfg?.binary ? { binary: piCfg.binary } : {}),
      ...(piCfg?.runtimeDir ? { runtimeDir: piCfg.runtimeDir } : {}),
    }),
    mock: new MockHarnessAdapter({
      ...(mockCfg?.runtimeDir ? { runtimeDir: mockCfg.runtimeDir } : {}),
    }),
  };

  for (const customCfg of profile?.harnesses?.custom ?? []) {
    harnesses[customCfg.type] = new CustomCliHarnessAdapter(customCfg);
  }

  return harnesses;
}

const INLINE_SUBAGENT_NUMBER_ENV = [
  ["DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT", "maxConcurrentPerRun"],
  ["DEEPFACTORY_INLINE_SUBAGENT_MAX_PER_RUN", "maxPerRun"],
  ["DEEPFACTORY_INLINE_SUBAGENT_TIMEOUT_MS", "timeoutMs"],
  ["DEEPFACTORY_INLINE_SUBAGENT_MAX_SUMMARY_CHARS", "maxSummaryChars"],
] as const;

function applyInlineSubagentEnvOverrides(
  current: InlineSubagentsConfig | undefined,
  env: Record<string, string | undefined>,
): InlineSubagentsConfig {
  const next: InlineSubagentsConfig = { ...(current ?? {}) };
  const enabledRaw = env.DEEPFACTORY_INLINE_SUBAGENTS_ENABLED?.trim();
  if (enabledRaw) {
    const normalized = enabledRaw.toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") next.enabled = true;
    else if (normalized === "false" || normalized === "0" || normalized === "no") next.enabled = false;
    else {
      throw new Error(
        `DEEPFACTORY_INLINE_SUBAGENTS_ENABLED must be true or false, not '${enabledRaw}'.`,
      );
    }
  }
  for (const [envName, key] of INLINE_SUBAGENT_NUMBER_ENV) {
    const raw = env[envName]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new Error(`${envName} must be a number above 0, not '${raw}'.`);
    }
    next[key] = Math.max(1, Math.floor(value));
  }
  return next;
}

const WORKFLOW_NUMBER_ENV = [
  ["DEEPFACTORY_WORKFLOW_MAX_AGENTS_PER_RUN", "maxAgentsPerRun"],
  ["DEEPFACTORY_WORKFLOW_MAX_PLANS", "maxPlansPerRun"],
  ["DEEPFACTORY_WORKFLOW_MAX_WORKERS", "maxWorkersPerPlan"],
  ["DEEPFACTORY_WORKFLOW_MAX_PARALLEL", "maxParallel"],
  ["DEEPFACTORY_WORKFLOW_MAX_STEPS", "maxStepsPerPlan"],
  ["DEEPFACTORY_WORKFLOW_MAX_SCRIPT_BYTES", "maxScriptBytes"],
  ["DEEPFACTORY_WORKFLOW_SCHEMA_MAX_RETRIES", "schemaMaxRetries"],
] as const;

function applyWorkflowEnvOverrides(
  current: RuntimeWorkflowConfig | undefined,
  env: Record<string, string | undefined>,
): RuntimeWorkflowConfig {
  const next: RuntimeWorkflowConfig = { ...(current ?? {}) };
  for (const [envName, key] of WORKFLOW_NUMBER_ENV) {
    const raw = env[envName]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new Error(`${envName} must be a whole number above 0, not '${raw}'.`);
    }
    next[key] = value;
  }
  return next;
}

function applyRepoFactoriesEnvOverrides(
  current: RuntimeRepoFactoriesConfig | undefined,
  env: Record<string, string | undefined>,
): RuntimeRepoFactoriesConfig | undefined {
  const raw = env.DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK?.trim();
  if (!raw) return current;
  const normalized = raw.toLowerCase();
  if (normalized !== "true" && normalized !== "false") {
    throw new Error(
      `DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK must be true or false, not '${raw}'.`,
    );
  }
  return { ...(current ?? {}), allowUnenforcedNetwork: normalized === "true" };
}

export function resolveEffectiveRuntimeProfile(
  options: RuntimeBootstrapOptions,
): RuntimeProfileConfig {
  const env = options.env ?? process.env;
  const explicitRuntimePath =
    options.runtimePath?.trim() ||
    env.DEEPFACTORY_RUNTIME?.trim() ||
    env.SPECFOUNDRY_RUNTIME?.trim();
  const factoryRuntimePath = join(options.factoryDir, "runtime.yaml");
  const runtimePath =
    explicitRuntimePath ||
    (!env.DATABASE_URL?.trim() && existsSync(factoryRuntimePath) ? factoryRuntimePath : undefined);

  let profile: RuntimeProfileConfig;
  if (runtimePath && runtimePath.trim().length > 0) {
    profile = loadRuntimeProfile(resolve(runtimePath), { env });
  } else {
    const dbUrl = env.DATABASE_URL?.trim();
    const defaultSandbox = options.defaultSandbox ?? "docker";
    const sandboxFromEnv = env.DEEPFACTORY_SANDBOX?.trim();
    const sandboxKind = options.overrides?.sandbox ?? sandboxFromEnv ?? defaultSandbox;

    let sandbox: RuntimeProfileConfig["sandbox"];
    if (sandboxKind === "docker") {
      sandbox = {
        provider: "docker",
        ...(env.DEEPFACTORY_REPO_CACHE_DIR ? { repoCacheDir: env.DEEPFACTORY_REPO_CACHE_DIR } : {}),
        ...(env.DEEPFACTORY_CONTROL_PLANE_CONTAINER
          ? { controlPlaneContainer: env.DEEPFACTORY_CONTROL_PLANE_CONTAINER }
          : {}),
        ...(env.DEEPFACTORY_DOCKER_PROXY_HOST
          ? { containerProxyHost: env.DEEPFACTORY_DOCKER_PROXY_HOST }
          : {}),
        ...(env.DEEPFACTORY_DOCKER_INTERNAL_NETWORK
          ? { useInternalNetwork: env.DEEPFACTORY_DOCKER_INTERNAL_NETWORK !== "false" }
          : {}),
        ...(env.DEEPFACTORY_SANDBOX_PRIVATE_HOSTS
          ? { privateHosts: parseHostList(env.DEEPFACTORY_SANDBOX_PRIVATE_HOSTS) }
          : {}),
      };
    } else if (sandboxKind === "local") {
      sandbox = { provider: "local" };
    } else if (sandboxKind === "azure-aca-sessions") {
      const endpoint = env.ACA_SESSION_POOL_ENDPOINT?.trim();
      if (!endpoint) {
        throw new Error(
          "Sandbox 'azure-aca-sessions' requires ACA_SESSION_POOL_ENDPOINT (or a runtime.yaml profile).",
        );
      }
      sandbox = {
        provider: "azure-aca-sessions",
        poolManagementEndpoint: endpoint,
        ...(env.AZURE_ACR_REGISTRY ? { acrRegistry: env.AZURE_ACR_REGISTRY } : {}),
      };
    } else if (sandboxKind === "computesdk") {
      sandbox = {
        provider: "computesdk",
        ...(env.COMPUTESDK_API_KEY ? { apiKey: env.COMPUTESDK_API_KEY } : {}),
      };
    } else {
      throw new Error(
        `Unsupported sandbox '${sandboxKind}'. Supported: docker, local, azure-aca-sessions, computesdk.`,
      );
    }

    profile = {
      state:
        !options.overrides?.dbPath && dbUrl
          ? { provider: "postgres", url: dbUrl, notifyChannel: "specfoundry_events" }
          : {
              provider: "sqlite",
              path:
                options.overrides?.dbPath ??
                env.DEEPFACTORY_STATE_DB ??
                join(options.factoryDir, ".factory", "state.db"),
            },
      artifacts: {
        provider: "local-fs",
        root:
          options.overrides?.artifactsDir ??
          env.DEEPFACTORY_ARTIFACTS_DIR ??
          join(options.factoryDir, ".factory", "artifacts"),
      },
      secrets: {
        provider: "env",
        dotenvPath:
          options.overrides?.secretsFile ??
          env.DEEPFACTORY_SECRETS_FILE ??
          join(options.factoryDir, ".env.secrets"),
      },
      sandbox,
      server: {
        host: env.DEEPFACTORY_HOST ?? "127.0.0.1",
        port: env.DEEPFACTORY_PORT ? Number(env.DEEPFACTORY_PORT) : 4310,
      },
    };
  }

  profile.limits = {
    ...profile.limits,
    ...parseRunLimits({ hours: env.DEEPFACTORY_MAX_RUN_HOURS, diskGb: env.DEEPFACTORY_MAX_RUN_DISK_GB }),
  };

  profile.budgets = {
    ...profile.budgets,
    repos: {
      ...profile.budgets?.repos,
      ...parseRepoBudget({
        maxTaskTokens: env.MAX_REPO_TASK_TOKENS,
        maxTaskCostUsd: env.MAX_REPO_TASK_COST_USD,
        maxDayCostUsd: env.MAX_REPO_DAY_COST_USD,
      }),
    },
  };

  const repoFactories = applyRepoFactoriesEnvOverrides(profile.repoFactories, env);
  if (repoFactories !== profile.repoFactories) profile.repoFactories = repoFactories;

  const inlineSubagents = applyInlineSubagentEnvOverrides(profile.inlineSubagents, env);
  if (profile.inlineSubagents !== undefined || Object.keys(inlineSubagents).length > 0) {
    profile.inlineSubagents = inlineSubagents;
  }

  const workflow = applyWorkflowEnvOverrides(profile.workflow, env);
  if (profile.workflow !== undefined || Object.keys(workflow).length > 0) {
    profile.workflow = workflow;
  }

  // Apply explicit CLI overrides cleanly on top of runtime.yaml
  const ov = options.overrides;
  if (ov?.dbPath) {
    profile = { ...profile, state: { provider: "sqlite", path: ov.dbPath } };
  }
  if (ov?.artifactsDir) {
    profile = { ...profile, artifacts: { provider: "local-fs", root: ov.artifactsDir } };
  }
  if (ov?.secretsFile) {
    profile = { ...profile, secrets: { provider: "env", dotenvPath: ov.secretsFile } };
  }
  if (ov?.sandbox) {
    if (ov.sandbox === "docker") {
      profile = { ...profile, sandbox: { provider: "docker" } };
    } else if (ov.sandbox === "local") {
      profile = { ...profile, sandbox: { provider: "local" } };
    } else if (ov.sandbox === "azure-aca-sessions") {
      const endpoint =
        profile.sandbox.provider === "azure-aca-sessions"
          ? profile.sandbox.poolManagementEndpoint
          : env.ACA_SESSION_POOL_ENDPOINT?.trim();
      if (!endpoint) {
        throw new Error(
          "Sandbox 'azure-aca-sessions' requires ACA_SESSION_POOL_ENDPOINT or runtime.yaml configuration.",
        );
      }
      profile = {
        ...profile,
        sandbox: {
          provider: "azure-aca-sessions",
          poolManagementEndpoint: endpoint,
          ...(env.AZURE_ACR_REGISTRY ? { acrRegistry: env.AZURE_ACR_REGISTRY } : {}),
        },
      };
    } else if (ov.sandbox === "computesdk") {
      const apiKey =
        profile.sandbox.provider === "computesdk" ? profile.sandbox.apiKey : env.COMPUTESDK_API_KEY;
      profile = {
        ...profile,
        sandbox: { provider: "computesdk", ...(apiKey ? { apiKey } : {}) },
      };
    } else {
      throw new Error(
        `Unsupported sandbox '${ov.sandbox}'. Supported: docker, local, azure-aca-sessions, computesdk.`,
      );
    }
  }

  return profile;
}

export function createSecretProvider(
  profile: RuntimeProfileConfig,
  factoryDir: string,
  env: Record<string, string | undefined>,
  getAzureTokenProvider = () => new ManagedIdentityTokenProvider({ env }),
  providerCredentials: ProviderCredentialStore | undefined = getActiveProviderCredentialStore(),
): SecretProvider {
  let inner: SecretProvider;
  if (profile.secrets.provider === "env") {
    const dotenvPath = profile.secrets.dotenvPath
      ? resolveMaybeRelative(factoryDir, profile.secrets.dotenvPath)
      : join(factoryDir, ".env.secrets");
    inner = new EnvSecretProvider({ env, dotenvPath });
  } else if (profile.secrets.provider === "azure-key-vault") {
    inner = new AzureKeyVaultSecretProvider({
      vaultUrl: profile.secrets.vaultUrl,
      tokenProvider: getAzureTokenProvider(),
    });
  } else {
    throw new Error(
      `Unsupported secrets provider '${(profile.secrets as { provider: string }).provider}'.`,
    );
  }
  // Stored provider credentials answer their own env names (DEEPSEEK_API_KEY, …); everything else
  // still goes to the profile's own secrets provider, whose id and errors stay as they were.
  return providerCredentials ? withProviderCredentials(inner, providerCredentials) : inner;
}

export function createCodeForges(
  secretProvider: SecretProvider,
  env: Record<string, string | undefined>,
): Record<string, CodeForgeAdapter> {
  return {
    github: new GitHubCodeForgeAdapter({ secretProvider }),
    gitlab: new GitLabCodeForgeAdapter({
      secretProvider,
      ...(env.GITLAB_BASE_URL ? { baseUrl: env.GITLAB_BASE_URL } : {}),
    }),
    "azure-devops": new AzureDevOpsCodeForgeAdapter({
      secretProvider,
      ...(env.AZURE_DEVOPS_BASE_URL ? { baseUrl: env.AZURE_DEVOPS_BASE_URL } : {}),
      ...(env.AZURE_DEVOPS_PROJECT ? { project: env.AZURE_DEVOPS_PROJECT } : {}),
    }),
  };
}

/** Matches the providers' declared `capabilities.networkPolicyEnforcement`. */
function defaultNetworkPolicyEnforcement(
  provider: RuntimeProfileConfig["sandbox"]["provider"],
): SandboxCapabilities["networkPolicyEnforcement"] {
  if (provider === "docker") return "strict";
  if (provider === "local") return "best-effort";
  return "none";
}

/** What must hold before the server runs a factory whose author may be hostile. */
function findRepoFactoriesOffReason(
  { repoFactories, sandbox }: RuntimeProfileConfig,
  env: Record<string, string | undefined>,
  capabilities?: Pick<SandboxCapabilities, "networkPolicyEnforcement">,
): string | undefined {
  if (repoFactories?.enabled === false) return "Factories from repos are turned off in runtime.yaml.";
  const optIn = repoFactories?.allowUnenforcedNetwork === true;
  const enforcement =
    capabilities?.networkPolicyEnforcement ?? defaultNetworkPolicyEnforcement(sandbox.provider);
  if (enforcement !== "strict") {
    if (optIn) return undefined;
    return `Repos can bring their own factory only when the sandbox provider enforces network policy. The '${sandbox.provider}' provider reports networkPolicyEnforcement '${enforcement}', so a repo factory's prompts and agents could reach arbitrary hosts and private network addresses. To allow it anyway, set 'repoFactories.allowUnenforcedNetwork: true' in runtime.yaml or DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK=true.`;
  }
  if (sandbox.provider === "docker") {
    if (/^(tcp|ssh|https?):/i.test(env.DOCKER_HOST?.trim() ?? "")) {
      if (optIn) return undefined;
      return "Repos can only bring their own factory when Docker runs on the same machine as the server, because sandboxes on another one can't be kept off private network addresses.";
    }
    // Read the way the sandbox provider reads it, where 0 and an empty value also mean no.
    if (!(sandbox.useInternalNetwork ?? true)) {
      if (optIn) return undefined;
      return "Repos can only bring their own factory when sandboxes are kept off private network addresses. Set DEEPFACTORY_DOCKER_INTERNAL_NETWORK, or 'sandbox.useInternalNetwork' in runtime.yaml, to true.";
    }
  }
  return undefined;
}

export function createRepoSecretStore(profile: RuntimeProfileConfig, factoryDir: string): RepoSecretStore {
  return new RepoSecretStore(
    resolveMaybeRelative(factoryDir, profile.repoFactories?.secretsDir ?? join(".factory", "repo-secrets")),
  );
}

export function createRepoFactories(
  profile: RuntimeProfileConfig,
  factoryDir: string,
  env: Record<string, string | undefined>,
  forges: Record<string, CodeForgeAdapter>,
  capabilities?: Pick<SandboxCapabilities, "networkPolicyEnforcement">,
): RepoFactories {
  return new RepoFactories({
    forges,
    agents: Object.keys(createHarnessesFromConfig(profile)),
    secrets: createRepoSecretStore(profile, factoryDir),
    settings: profile.repoFactories,
    size: profile.limits,
    offReason: findRepoFactoriesOffReason(profile, env, capabilities),
  });
}

export async function bootstrapRuntime(
  options: RuntimeBootstrapOptions,
): Promise<BootstrappedRuntime> {
  const env = options.env ?? process.env;
  const profile = resolveEffectiveRuntimeProfile(options);

  let azureTokenProvider: ManagedIdentityTokenProvider | undefined;
  const getAzureTokenProvider = (creds?: {
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
  }) => {
    if (creds?.tenantId || creds?.clientId || creds?.clientSecret) {
      return new ManagedIdentityTokenProvider({
        tenantId: creds.tenantId,
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        env,
      });
    }
    if (!azureTokenProvider) {
      azureTokenProvider = new ManagedIdentityTokenProvider({ env });
    }
    return azureTokenProvider;
  };

  // 1. StateStore
  let stateStore: StateStore;
  let stateSummary: string;
  let closeStateStore: () => Promise<void>;

  if (profile.state.provider === "sqlite") {
    const dbPath = resolveMaybeRelative(
      options.factoryDir,
      profile.state.path ?? join(".factory", "state.db"),
    );
    const sqlite = new SqliteStateStore(dbPath);
    stateStore = sqlite;
    stateSummary = `sqlite (${dbPath})`;
    closeStateStore = async () => {
      sqlite.close();
    };
  } else if (profile.state.provider === "postgres") {
    const pgStore = await connectPgStateStore(profile.state.url, {
      notifyChannel: profile.state.notifyChannel,
      maxConnections: profile.state.maxConnections,
      autoMigrate: true,
    });
    stateStore = pgStore;
    const safeUrl = profile.state.url.replace(/\/\/([^:@/]+):([^@/]+)@/, "//$1:***@");
    stateSummary = `postgres (${safeUrl})`;
    closeStateStore = async () => {
      await pgStore.close();
    };
  } else {
    throw new Error(
      `Unsupported state provider '${(profile.state as { provider: string }).provider}'.`,
    );
  }

  // 2. ArtifactStore
  let artifactStore: ArtifactStore;
  if (profile.artifacts.provider === "local-fs") {
    const root = resolveMaybeRelative(
      options.factoryDir,
      profile.artifacts.root ?? join(".factory", "artifacts"),
    );
    artifactStore = new LocalFsArtifactStore(root);
  } else if (profile.artifacts.provider === "azure-blob") {
    artifactStore = new AzureBlobArtifactStore({
      accountUrl: profile.artifacts.accountUrl,
      containerName: profile.artifacts.containerName,
      tokenProvider: getAzureTokenProvider(),
    });
  } else {
    await closeStateStore();
    throw new Error(
      `Unsupported artifacts provider '${(profile.artifacts as { provider: string }).provider}'.`,
    );
  }

  // 3. Provider credentials (Settings → Providers), then the SecretProvider that consults them.
  // The store resolves ahead of the environment everywhere (`providerAuthEnv`, the decorator
  // below) and is the active store for harness launches and the run agent resolver.
  const providerCredentials = createProviderCredentialStore(profile, options.factoryDir, env);
  setActiveProviderCredentialStore(providerCredentials);

  let secretProvider: SecretProvider;
  try {
    secretProvider = createSecretProvider(
      profile,
      options.factoryDir,
      env,
      getAzureTokenProvider,
      providerCredentials,
    );
  } catch (error) {
    await closeStateStore();
    throw error;
  }

  // 4. SandboxProvider
  let sandboxProvider: SandboxProvider;
  if (profile.sandbox.provider === "docker") {
    sandboxProvider = new DockerSandboxProvider({
      ...(profile.sandbox.imagePrefix ? { imagePrefix: profile.sandbox.imagePrefix } : {}),
      ...(profile.sandbox.workspaceDir ? { workspaceDir: profile.sandbox.workspaceDir } : {}),
      ...(profile.sandbox.proxyListenHost ? { proxyListenHost: profile.sandbox.proxyListenHost } : {}),
      ...(profile.sandbox.containerProxyHost
        ? { containerProxyHost: profile.sandbox.containerProxyHost }
        : {}),
      ...(profile.sandbox.controlPlaneContainer
        ? { controlPlaneContainer: profile.sandbox.controlPlaneContainer }
        : {}),
      ...(profile.sandbox.useInternalNetwork !== undefined
        ? { useInternalNetwork: profile.sandbox.useInternalNetwork }
        : {}),
      ...(profile.sandbox.privateHosts ? { privateHosts: profile.sandbox.privateHosts } : {}),
    });
  } else if (profile.sandbox.provider === "local") {
    sandboxProvider = new LocalSandboxProvider({
      ...(profile.sandbox.baseTempDir ? { baseTempDir: profile.sandbox.baseTempDir } : {}),
    });
  } else if (profile.sandbox.provider === "azure-aca-sessions") {
    sandboxProvider = new AcaDynamicSessionsSandboxProvider({
      poolManagementEndpoint: profile.sandbox.poolManagementEndpoint,
      ...(profile.sandbox.acrRegistry ? { acrRegistry: profile.sandbox.acrRegistry } : {}),
      ...(profile.sandbox.poolEndpointsByName
        ? { poolEndpointsByName: profile.sandbox.poolEndpointsByName }
        : {}),
      tokenProvider: getAzureTokenProvider({
        tenantId: profile.sandbox.tenantId,
        clientId: profile.sandbox.clientId,
        clientSecret: profile.sandbox.clientSecret,
      }),
    });
  } else if (profile.sandbox.provider === "computesdk") {
    const sandboxConfig = profile.sandbox;
    // The key is optional here: a server with no key still boots (CLI reads, the UI), and the
    // provider reports the missing key when a run first needs a sandbox.
    const apiKey =
      sandboxConfig.apiKey?.trim() || providerAuthEnv(env, providerCredentials).COMPUTESDK_API_KEY?.trim();
    sandboxProvider = new ComputeSdkSandboxProvider({
      ...(apiKey ? { apiKey } : {}),
      ...(sandboxConfig.template ? { template: sandboxConfig.template } : {}),
      ...(sandboxConfig.modules ? { modules: sandboxConfig.modules } : {}),
      ...(sandboxConfig.size ? { size: sandboxConfig.size } : {}),
      ...(sandboxConfig.providerOrder ? { providerOrder: sandboxConfig.providerOrder } : {}),
      ...(sandboxConfig.lifetimeMinutes ? { lifetimeMinutes: sandboxConfig.lifetimeMinutes } : {}),
      ...(sandboxConfig.workspaceDir ? { workspaceDir: sandboxConfig.workspaceDir } : {}),
      ...(sandboxConfig.baseUrl ? { baseUrl: sandboxConfig.baseUrl } : {}),
    });
  } else {
    await closeStateStore();
    throw new Error(
      `Unsupported sandbox provider '${(profile.sandbox as { provider: string }).provider}'.`,
    );
  }

  // 5. GateNotifiers
  const notifiers: GateNotifier[] = [];
  for (const cfg of profile.notifiers ?? []) {
    if (cfg.provider === "teams" && cfg.webhookUrl.trim().length > 0) {
      notifiers.push(
        new TeamsGateNotifier({
          webhookUrl: cfg.webhookUrl,
          controlPlaneUrl: cfg.controlPlaneUrl,
        }),
      );
    }
  }

  // 6. Harnesses
  const harnesses = createHarnessesFromConfig(profile);
  const forceHarnessType = normalizeHarnessOverride(
    options.overrides?.harness ??
      env.DEEPFACTORY_HARNESS ??
      profile.harnesses?.defaultOverride,
  );
  if (forceHarnessType && !harnesses[forceHarnessType]) {
    await closeStateStore();
    throw new Error(
      `Unsupported harness '${forceHarnessType}'. Supported: ${Object.keys(harnesses).join(", ")}, auto.`,
    );
  }

  const host = options.overrides?.host ?? profile.server?.host ?? env.DEEPFACTORY_HOST ?? "127.0.0.1";
  const port =
    options.overrides?.port ??
    profile.server?.port ??
    (env.DEEPFACTORY_PORT ? Number(env.DEEPFACTORY_PORT) : 4310);

  const codeForges = createCodeForges(secretProvider, env);
  const repoFactories = createRepoFactories(
    profile,
    options.factoryDir,
    env,
    codeForges,
    sandboxProvider.capabilities,
  );

  // Wire LLM-backed BlueprintEvaluator & ScorerJudge when configured (or auto-detected outside mock mode)
  let llmClient: LlmCompletionClient | undefined;
  const usageLimits = new UsageLimits({ stateStore, budgets: profile.budgets, modelPrices: profile.modelPrices });
  const llmCfg = profile.llm;
  const explicitProvider = llmCfg?.provider ?? env.DEEPFACTORY_LLM_PROVIDER;
  // Keys saved in Settings → Providers count for the auto-detected LLM client just like env keys.
  const llmEnv = providerAuthEnv(env, providerCredentials);
  if (forceHarnessType !== "mock") {
    if (explicitProvider === "anthropic") {
      llmClient = new AnthropicMessagesClient({
        usageLimits,
        secretProvider,
        apiKeySecret: llmCfg?.apiKeySecret,
        defaultModel: llmCfg?.model,
        baseUrl: llmCfg?.baseUrl,
      });
    } else if (explicitProvider === "openai") {
      llmClient = new OpenAIChatClient({
        usageLimits,
        secretProvider,
        apiKeySecret: llmCfg?.apiKeySecret,
        defaultModel: llmCfg?.model,
        baseUrl: llmCfg?.baseUrl,
      });
    } else if (!explicitProvider && providerCredentials.hasModelProviderCredential()) {
      if (llmEnv.ANTHROPIC_API_KEY?.trim()) {
        llmClient = new AnthropicMessagesClient({
          usageLimits,
          secretProvider,
          defaultModel: llmCfg?.model,
        });
      } else if (llmEnv.OPENAI_API_KEY?.trim()) {
        llmClient = new OpenAIChatClient({
          usageLimits,
          secretProvider,
          defaultModel: llmCfg?.model,
        });
      } else if (llmEnv.OPENROUTER_API_KEY?.trim()) {
        llmClient = new OpenAIChatClient({
          usageLimits,
          secretProvider,
          apiKeySecret: "OPENROUTER_API_KEY",
          defaultModel: llmCfg?.model ?? "deepseek/deepseek-v4.1-flash",
          baseUrl: llmCfg?.baseUrl ?? "https://openrouter.ai/api",
        });
      }
    }
  }

  const evaluator: BlueprintEvaluator = llmClient
    ? new LlmBlueprintEvaluator({
        client: llmClient,
        model: llmCfg?.model,
        fallbackToDeterministic: true,
      })
    : new DeterministicBlueprintEvaluator();

  const scorerEngine = new ScorerEngine({
    stateStore,
    // Without a key, a scorer that names its model has to say that it couldn't ask it.
    judge:
      !llmClient && (explicitProvider || forceHarnessType === "mock")
        ? new HeuristicScorerJudge()
        : new LlmScorerJudge({ client: llmClient, defaultModel: llmCfg?.model }),
  });

  const workerModeRaw = (env.DEEPFACTORY_WORKER_MODE ?? profile.worker?.mode ?? "all").trim();
  const workerMode: "all" | "api" | "worker" =
    workerModeRaw === "api" || workerModeRaw === "worker" ? workerModeRaw : "all";
  const workerConfig = {
    mode: workerMode,
    concurrency:
      Number(env.DEEPFACTORY_WORKER_CONCURRENCY) || profile.worker?.concurrency || 4,
    leaseTtlMs:
      (Number(env.DEEPFACTORY_WORKER_LEASE_TTL_SEC) || profile.worker?.leaseTtlSec || 60) * 1000,
    pollIntervalMs:
      Number(env.DEEPFACTORY_WORKER_POLL_MS) || profile.worker?.pollIntervalMs || 500,
  };

  const maxStepsSetting = env.DEEPFACTORY_BLUEPRINT_MAX_STEPS?.trim() || profile.blueprint?.maxSteps;
  const maxBlueprintSteps = maxStepsSetting === undefined ? undefined : Number(maxStepsSetting);
  if (maxBlueprintSteps !== undefined && !(Number.isInteger(maxBlueprintSteps) && maxBlueprintSteps > 0)) {
    throw new Error(
      `blueprint.maxSteps (DEEPFACTORY_BLUEPRINT_MAX_STEPS) must be a whole number above 0, not '${maxStepsSetting}'.`,
    );
  }

  const foremanSetting = env.DEEPFACTORY_BLUEPRINT_FOREMAN?.trim() || profile.blueprint?.foreman;
  const blueprintForeman =
    foremanSetting === undefined ? undefined : foremanSetting === "rules" ? "rules" : "agent";
  if (foremanSetting !== undefined && foremanSetting !== "agent" && foremanSetting !== "rules") {
    throw new Error(
      `blueprint.foreman (DEEPFACTORY_BLUEPRINT_FOREMAN) must be 'agent' or 'rules', not '${foremanSetting}'.`,
    );
  }
  const maxForemanTurns = profile.blueprint?.maxForemanTurns;
  const inlineSubagents = resolveInlineSubagentsConfig(profile.inlineSubagents);
  const workflow = resolveWorkflowConfig(profile.workflow);

  const runtimeInfo: ControlPlaneRuntimeInfo = {
    state: stateStore.id,
    artifacts: artifactStore.id,
    secrets: secretProvider.id,
    sandbox: sandboxProvider.id,
    harnesses: Object.keys(harnesses),
    ...(forceHarnessType ? { defaultHarnessOverride: forceHarnessType } : {}),
  };

  return {
    profile,
    stateStore,
    artifactStore,
    secretProvider,
    providerCredentials,
    sandboxProvider,
    notifiers,
    harnesses,
    codeForges,
    repoFactories,
    evaluator,
    scorerEngine,
    usageLimits,
    workerConfig,
    maxBlueprintSteps,
    blueprintForeman,
    maxForemanTurns,
    inlineSubagents,
    workflow,
    forceHarnessType,
    host,
    port,
    stateSummary,
    runtimeInfo,
    close: closeStateStore,
  };
}
