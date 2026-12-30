import type {
  ArtifactStore,
  CodeForgeAdapter,
  RunGitOutcome,
  RunRepoSpec,
  SandboxHandle,
  SandboxProvider,
  SecretScope,
} from "@deepagentsdk/factory-protocol";
import { SecretRedactor } from "./auth-guardrails.ts";
import { findMovedRepo, resolveGitAuth } from "./git-auth.ts";
import { findSecretFiles } from "./git-patch.ts";
import { exportCommits, pushFromServer } from "./server-push.ts";

export interface WorkspaceSnapshotBundle {
  version: 2;
  runId: string;
  messageId: string;
  capturedAt: string;
  harnessType: string;
  harnessSessionId?: string;
  git?: {
    baseBranch: string;
    workingBranch: string;
    baseSha?: string;
    headSha?: string;
    /** The last commit the turn shares with the branch it cloned. Unlike `headSha`, it's on the remote. */
    startSha?: string;
    /** Diff against `baseSha`, for people to read. It leaves out binary contents, so it can't restore them. */
    uncommittedDiff: string;
    untrackedFiles: Record<string, string>;
    /**
     * Base64-encoded binary patch from `baseSha`, or from nothing if the run has no repository, to
     * the whole workspace. Snapshots saved by earlier versions don't have one.
     */
    restorePatch?: string;
    /** New files the snapshot leaves out: past the size limit, or in a nested git repository. */
    unsavedFiles?: string[];
    /** Changed files that hold one of the run's secrets. They're never handed to another run. */
    secretFiles?: string[];
    stats: {
      filesChanged: number;
      insertions: number;
      deletions: number;
    };
  };
  /** Base64-encoded harness session state files, with the run's secrets removed. */
  sessionFiles: Record<string, string>;
}

export interface SandboxCmdResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function execInSandbox(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<SandboxCmdResult> {
  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  for await (const chunk of sandbox.execStream(handle, {
    cmd,
    cwd: opts.cwd,
    env: opts.env,
    signal: opts.signal,
  })) {
    if (chunk.stream === "stdout") stdout += chunk.data;
    else if (chunk.stream === "stderr") stderr += chunk.data;
    else if (chunk.stream === "exit") exitCode = chunk.code;
  }

  return { exitCode, stdout, stderr };
}

export const SNAPSHOT_IDENTITY = [
  "-c",
  "user.name=DeepFactory",
  "-c",
  "user.email=agent@deepfactory.local",
];
export const PATCH_FILE = ".specfoundry-snapshot.patch";
const PATHS_FILE = ".specfoundry-snapshot.paths";
export const INDEX_FILE = ".specfoundry-snapshot.index";

/** Runs commands in the workspace, throwing when one fails. Uses its own git index when asked to. */
export function createWorkspaceShell(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  signal?: AbortSignal,
) {
  interface Options {
    ownIndex?: boolean;
    env?: Record<string, string>;
  }
  const attempt = (cmd: string[], { ownIndex, env }: Options = {}) =>
    execInSandbox(sandbox, handle, cmd, {
      cwd: handle.workspaceDir,
      signal,
      ...(ownIndex || env
        ? {
            env: {
              ...(ownIndex ? { GIT_INDEX_FILE: `${handle.workspaceDir}/${INDEX_FILE}` } : {}),
              ...env,
            },
          }
        : {}),
    });

  return {
    attempt,
    async run(cmd: string[], opts?: Options): Promise<string> {
      const res = await attempt(cmd, opts);
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw new Error(`${cmd[0]} failed: ${detail}`);
      }
      return res.stdout.trim();
    },
    async cleanUp(): Promise<void> {
      await attempt(["rm", "-f", PATCH_FILE, PATHS_FILE, INDEX_FILE]);
    },
  };
}

function parseNumstat(numstat: string): { filesChanged: number; insertions: number; deletions: number } {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;

  for (const line of numstat.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\t/);
    if (parts.length < 3) continue;
    filesChanged++;
    const ins = Number(parts[0]);
    const del = Number(parts[1]);
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
  }
  return { filesChanged, insertions, deletions };
}

/**
 * Optional host-side bare Git mirror cache adapter used to accelerate workspace cold starts
 * via `git clone --reference-if-able <mirrorPath>`.
 */
export interface RepoCacheAdapter {
  ensureMirror(cloneUrl: string, authHeaders?: Record<string, string>): Promise<string>;
}

