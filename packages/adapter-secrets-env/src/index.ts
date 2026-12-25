import { existsSync, readFileSync } from "node:fs";
import type { SecretProvider, SecretScope } from "@deepagentsdk/factory-protocol";

export interface EnvSecretProviderOptions {
  /** Optional path to a `.env.secrets` file (process.env takes precedence). */
  dotenvPath?: string;
  /** Override environment lookup map (defaults to process.env). */
  env?: Record<string, string | undefined>;
}

export function parseDotenvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export class EnvSecretProvider implements SecretProvider {
  readonly id = "env";
  private readonly dotenvPath?: string;
  private readonly envSource: Record<string, string | undefined>;

  constructor(options: EnvSecretProviderOptions = {}) {
    this.dotenvPath = options.dotenvPath;
    this.envSource = options.env ?? process.env;
  }

  async resolve(names: string[], scope: SecretScope): Promise<Record<string, string>> {
    if (names.length === 0) return {};

    const fileMap =
      this.dotenvPath && existsSync(this.dotenvPath)
        ? parseDotenvFile(readFileSync(this.dotenvPath, "utf8"))
        : {};

    const resolved: Record<string, string> = {};
    const missing: string[] = [];

    for (const name of names) {
      const value = this.envSource[name] ?? fileMap[name];
      if (value === undefined || value.length === 0) {
        missing.push(name);
      } else {
        resolved[name] = value;
      }
    }

    if (missing.length > 0) {
      const target = scope.workerName
        ? `${scope.factoryName}/${scope.workerName}`
        : scope.factoryName;
      throw new Error(
        `Missing required secret(s) for ${target} (${scope.purpose}): ${missing.join(", ")}`,
      );
    }

    return resolved;
  }
}
