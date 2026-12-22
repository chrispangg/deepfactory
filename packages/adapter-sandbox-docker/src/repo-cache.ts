import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface RepoMirrorKey {
  codeForge: string;
  owner: string;
  name: string;
}

function sanitizeSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isRepoMirrorKey(value: unknown): value is RepoMirrorKey {
  return (
    typeof value === "object" &&
    value !== null &&
    "codeForge" in value &&
    "owner" in value &&
    "name" in value &&
    typeof (value as RepoMirrorKey).codeForge === "string" &&
    typeof (value as RepoMirrorKey).owner === "string" &&
    typeof (value as RepoMirrorKey).name === "string"
  );
}

function buildGitAuthArgs(authHeaders?: Record<string, string>): string[] {
  if (!authHeaders) return [];
  const args: string[] = [];
  for (const [k, v] of Object.entries(authHeaders)) {
    args.push("-c", `http.extraHeader=${k}: ${v}`);
  }
  return args;
}

function runGit(args: string[], cwd?: string): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${stderr}`);
  }
}

/**
 * Host-side bare Git mirror cache (`<cacheDir>/<forge>/<owner>/<repo>.git` or URL-keyed)
 * that accelerates workspace checkouts via `git clone --reference` / `--reference-if-able`.
 * Satisfies `@specfoundry/core`'s `RepoCacheAdapter` interface cleanly.
 */
export class RepoMirrorCache {
  constructor(private readonly cacheDir: string) {}

  mirrorPath(key: RepoMirrorKey): string {
    return join(
      this.cacheDir,
      sanitizeSegment(key.codeForge),
      sanitizeSegment(key.owner),
      `${sanitizeSegment(key.name)}.git`,
    );
  }

  mirrorPathForUrl(cloneUrl: string): string {
    const hash = createHash("sha256").update(cloneUrl).digest("hex").slice(0, 12);
    try {
      const parsed = new URL(cloneUrl);
      const host = sanitizeSegment(parsed.hostname || "remote");
      const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
      const segments = cleanPath.split("/").filter(Boolean);
      const repoName = sanitizeSegment(segments.pop() || "repo");
      const ownerPath = sanitizeSegment(segments.join("_") || "default");
      return join(this.cacheDir, host, ownerPath, `${repoName}-${hash}.git`);
    } catch {
      const name = sanitizeSegment(basename(cloneUrl).replace(/\.git$/i, "") || "repo");
      return join(this.cacheDir, "local", `${name}-${hash}.git`);
    }
  }

  private ensureMirrorAtPathSync(
    remoteUrl: string,
    target: string,
    authHeaders?: Record<string, string>,
  ): string {
    const authArgs = buildGitAuthArgs(authHeaders);
    if (existsSync(join(target, "HEAD"))) {
      runGit([...authArgs, "fetch", "--all", "--prune"], target);
      return target;
    }
    mkdirSync(dirname(target), { recursive: true });
    runGit([...authArgs, "clone", "--bare", remoteUrl, target]);
    return target;
  }

  /**
   * Ensures a bare Git mirror exists and is up to date for `cloneUrl`, returning its host path.
   * Accepts optional ephemeral `authHeaders` (passed via `-c http.extraHeader=...`, never saved
   * into `.git/config`) or an explicit `RepoMirrorKey`.
   */
  async ensureMirror(
    cloneUrl: string,
    authHeadersOrKey?: Record<string, string> | RepoMirrorKey,
  ): Promise<string> {
    if (isRepoMirrorKey(authHeadersOrKey)) {
      return this.ensureMirrorAtPathSync(cloneUrl, this.mirrorPath(authHeadersOrKey));
    }
    return this.ensureMirrorAtPathSync(cloneUrl, this.mirrorPathForUrl(cloneUrl), authHeadersOrKey);
  }

  cloneIntoWorkspace(remoteUrl: string, key: RepoMirrorKey, destDir: string): void {
    const mirror = this.ensureMirrorAtPathSync(remoteUrl, this.mirrorPath(key));
    mkdirSync(dirname(destDir), { recursive: true });
    runGit(["clone", "--reference", mirror, remoteUrl, destDir]);
  }
}