/** The workspace already held files before hydration could clone the repository into it. */
export class WorkspaceNotEmptyError extends Error {
  override readonly name = "WorkspaceNotEmptyError";
  readonly code = "WORKSPACE_NOT_EMPTY";
  readonly workspaceDir: string;
  readonly entries: string[];

  constructor(workspaceDir: string, entries: string[]) {
    const shown = entries.slice(0, 5).join(", ");
    const more = entries.length > 5 ? ` and ${entries.length - 5} more` : "";
    super(
      `Workspace '${workspaceDir}' is not empty before cloning (found: ${shown}${more}). ` +
        "Start the run in a fresh sandbox so the repository can be cloned safely.",
    );
    this.workspaceDir = workspaceDir;
    this.entries = entries;
  }
}

/** Entries directly inside the workspace, including hidden ones. */
export async function listWorkspaceEntries(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  signal?: AbortSignal,
): Promise<string[]> {
  const res = await execInSandbox(sandbox, handle, ["ls", "-A", "."], {
    cwd: handle.workspaceDir,
    signal,
  });
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(`Failed to inspect workspace '${handle.workspaceDir}': ${detail}`);
  }
  return res.stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

/** Restores a workspace to empty during hydration, before any user work exists. */
async function clearWorkspaceForRetry(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  signal?: AbortSignal,
): Promise<void> {
  const entries = await listWorkspaceEntries(sandbox, handle, signal);
  if (entries.length === 0) return;
  const res = await execInSandbox(sandbox, handle, ["rm", "-rf", "--", ...entries], {
    cwd: handle.workspaceDir,
    signal,
  });
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    throw new Error(`Failed to clear workspace '${handle.workspaceDir}': ${detail}`);
  }
  const remaining = await listWorkspaceEntries(sandbox, handle, signal);
  if (remaining.length > 0) {
    throw new Error(
      `Failed to clear workspace '${handle.workspaceDir}': still contains ${remaining.slice(0, 5).join(", ")}`,
    );
  }
}

export interface HydrateRepoResult {
  /** Where the repository was cloned from, and where its work is pushed. */
  cloneUrl: string;
  baseBranch: string;
  workingBranch: string;
  baseSha?: string;
  /** The remote commit under `baseSha`, for a child run whose `baseSha` holds its parent's files. */
  remoteBaseSha?: string;
  /** Tip of the working branch after checkout. Differs from `baseSha` once a turn has been pushed. */
  startSha?: string;
  /** Host mirror path used via `--reference-if-able` when accelerated by `RepoCacheAdapter`. */
  mirrorPath?: string;
}

/**
 * Clones the configured repository into `handle.workspaceDir` and checks out a dedicated
 * working branch (`deepfactory/<runId>` by default). Auth headers go only to the forge's own host,
 * and are never persisted into `.git/config`.
 *
 * When `repoCache` is provided and the sandbox runs locally (`sandbox.id === "local"`),
 * accelerates cloning with `git clone --reference-if-able <mirrorPath>`, falling back
 * cleanly to direct `git clone` for remote/ACA sandboxes or on cache misses.
 */
