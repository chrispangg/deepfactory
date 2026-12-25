import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoKey, type RepoIdentity } from "@deepagentsdk/factory-protocol";

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

export interface RepoSecretsEntry {
  repo: RepoIdentity;
  secrets: string[];
}

function parseRepoKey(key: string): RepoIdentity | null {
  const firstSlash = key.indexOf("/");
  const lastSlash = key.lastIndexOf("/");
  if (firstSlash < 1 || lastSlash <= firstSlash + 1 || lastSlash >= key.length - 1) return null;
  const codeForge = key.slice(0, firstSlash) as RepoIdentity["codeForge"];
  const owner = key.slice(firstSlash + 1, lastSlash);
  const name = key.slice(lastSlash + 1);
  if (!owner || !name) return null;
  return { codeForge, owner, name };
}

/**
 * The secrets given to each repo, in one file per repo. A repo's factory can't get at any others,
 * because this never looks at the server's own variables or secrets.
 */
export class RepoSecretStore {
  constructor(private readonly folder: string) {}

  list(repo: RepoIdentity): string[] {
    return Object.keys(this.read(repo)).sort();
  }

  /** Lists every repo that has at least one secret, returning secret names only (never values). */
  listAll(): RepoSecretsEntry[] {
    let entries: string[];
    try {
      entries = readdirSync(this.folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    const result: RepoSecretsEntry[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(entry.slice(0, -5));
      } catch {
        continue;
      }
      const repo = parseRepoKey(decoded);
      if (!repo) continue;
      let saved: Record<string, string>;
      try {
        saved = JSON.parse(readFileSync(join(this.folder, entry), "utf8")) as Record<string, string>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      const secrets = Object.keys(saved).sort();
      if (secrets.length > 0) result.push({ repo, secrets });
    }
    return result.sort((a, b) => getRepoKey(a.repo).localeCompare(getRepoKey(b.repo)));
  }

  /** Throws if one of them hasn't been given to the repo, or was taken away since. */
  resolve(repo: RepoIdentity, names: string[]): Record<string, string> {
    const saved = this.read(repo);
    const missing = names.filter((name) => !Object.hasOwn(saved, name));
    if (missing.length > 0) {
      throw new Error(`${repo.owner}/${repo.name} hasn't been given these secrets: ${missing.join(", ")}.`);
    }
    return Object.fromEntries(names.map((name) => [name, saved[name]!]));
  }

  set(repo: RepoIdentity, name: string, value: string): void {
    if (!NAME_RE.test(name) || name in Object.prototype) {
      throw new Error("A secret's name can only have letters, numbers and _, and can't start with a number.");
    }
    if (!value || value.includes("\0")) throw new Error("The secret's value is empty or isn't text.");
    this.write(repo, { ...this.read(repo), [name]: value });
  }

  /** Returns false if the repo didn't have it. */
  remove(repo: RepoIdentity, name: string): boolean {
    const { [name]: removed, ...rest } = this.read(repo);
    if (removed === undefined) return false;
    this.write(repo, rest);
    return true;
  }

  private fileOf(repo: RepoIdentity): string {
    // Encoding the name leaves no way out of the folder.
    return join(this.folder, `${encodeURIComponent(getRepoKey(repo))}.json`);
  }

  private read(repo: RepoIdentity): Record<string, string> {
    let text: string;
    try {
      text = readFileSync(this.fileOf(repo), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    return JSON.parse(text) as Record<string, string>;
  }

  private write(repo: RepoIdentity, secrets: Record<string, string>): void {
    const file = this.fileOf(repo);
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    if (Object.keys(secrets).length === 0) {
      rmSync(file, { force: true });
      return;
    }
    // A run that reads it meanwhile gets the old file or the new one, never half of it.
    const draft = `${file}.${randomUUID()}`;
    writeFileSync(draft, JSON.stringify(secrets), { mode: 0o600 });
    renameSync(draft, file);
  }
}
