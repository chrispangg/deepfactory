import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { ENV_PREFIX } from "./names.ts";

const SIGN_IN_NAMES = [`${ENV_PREFIX}API_KEYS`, `${ENV_PREFIX}AUTH_ENABLED`];

/** Adds a file's variables to the environment. Ones that are already set win. Throws if it can't be read. */
export function loadEnvFile(path: string): void {
  for (const [name, value] of Object.entries(parseEnv(readFileSync(resolve(path), "utf8")))) {
    process.env[name] ??= value;
  }
}

/** The .env files that Bun would have read here by itself, if any would change something. */
export function findUnusedEnvFiles(): { files: string[]; signIn?: string } {
  const files: string[] = [];
  let signIn: string | undefined;
  for (const file of [".env", `.env.${process.env.NODE_ENV || "development"}`, ".env.local"]) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    let names: string[];
    try {
      names = Object.keys(parseEnv(readFileSync(file, "utf8"))).filter((name) => process.env[name] === undefined);
    } catch {
      continue;
    }
    if (names.length > 0) files.push(file);
    signIn ??= names.find((name) => SIGN_IN_NAMES.includes(name));
  }
  return { files, signIn };
}