export async function hydrateWorkspaceRepo(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  runId: string;
  repoSpec: RunRepoSpec;
  codeForge?: CodeForgeAdapter;
  repoCache?: RepoCacheAdapter;
  secretScope: SecretScope;
  signal?: AbortSignal;
}): Promise<HydrateRepoResult> {
  const { sandbox, handle, runId, repoSpec, codeForge, repoCache, secretScope, signal } = params;

  const cloneUrl =
    repoSpec.cloneUrl?.trim() ||
    (repoSpec.owner && repoSpec.name && codeForge
      ? codeForge.getCloneUrl(repoSpec.owner, repoSpec.name)
      : repoSpec.owner && repoSpec.name
        ? `https://github.com/${repoSpec.owner}/${repoSpec.name}.git`
        : undefined);

  if (!cloneUrl) {
    throw new Error("Run repoSpec requires either 'cloneUrl' or both 'owner' and 'name'.");
  }

  const initialEntries = await listWorkspaceEntries(sandbox, handle, signal);
  if (initialEntries.length > 0) {
    throw new WorkspaceNotEmptyError(handle.workspaceDir, initialEntries);
  }

  const { commit } = repoSpec;
  let baseBranch = repoSpec.baseBranch?.trim() || "main";
  const workingBranch =
    repoSpec.workingBranch?.trim() ||
    `deepfactory/${runId.replace(/[^a-zA-Z0-9._-]/g, "-")}`;

  let auth = await resolveGitAuth(codeForge, cloneUrl, secretScope);

  // Only pass host-filesystem --reference-if-able mirrors to local sandboxes;
  // remote/containerized sandboxes (e.g. Docker without bind mounts, Azure ACA) clone directly.
  let mirrorPath: string | undefined;
  if (repoCache && sandbox.id === "local") {
    try {
      mirrorPath = await repoCache.ensureMirror(auth.url, auth.headers);
    } catch {
      mirrorPath = undefined;
    }
  }

  let firstFailure: { detail: string; error: Error } | undefined;

  const runCloneAttempt = async (opts: {
    refPath?: string;
    branch: boolean;
  }): Promise<SandboxCmdResult> => {
    const refArgs = opts.refPath ? ["--reference-if-able", opts.refPath] : [];
    const branchArgs = opts.branch ? ["--branch", baseBranch] : [];
    const res = await execInSandbox(
      sandbox,
      handle,
      ["git", ...auth.args, "clone", ...refArgs, ...branchArgs, "--", auth.url, "."],
      { cwd: handle.workspaceDir, signal },
    );
    if (res.exitCode !== 0 && !firstFailure) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      firstFailure = { detail, error: new Error(detail) };
    }
    return res;
  };

  const cleanBeforeRetry = async (): Promise<void> => {
    try {
      await clearWorkspaceForRetry(sandbox, handle, signal);
    } catch (err) {
      const first = firstFailure?.detail ?? "the previous clone attempt";
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot retry cloning '${auth.url}' after the first attempt failed (${first}): ${reason}`,
        firstFailure ? { cause: firstFailure.error } : undefined,
      );
    }
  };

  // Clone with the selected branch, then retry the repo's default branch when "main" was only
  // a placeholder. Every retry runs in an empty workspace: git clone won't clone into one that
  // still has files from a failed attempt, and that secondary error would hide the real failure.
  const tryBranchThenDefault = async (refPath?: string): Promise<SandboxCmdResult> => {
    let res = await runCloneAttempt({ refPath, branch: true });
    if (res.exitCode !== 0 && baseBranch === "main" && !commit) {
      await cleanBeforeRetry();
      res = await runCloneAttempt({ refPath, branch: false });
    }
    return res;
  };

  let cloneRes = await tryBranchThenDefault(mirrorPath);
  if (cloneRes.exitCode !== 0 && mirrorPath) {
    // Fall back cleanly to direct git clone if mirror-assisted clone fails
    await cleanBeforeRetry();
    mirrorPath = undefined;
    cloneRes = await tryBranchThenDefault(undefined);
  }

  if (cloneRes.exitCode !== 0 && auth.args.length > 0) {
    const movedTo = await findMovedRepo(auth);
    if (movedTo) {
      auth = await resolveGitAuth(codeForge, movedTo, secretScope);
      await cleanBeforeRetry();
      cloneRes = await tryBranchThenDefault(undefined);
    }
  }

  if (cloneRes.exitCode !== 0) {
    if (/Remote branch .* not found/.test(cloneRes.stderr)) {
      throw new Error(
        `The repository has no branch called '${baseBranch}'. Push it first, or choose another one.`,
      );
    }
    const hint =
      codeForge && !auth.isForgeHost && /^https?:/i.test(auth.url)
        ? ` The ${codeForge.forge} token wasn't sent, because this address isn't on ${codeForge.webBaseUrl}.`
        : "";
    const lastDetail =
      cloneRes.stderr.trim() || cloneRes.stdout.trim() || `exit code ${cloneRes.exitCode}`;
    const first = firstFailure ?? { detail: lastDetail, error: new Error(lastDetail) };
    const retryDetail =
      firstFailure && lastDetail !== first.detail ? ` (retry also failed: ${lastDetail})` : "";
    throw new Error(
      `Failed to clone repository '${auth.url}': ${first.detail}${retryDetail}${hint}`,
      { cause: first.error },
    );
  }

  const shaRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
    cwd: handle.workspaceDir,
    signal,
  });
  const baseSha = commit ?? (shaRes.exitCode === 0 ? shaRes.stdout.trim() : undefined);

  if (baseBranch === "main" && !commit) {
    const branchRes = await execInSandbox(sandbox, handle, ["git", "symbolic-ref", "--short", "HEAD"], {
      cwd: handle.workspaceDir,
      signal,
    });
    if (branchRes.exitCode === 0) baseBranch = branchRes.stdout.trim() || baseBranch;
  }

  if (commit) {
    const hasCommit = async () =>
      (
        await execInSandbox(sandbox, handle, ["git", "cat-file", "-e", `${commit}^{commit}`], {
          cwd: handle.workspaceDir,
          signal,
        })
      ).exitCode === 0;
    if (!(await hasCommit())) {
      // The branch may have been rewritten since the work was sent. Git hosts often keep the commit.
      await execInSandbox(sandbox, handle, ["git", ...auth.args, "fetch", "--", auth.url, commit], {
        cwd: handle.workspaceDir,
        signal,
      });
      if (!(await hasCommit())) {
        throw new Error(
          `The repository doesn't have commit ${commit.slice(0, 7)}. Push it to '${baseBranch}', then start again.`,
        );
      }
    }
  }

  // Checkout or create working branch
  const checkoutExisting = await execInSandbox(
    sandbox,
    handle,
    ["git", "checkout", workingBranch],
    { cwd: handle.workspaceDir, signal },
  );
  if (checkoutExisting.exitCode !== 0) {
    const createBranch = await execInSandbox(
      sandbox,
      handle,
      ["git", "checkout", "-b", workingBranch, ...(commit ? [commit] : [])],
      { cwd: handle.workspaceDir, signal },
    );
    if (createBranch.exitCode !== 0) {
      throw new Error(
        `Failed to checkout branch '${workingBranch}': ${createBranch.stderr.trim()}`,
      );
    }
  }

  const startRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
    cwd: handle.workspaceDir,
    signal,
  });

  return {
    cloneUrl: auth.url,
    baseBranch,
    workingBranch,
    baseSha,
    ...(startRes.exitCode === 0 ? { startSha: startRes.stdout.trim() } : {}),
    ...(mirrorPath ? { mirrorPath } : {}),
  };
}

