import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { fillBothSettingNames, withBothSettingNames } from "@deepagentsdk/factory-protocol";

const SIGN_IN_NAMES = Object.keys(
  withBothSettingNames({
    DEEPFACTORY_AUTH_ENABLED: "",
    DEEPFACTORY_SESSION_SECRET: "",
    GITHUB_CLIENT_ID: "",
    GOOGLE_CLIENT_ID: "",
  }),
);

/** Makes settings work under both names. `serve` says which old ones are still in use. */
export function useBothSettingNames(command: string | undefined): void {
  const oldNames = fillBothSettingNames(process.env);
  if (oldNames.length > 0 && command === "serve") {
    console.error(`These settings still work under their old names, but not in a later major version: ${oldNames.join(", ")}`);
  }
}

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
