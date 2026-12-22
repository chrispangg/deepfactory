import { readFileSync } from "node:fs";
import { parse } from "yaml";

export type RuntimeStateConfig =
  | { provider: "sqlite"; path?: string }
  | { provider: "postgres"; url: string; notifyChannel?: string };

export type RuntimeArtifactConfig =
  | { provider: "local-fs"; root?: string }
  | { provider: "azure-blob"; accountUrl: string; containerName: string };

export type RuntimeSecretConfig =
  | { provider: "env"; dotenvPath?: string }
  | { provider: "azure-key-vault"; vaultUrl: string };

export type RuntimeSandboxConfig =
  | { provider: "docker"; repoCacheDir?: string }
  | { provider: "local" }
  | {
      provider: "azure-aca-sessions";
      poolManagementEndpoint: string;
      acrRegistry?: string;
      poolEndpointsByName?: Record<string, string>;
    };

export interface RuntimeNotifierConfig {
  provider: "teams";
  webhookUrl: string;
  controlPlaneUrl?: string;
}

export interface RuntimeProfileConfig {
  state: RuntimeStateConfig;
  artifacts: RuntimeArtifactConfig;
  secrets: RuntimeSecretConfig;
  sandbox: RuntimeSandboxConfig;
  notifiers?: RuntimeNotifierConfig[];
  server?: {
    host?: string;
    port?: number;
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

  return interpolated as unknown as RuntimeProfileConfig;
}

export function loadRuntimeProfile(
  filePath: string,
  options: LoadRuntimeOptions = {},
): RuntimeProfileConfig {
  const text = readFileSync(filePath, "utf8");
  return parseRuntimeYaml(text, options);
}