/** Writes the tree that `PATCH_FILE` makes from `baseSha`, and returns its hash. */
export async function writePatchedTree(
  shell: ReturnType<typeof createWorkspaceShell>,
  baseSha: string,
): Promise<string> {
  await shell.run(["git", "read-tree", baseSha], { ownIndex: true });
  await shell.run(["git", "apply", "--cached", "--whitespace=nowarn", PATCH_FILE], {
    ownIndex: true,
  });
  return shell.run(["git", "write-tree"], { ownIndex: true });
}

/**
 * Puts a snapshot's changes back into a freshly cloned workspace, as uncommitted changes.
 *
 * The branch may have moved since the snapshot: this run or a teammate pushed to it, or it was
 * merged and deleted. So the saved workspace is rebuilt as a commit and merged into the branch,
 * rather than applied as a patch, which git rejects as a whole when any part is already there.
 */
async function restoreGitChanges(
  shell: ReturnType<typeof createWorkspaceShell>,
  git: NonNullable<WorkspaceSnapshotBundle["git"]>,
): Promise<void> {
  if (!git.baseSha) {
    await shell.run(["git", "apply", "--whitespace=nowarn", PATCH_FILE]);
    return;
  }

  const tree = await writePatchedTree(shell, git.baseSha);

  // The start commit is gone from the remote once its branch is merged and deleted.
  const startSha = git.startSha ?? git.headSha;
  const hasStart =
    startSha !== undefined &&
    (await shell.attempt(["git", "cat-file", "-e", `${startSha}^{commit}`])).exitCode === 0;
  const parent = hasStart ? startSha : git.baseSha;
  const saved = await shell.run([
    "git",
    ...SNAPSHOT_IDENTITY,
    "commit-tree",
    tree,
    "-p",
    parent,
    "-m",
    "Saved workspace",
  ]);

  const merge = ["git", ...SNAPSHOT_IDENTITY, "merge", "--quiet", "--squash", "--ff", saved];
  if ((await shell.attempt(merge)).exitCode !== 0) {
    // The newer commits conflict with the agent's work, so go back to where it left off.
    await shell.run(["git", "reset", "--quiet", "--hard", parent]);
    await shell.run(merge);
  }
  await shell.run(["git", "reset", "--quiet"]);
}

/**
 * Restores a snapshot into a freshly allocated workspace. Throws if the saved work can't be put
 * back, so an agent never starts without it. Returns the files the snapshot had left out, and
 * whether it had any session files.
 */
