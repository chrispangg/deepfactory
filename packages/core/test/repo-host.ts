import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { GitHubCodeForgeAdapter } from "../src/index.ts";

/** Every repo a test file makes. The file deletes it when it's done. */
export const root = mkdtempSync(join(tmpdir(), "deepfactory-repo-factory-test-"));
let repoCount = 0;

export function git(cwd: string, args: string[], stdin?: string | Uint8Array): string {
  const done = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }) },
  );
  if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`);
  return done.stdout.toString().trim();
}

export type Files = Record<string, string | Uint8Array>;

export const FACTORY = `schemaVersion: "0.2.0"
name: shop
repositories:
  - owner: acme
    name: shop
workerDefaults:
  harness: { type: claude-code, model: claude-sonnet-4-6 }
`;
export const LEAD = "---\nworkerRole: foreman\n---\nLead the work.\n";
export const BASE: Files = { "factory.yaml": FACTORY, "workers/lead/worker.md": LEAD };

export interface TestRepo {
  name: string;
  dir: string;
}

/** Saves the files under `factory/` in a new repo at `<root>/acme/<name>.git`. */
export function createRepo(files: Files, prepare?: (dir: string) => void): TestRepo {
  repoCount += 1;
  const name = `repo-${repoCount}`;
  const dir = join(root, "acme", `${name}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  // What GitHub and GitLab allow.
  git(dir, ["config", "uploadpack.allowFilter", "true"]);
  git(dir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  writeFileSync(join(dir, "README.md"), "# Shop\n");
  commit(dir, files, prepare);
  return { name, dir };
}

export function commit(dir: string, files: Files, prepare?: (dir: string) => void): void {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, "factory", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  git(dir, ["add", "--all", "--force"]);
  prepare?.(dir);
  git(dir, ["commit", "--quiet", "--allow-empty", "--message", "Change"]);
}

export function createForge(webBaseUrl = pathToFileURL(root).href, env: Record<string, string> = {}) {
  return new GitHubCodeForgeAdapter({
    webBaseUrl,
    secretProvider: new EnvSecretProvider({ env }),
  });
}
