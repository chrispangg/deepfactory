import { mkdtempSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import type { GitAuth } from "./git-auth.ts";
import { execInSandbox } from "./workspace-snapshot.ts";

const BUNDLE_FILE = ".specfoundry-push.bundle";
const PUSH_DIR = "deepfactory-push-";

/** Names of the folders this process is pushing from. */
const activePushes = new Set<string>();

/** The commit bundle for handing work to another stage is larger than the limit. */
export class CommitBundleTooLargeError extends Error {
  override readonly name = "CommitBundleTooLargeError";
  readonly code = "COMMIT_BUNDLE_TOO_LARGE";
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    const maxMib = maxBytes / (1024 * 1024);
    const shownLimit = Number.isInteger(maxMib) ? `${maxMib}` : maxMib.toFixed(1);
    super(
      `COMMIT_BUNDLE_TOO_LARGE: The commits to hand to the next stage are ${sizeBytes} bytes, over the ${maxBytes} byte (${shownLimit} MiB) limit. Committed binaries or history over the limit can't be handed to the next stage; squash or remove large files from the commits and try again.`,
    );
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

/** Measures a file inside the sandbox without reading its bytes onto the server. */
async function fileSizeInSandbox(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  path: string,
  cwd: string,
): Promise<number> {
  const stat = await execInSandbox(sandbox, handle, ["stat", "-c%s", path], { cwd });
  let size = Number.parseInt(stat.stdout.trim(), 10);
  if (stat.exitCode !== 0 || !Number.isFinite(size)) {
    const wc = await execInSandbox(sandbox, handle, ["wc", "-c", path], { cwd });
    size = Number.parseInt(wc.stdout.trim().split(/\s+/)[0] ?? "", 10);
  }
  if (!Number.isFinite(size)) throw new Error("Couldn't measure the agent's commits.");
  return size;
}

/** Packs the commits in the workspace that `baseSha` doesn't have. */
export async function exportCommits(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  baseSha: string | undefined,
  opts: { maxBytes?: number } = {},
): Promise<Uint8Array> {
  const cwd = handle.workspaceDir;
  try {
    const range = baseSha ? ["HEAD", `^${baseSha}`] : ["HEAD"];
    const res = await execInSandbox(
      sandbox,
      handle,
      ["git", "bundle", "create", "--quiet", BUNDLE_FILE, ...range],
      { cwd },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Couldn't read the agent's commits: ${res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`}`,
      );
    }
    if (opts.maxBytes !== undefined) {
      const size = await fileSizeInSandbox(sandbox, handle, BUNDLE_FILE, cwd);
      if (size > opts.maxBytes) throw new CommitBundleTooLargeError(size, opts.maxBytes);
    }
    const bundle = (await sandbox.getFiles(handle, [BUNDLE_FILE]))[BUNDLE_FILE];
    if (!bundle) throw new Error("Couldn't read the agent's commits: no file came back");
    return bundle;
  } finally {
    await execInSandbox(sandbox, handle, ["rm", "-f", BUNDLE_FILE], { cwd });
  }
}

/** The commits a bundle builds on but doesn't hold. */
function readMissingCommits(bundle: Uint8Array): string[] {
  const header = Buffer.from(bundle.buffer, bundle.byteOffset, bundle.byteLength);
  const text = header.subarray(0, header.indexOf("\n\n")).toString("latin1");
  return [...text.matchAll(/^-([0-9a-f]{40,64})\b/gm)].map((match) => match[1]!);
}

/**
 * Pushes a bundle's commits to `branch` from a new repository on this server, and returns the commit
 * it pushed. The agent controls the sandbox's git settings, hooks and programs, so the token can't
 * go there. The commits are never checked out here.
 */
export async function pushFromServer(
  auth: GitAuth,
  bundle: Uint8Array,
  branch: string,
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `${PUSH_DIR}${process.pid}-`));
  activePushes.add(basename(dir));
  const bundleFile = join(dir, BUNDLE_FILE);
  const pushOnto = async (name: string, history: string[]): Promise<string> => {
    const repo = join(dir, name);
    await runGit(dir, ["init", "--quiet", "--bare", repo]);
    if (history.length > 0) {
      await runGit(repo, [...auth.args, "fetch", "--quiet", "--no-tags", auth.url, ...history]);
    }
    await runGit(repo, ["fetch", "--quiet", "--no-tags", bundleFile, "HEAD:refs/heads/work"]);
    await refuseNewLfsFiles(repo);
    await runGit(repo, [...auth.args, "push", auth.url, `refs/heads/work:refs/heads/${branch}`]);
    return runGit(repo, ["rev-parse", "refs/heads/work"]);
  };

  try {
    await Bun.write(bundleFile, bundle);
    const missing = readMissingCommits(bundle);
    if (missing.length === 0) return await pushOnto("whole", []);
    try {
      const commits = missing.map((sha, i) => `${sha}:refs/base/${i}`);
      return await pushOnto("shallow", ["--depth=1", ...commits]);
    } catch {
      // Some servers don't hand out single commits, and git may need more history to see that the
      // branch only moves forward, or that an LFS file is already on another branch.
      return await pushOnto("full", ["refs/heads/*:refs/base/*"]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    activePushes.delete(basename(dir));
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Removes folders with commits that a server left behind when it was killed during a push. */
export async function removeLeftoverPushes(): Promise<void> {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(PUSH_DIR) || activePushes.has(name)) continue;
    const pid = Number.parseInt(name.slice(PUSH_DIR.length), 10);
    // Another server on this machine may be pushing. A server that restarts in its container has the number it had before.
    if (Number.isNaN(pid) || (pid !== process.pid && isRunning(pid))) continue;
    // One that belongs to another user can't be removed, and shouldn't keep the rest here.
    await rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => {});
  }
}

const LFS_POINTER = /^([0-9a-f]{40,64}) blob \d+\nversion https:\/\/git-lfs\.github\.com\/spec\/v1$/gm;

/**
 * Git LFS uploads its files from a hook in the workspace, so the branch would point at contents the
 * forge never got. Uploading them here would mean trusting the repository's `.lfsconfig`, which can
 * name any server.
 */
async function refuseNewLfsFiles(repo: string): Promise<void> {
  const added = await runGit(repo, [
    "rev-list", "--objects", "--filter=blob:limit=1024", "refs/heads/work", "--not", "--glob=refs/base",
  ]);
  const paths = new Map(added.split("\n").map((line) => [line.split(" ", 1)[0]!, line.slice(line.indexOf(" ") + 1)]));
  const contents = await runGit(repo, ["cat-file", "--batch"], [...paths.keys()].join("\n"));
  const files = [...contents.matchAll(LFS_POINTER)].map((match) => paths.get(match[1]!));
  if (files.length === 0) return;
  throw new Error(
    `Nothing was pushed, because DeepFactory can't upload files kept in Git LFS yet. The agent added or changed: ${files.join(", ")}.`,
  );
}

async function runGit(cwd: string, args: string[], input = ""): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git push failed: ${stderr.trim() || stdout.trim()}`);
  return stdout.trim();
}