export async function restoreWorkspaceSnapshot(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  snapshotKey: string;
  /** Leaves out the agent's session files, for when no agent is going to run. */
  filesOnly?: boolean;
  /** Puts back only the agent's session files, when the workspace comes from another snapshot. */
  sessionOnly?: boolean;
  signal?: AbortSignal;
}): Promise<{ missingFiles: string[]; hasSession: boolean }> {
  const { artifacts, sandbox, handle, snapshotKey, signal } = params;
  const raw = await artifacts.get(snapshotKey);
  if (!raw) {
    throw new Error(
      `Couldn't restore the work from the last turn: snapshot '${snapshotKey}' no longer exists.`,
    );
  }

  const bundle = JSON.parse(new TextDecoder().decode(raw)) as
    | WorkspaceSnapshotBundle
    | { version: 1; files?: Record<string, string> };

  const putBase64Files = async (files: Record<string, string>) => {
    if (Object.keys(files).length === 0) return;
    await sandbox.putFiles(
      handle,
      Object.fromEntries(
        Object.entries(files).map(([path, b64]) => [path, new Uint8Array(Buffer.from(b64, "base64"))]),
      ),
    );
  };

  // Support legacy v1 CheckpointBundle transparently so BlueprintOrchestrator gate resumes work seamlessly
  if (bundle.version === 1) {
    const files = params.filesOnly || params.sessionOnly ? {} : (bundle.files ?? {});
    await putBase64Files(files);
    return { missingFiles: [], hasSession: Object.keys(files).length > 0 };
  }

  let missingFiles: string[] = [];
  if (bundle.git && !params.sessionOnly) {
    const { restorePatch, uncommittedDiff, untrackedFiles, unsavedFiles = [] } = bundle.git;
    const patch = new Uint8Array(
      restorePatch === undefined ? Buffer.from(uncommittedDiff) : Buffer.from(restorePatch, "base64"),
    );
    const shell = createWorkspaceShell(sandbox, handle, signal);

    if (patch.byteLength > 0) {
      try {
        await sandbox.putFiles(handle, { [PATCH_FILE]: patch });
        await restoreGitChanges(shell, bundle.git);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Couldn't restore the agent's changes from the last turn, so this one didn't start. They're still saved in '${snapshotKey}'. ${reason}`,
        );
      } finally {
        await shell.cleanUp();
      }
    }
    if (restorePatch === undefined) await putBase64Files(untrackedFiles);

    if (unsavedFiles.length > 0) {
      const tracked = new Set((await shell.attempt(["git", "ls-files", "-z"])).stdout.split("\0"));
      missingFiles = unsavedFiles.filter((path) => !tracked.has(path));
    }
  }

  // After the git changes: some sandboxes keep session files inside the workspace, where a merge
  // would refuse to overwrite them.
  const sessionFiles = params.filesOnly ? {} : (bundle.sessionFiles ?? {});
  await putBase64Files(sessionFiles);
  return { missingFiles, hasSession: Object.keys(sessionFiles).length > 0 };
}

/** Limit for new files in a snapshot, and for all the changes one run passes to another. */
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;
const MAX_SESSION_BYTES = 100 * 1024 * 1024;

/**
 * Writes a patch from `base` to the workspace as it is now, including the given new files. Built
 * from a copy of the index, so what the agent staged stays as it was. Read back as a file, because
 * command output is decoded as text and would corrupt contents that aren't UTF-8.
 *
 * Without a `base`, the agent made the repository itself and the next sandbox won't have it, so the
 * patch holds every file.
 */
async function captureRestorePatch(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  base: string | undefined;
  newFiles: string[];
}): Promise<Uint8Array> {
  const { sandbox, handle, newFiles } = params;
  const shell = createWorkspaceShell(sandbox, handle);
  try {
    const base = params.base ?? (await shell.run(["git", "hash-object", "-t", "tree", "/dev/null"]));
    const agentIndex = await shell.run(["git", "rev-parse", "--git-path", "index"]);
    // A repository without any added files has no index yet.
    // Git compares files with the index's own date to catch quick edits, so the copy keeps it.
    await shell.attempt(["cp", "-p", agentIndex, INDEX_FILE]);
    // With a path, Git 2.47 and later fail when nothing is tracked yet.
    await shell.run(["git", "add", "--update"], { ownIndex: true });
    if (newFiles.length > 0) {
      await sandbox.putFiles(handle, { [PATHS_FILE]: newFiles.map((p) => `${p}\0`).join("") });
      await shell.run(
        ["sh", "-c", `git update-index --add --remove -z --stdin < ${PATHS_FILE}`],
        { ownIndex: true },
      );
    }
    await shell.run(
      [
        "git",
        "diff",
        "--cached",
        "--binary",
        "--full-index",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--relative",
        `--output=${PATCH_FILE}`,
        base,
        "--",
        ".",
        ":(exclude).specfoundry-*",
      ],
      { ownIndex: true },
    );
    const patch = (await sandbox.getFiles(handle, [PATCH_FILE]))[PATCH_FILE];
    if (!patch) throw new Error("the sandbox didn't return the patch.");
    return patch;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Couldn't save the agent's changes: ${reason}`);
  } finally {
    await shell.cleanUp();
  }
}

/**
 * Reads the harness's session files. Returns none if they can't be read or are too large, because
 * the code changes matter more: the next reply starts a new conversation and says so.
 */
async function captureSessionFiles(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  paths: string[],
  redactor: SecretRedactor,
): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const files = await sandbox.getFiles(handle, paths).catch(() => ({}));

  const encoded: Record<string, string> = {};
  let totalBytes = 0;
  for (const [path, bytes] of Object.entries<Uint8Array>(files)) {
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_SESSION_BYTES) return {};
    const safe = redactor.redactBytes(bytes);
    if (safe) encoded[path] = Buffer.from(safe).toString("base64");
  }
  return encoded;
}

