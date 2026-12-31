import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export interface ResolveFactoryDirOptions {
  /** Explicit path from `--factory-dir`, `--dir`, or a positional `[dir]` argument. */
  explicit?: string;
  /** Environment variables (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Working directory (defaults to `process.cwd()`). */
  cwd?: string;
}

/**
 * Resolves the target Open Factory Spec directory with predictable precedence:
 * 1. Explicit CLI flag (`--factory-dir` / `--dir`) or positional `[dir]` argument
 * 2. Environment variable (`DEEPFACTORY_FACTORY_DIR`, then `SPECFOUNDRY_FACTORY_DIR`)
 * 3. Current working directory if it contains `factory.yaml`
 * 4. `<cwd>/factory` if it contains `factory.yaml` (e.g. root `factory/` in a repo checkout)
 * 5. Current working directory (`.`)
 */
export function resolveFactoryDir(options: ResolveFactoryDirOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const explicit = options.explicit?.trim();
  if (explicit) return resolve(cwd, explicit);

  const fromEnv = env.DEEPFACTORY_FACTORY_DIR?.trim() || env.SPECFOUNDRY_FACTORY_DIR?.trim();
  if (fromEnv) return resolve(cwd, fromEnv);

  if (existsSync(join(cwd, "factory.yaml"))) return resolve(cwd);
  if (existsSync(join(cwd, "factory", "factory.yaml"))) return resolve(cwd, "factory");
  return resolve(cwd);
}
