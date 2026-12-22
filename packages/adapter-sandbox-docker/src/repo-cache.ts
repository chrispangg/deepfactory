import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RepoMirrorKey {
  codeForge: string;
  owner: string;
  name: string;
}

function sanitizeSegment(seg: string): string {
  return seg.replace(/[^a-zA-Z0-9._-]/g, "_");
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
 * Host-side bare Git mirror cache (`<cacheDir>/<forge>/<owner>/<repo>.git`)
 * that accelerates workspace checkouts via `git clone --reference`.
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

  ensureMirror(remoteUrl: string, key: RepoMirrorKey): string {
    const target = this.mirrorPath(key);
    if (existsSync(join(target, "HEAD"))) {
      runGit(["fetch", "--all", "--prune"], target);
      return target;
    }
    mkdirSync(dirname(target), { recursive: true });
    runGit(["clone", "--bare", remoteUrl, target]);
    return target;
  }

  cloneIntoWorkspace(remoteUrl: string, key: RepoMirrorKey, destDir: string): void {
    const mirror = this.ensureMirror(remoteUrl, key);
    mkdirSync(dirname(destDir), { recursive: true });
    runGit(["clone", "--reference", mirror, remoteUrl, destDir]);
  }
}