export async function captureWorkspaceSnapshot(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  runId: string;
  messageId: string;
  harnessType: string;
  harnessSessionId?: string;
  sessionStatePaths: string[];
  /** Removes the run's secrets from the session files, and finds the changed files that hold one. */
  redactor?: SecretRedactor;
  repoMeta?: HydrateRepoResult;
  maxSnapshotBytes?: number;
}): Promise<{
  snapshotKey: string;
  bundle: WorkspaceSnapshotBundle;
  gitOutcome?: RunGitOutcome;
}> {
  const {
    artifacts,
    sandbox,
    handle,
    runId,
    messageId,
    harnessType,
    harnessSessionId,
    sessionStatePaths,
    repoMeta,
  } = params;
  const redactor = params.redactor ?? new SecretRedactor();
  const maxBytes = params.maxSnapshotBytes ?? MAX_SNAPSHOT_BYTES;

  // 1. Capture harness session state files
  const sessionFiles = await captureSessionFiles(
    sandbox,
    handle,
    sessionStatePaths,
    redactor,
  );

  // 2. Capture git state if workspace is a git repository
  let gitSection: WorkspaceSnapshotBundle["git"] | undefined;
  let gitOutcome: RunGitOutcome | undefined;

  const isGitRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "--is-inside-work-tree"], {
    cwd: handle.workspaceDir,
  });

  if (isGitRes.exitCode === 0 && isGitRes.stdout.trim() === "true") {
    const [headRes, branchRes, diffRes, numstatRes, untrackedRes] = await Promise.all([
      execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], { cwd: handle.workspaceDir }),
      execInSandbox(sandbox, handle, ["git", "rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: handle.workspaceDir,
      }),
      execInSandbox(sandbox, handle, ["git", "diff", "HEAD"], { cwd: handle.workspaceDir }),
      execInSandbox(sandbox, handle, ["git", "diff", "--numstat", "HEAD"], {
        cwd: handle.workspaceDir,
      }),
      execInSandbox(sandbox, handle, ["git", "ls-files", "-z", "--others", "--exclude-standard"], {
        cwd: handle.workspaceDir,
      }),
    ]);

    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : undefined;
    const workingBranch =
      branchRes.exitCode === 0 && branchRes.stdout.trim()
        ? branchRes.stdout.trim()
        : repoMeta?.workingBranch ?? "HEAD";
    const uncommittedDiff = diffRes.exitCode === 0 ? diffRes.stdout : "";
    const stats = parseNumstat(numstatRes.exitCode === 0 ? numstatRes.stdout : "");

    const untrackedPaths = untrackedRes.exitCode === 0
      ? untrackedRes.stdout
          .split("\0")
          .filter((s) => s.length > 0 && !s.startsWith(".specfoundry-"))
      : [];

    const untrackedFiles: Record<string, string> = {};
    // Git lists a nested repository as one path that ends in a slash.
    const unsavedFiles = untrackedPaths.filter((p) => p.endsWith("/"));
    if (untrackedPaths.length > 0) {
      const extractedUntracked = await sandbox.getFiles(handle, untrackedPaths);
      let usedBytes = Buffer.byteLength(uncommittedDiff, "utf8");
      for (const [p, bytes] of Object.entries(extractedUntracked)) {
        if (usedBytes + bytes.byteLength > maxBytes) {
          unsavedFiles.push(p);
          continue;
        }
        usedBytes += bytes.byteLength;
        untrackedFiles[p] = Buffer.from(bytes).toString("base64");
      }
      stats.filesChanged += Object.keys(untrackedFiles).length;
    }

    // Diff against where the branch forked from the base, not the base's latest commit: main can
    // move on between turns, and its new work would otherwise show up here as removed.
    let baseSha = repoMeta?.baseSha;
    if (baseSha) {
      const forkRes = await execInSandbox(sandbox, handle, ["git", "merge-base", baseSha, "HEAD"], {
        cwd: handle.workspaceDir,
      });
      if (forkRes.exitCode === 0) baseSha = forkRes.stdout.trim();
    }

    // Also include committed changes relative to baseSha if commits were made during the run
    let diffAgainstBase = uncommittedDiff;
    let outcomeStats = stats;
    if (baseSha && headSha && baseSha !== headSha) {
      const [baseDiff, baseNumstat] = await Promise.all([
        execInSandbox(sandbox, handle, ["git", "diff", baseSha], {
          cwd: handle.workspaceDir,
        }),
        execInSandbox(sandbox, handle, ["git", "diff", "--numstat", baseSha], {
          cwd: handle.workspaceDir,
        }),
      ]);
      if (baseDiff.exitCode === 0) diffAgainstBase = baseDiff.stdout;
      if (baseNumstat.exitCode === 0) {
        const parsed = parseNumstat(baseNumstat.stdout);
        outcomeStats = {
          filesChanged: parsed.filesChanged + Object.keys(untrackedFiles).length,
          insertions: parsed.insertions,
          deletions: parsed.deletions,
        };
      }
    }

    const unsaved = new Set(unsavedFiles);
    const restorePatch = await captureRestorePatch({
      sandbox,
      handle,
      base: baseSha,
      newFiles: untrackedPaths.filter((p) => !unsaved.has(p)),
    });

    const secretFiles = await findSecretFiles({
      patch: restorePatch,
      redactor,
      readFiles: (paths) => sandbox.getFiles(handle, paths),
    });

    let startSha = repoMeta?.startSha;
    if (startSha) {
      const sharedRes = await execInSandbox(
        sandbox,
        handle,
        ["git", "merge-base", startSha, "HEAD"],
        { cwd: handle.workspaceDir },
      );
      if (sharedRes.exitCode === 0) startSha = sharedRes.stdout.trim();
    }

    gitSection = {
      baseBranch: repoMeta?.baseBranch ?? "main",
      workingBranch,
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha } : {}),
      ...(startSha ? { startSha } : {}),
      uncommittedDiff: diffAgainstBase,
      untrackedFiles,
      restorePatch: Buffer.from(restorePatch).toString("base64"),
      ...(unsavedFiles.length > 0 ? { unsavedFiles } : {}),
      ...(secretFiles.length > 0 ? { secretFiles } : {}),
      stats: outcomeStats,
    };

    gitOutcome = {
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha } : {}),
      branchName: workingBranch,
      filesChanged: outcomeStats.filesChanged,
      insertions: outcomeStats.insertions,
      deletions: outcomeStats.deletions,
      pushed: false,
    };
  }

  const bundle: WorkspaceSnapshotBundle = {
    version: 2,
    runId,
    messageId,
    capturedAt: new Date().toISOString(),
    harnessType,
    ...(harnessSessionId ? { harnessSessionId } : {}),
    ...(gitSection ? { git: gitSection } : {}),
    sessionFiles,
  };

  const snapshotKey = `snapshots/${runId}/${messageId}.json`;
  await artifacts.put(
    snapshotKey,
    new TextEncoder().encode(JSON.stringify(bundle)),
    { contentType: "application/json" },
  );

  return { snapshotKey, bundle, gitOutcome };
}

/**
 * Earlier versions staged the agent's setup in the workspace, so their snapshots bring it back.
 * `git clean` only removes untracked files, so it leaves anything the repository has there.
 */
export async function removeLegacyStagedFiles(
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  signal?: AbortSignal,
): Promise<void> {
  await execInSandbox(
    sandbox,
    handle,
    ["git", "clean", "-fdxq", "--", ".sandbox-root", ".specfoundry-mock"],
    { cwd: handle.workspaceDir, signal },
  );
}

/**
 * Commits any dirty changes, pushes the working branch, and opens or updates a pull request via the configured `CodeForgeAdapter`.
 */
export async function pushBranchAndOpenPr(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  runId: string;
  title: string;
  /** How the pull request's text starts. Defaults to a sentence that names the run. */
  intro?: string;
  summary: string;
  /** Sections for the end of the text. */
  notes?: string[];
  repoSpec: RunRepoSpec;
  repoMeta: HydrateRepoResult;
  gitOutcome: RunGitOutcome;
  codeForge?: CodeForgeAdapter;
  secretScope: SecretScope;
  /** For the repository's commit hooks: what the agent had. Never the forge's token. */
  commitEnv?: Record<string, string>;
  /** Called once there is something to push, before anything reaches the forge. */
  onBeforePush?: () => Promise<void>;
}): Promise<RunGitOutcome> {
  const {
    sandbox,
    handle,
    runId,
    title,
    summary,
    repoSpec,
    repoMeta,
    gitOutcome,
    codeForge,
    secretScope,
  } = params;

  const statusRes = await execInSandbox(sandbox, handle, ["git", "status", "--porcelain"], {
    cwd: handle.workspaceDir,
  });
  const dirtyLines = statusRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.includes(".specfoundry-"));

  // An earlier push that failed halfway may have added a commit since `gitOutcome` was saved.
  const headRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
    cwd: handle.workspaceDir,
  });
  let headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : gitOutcome.headSha;
  if (dirtyLines.length > 0) {
    await execInSandbox(
      sandbox,
      handle,
      ["git", "add", "-A", "--", ".", ":!.specfoundry-*"],
      { cwd: handle.workspaceDir },
    );
    const commitRes = await execInSandbox(
      sandbox,
      handle,
      [
        "git",
        "-c",
        "user.name=DeepFactory Agent",
        "-c",
        "user.email=agent@deepfactory.local",
        "commit",
        "-m",
        title || `DeepFactory cloud agent run ${runId}`,
      ],
      { cwd: handle.workspaceDir, env: params.commitEnv },
    );
    if (commitRes.exitCode === 0) {
      const shaRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
        cwd: handle.workspaceDir,
      });
      if (shaRes.exitCode === 0) headSha = shaRes.stdout.trim();
    }
  }

  if (!headSha || headSha === repoMeta.baseSha) return gitOutcome;
  if (repoMeta.baseSha) {
    // The base branch has all of it once an earlier pull request was merged.
    const merged = await execInSandbox(
      sandbox,
      handle,
      ["git", "merge-base", "--is-ancestor", headSha, repoMeta.baseSha],
      { cwd: handle.workspaceDir },
    );
    if (merged.exitCode === 0) return gitOutcome;
  }

  const auth = await resolveGitAuth(codeForge, repoMeta.cloneUrl, secretScope);
  if (auth.isForgeHost) {
    const base = repoMeta.remoteBaseSha ?? repoMeta.baseSha;
    const commits = await exportCommits(sandbox, handle, base);
    await params.onBeforePush?.();
    headSha = await pushFromServer(auth, commits, repoMeta.workingBranch);
  } else {
    // There's no token to protect, and the server shouldn't connect to just any address.
    await params.onBeforePush?.();
    const pushRes = await execInSandbox(
      sandbox,
      handle,
      ["git", "push", auth.url, `HEAD:refs/heads/${repoMeta.workingBranch}`],
      { cwd: handle.workspaceDir },
    );
    if (pushRes.exitCode !== 0) {
      throw new Error(`git push failed: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`);
    }
  }

  let prUrl: string | undefined;
  let prNumber: number | undefined;
  if (codeForge && repoSpec.owner && repoSpec.name) {
    const pr = await codeForge.createOrUpdatePullRequest(
      {
        owner: repoSpec.owner,
        repo: repoSpec.name,
        headBranch: repoMeta.workingBranch,
        baseBranch: repoMeta.baseBranch,
        title: title || `DeepFactory run ${runId}`,
        body: [
          params.intro ?? `Automated changes from DeepFactory Cloud Agent Run \`${runId}\`.`,
          ...(summary ? [`### Summary\n\n${summary}`] : []),
          ...(params.notes ?? []),
        ].join("\n\n"),
        draft: repoSpec.prDraft ?? true,
      },
      secretScope,
    );
    prUrl = pr.url;
    prNumber = pr.number;
  }

  return {
    ...gitOutcome,
    headSha,
    pushed: true,
    ...(prUrl ? { prUrl } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
  };
}
