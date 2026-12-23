import type {
  ArtifactStore,
  CodeForgeAdapter,
  RunGitOutcome,
  RunRepoSpec,
  SandboxHandle,
  SandboxProvider,
  SecretScope,
} from "@specfoundry/protocol";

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
    uncommittedDiff: string;
    untrackedFiles: Record<string, string>;
    stats: {
      filesChanged: number;
      insertions: number;
      deletions: number;
    };
  };
  /** Base64-encoded harness session state files. */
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

function buildGitAuthArgs(headers: Record<string, string>): string[] {
  const args: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    args.push("-c", `http.extraHeader=${k}: ${v}`);
  }
  return args;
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

export interface HydrateRepoResult {
  baseBranch: string;
  workingBranch: string;
  baseSha?: string;
  /** Host mirror path used via `--reference-if-able` when accelerated by `RepoCacheAdapter`. */
  mirrorPath?: string;
}

/**
 * Clones the configured repository into `handle.workspaceDir` and checks out a dedicated
 * working branch (`specfoundry/<runId>` by default). Auth headers are passed ephemerally
 * via `-c http.extraHeader=...` and never persisted into `.git/config`.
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

  const baseBranch = repoSpec.baseBranch?.trim() || "main";
  const workingBranch =
    repoSpec.workingBranch?.trim() ||
    `specfoundry/${runId.replace(/[^a-zA-Z0-9._-]/g, "-")}`;

  const authHeaders = codeForge ? await codeForge.resolveGitAuthHeaders(secretScope) : {};
  const authArgs = buildGitAuthArgs(authHeaders);

  // Only pass host-filesystem --reference-if-able mirrors to local sandboxes;
  // remote/containerized sandboxes (e.g. Docker without bind mounts, Azure ACA) clone directly.
  let mirrorPath: string | undefined;
  if (repoCache && sandbox.id === "local") {
    try {
      mirrorPath = await repoCache.ensureMirror(cloneUrl, authHeaders);
    } catch {
      mirrorPath = undefined;
    }
  }

  const runCloneAttempt = async (refPath?: string): Promise<SandboxCmdResult> => {
    const refArgs = refPath ? ["--reference-if-able", refPath] : [];
    const branchArgs = [
      "git",
      ...authArgs,
      "clone",
      ...refArgs,
      "--branch",
      baseBranch,
      cloneUrl,
      ".",
    ];
    let res = await execInSandbox(sandbox, handle, branchArgs, {
      cwd: handle.workspaceDir,
      signal,
    });

    if (res.exitCode !== 0) {
      // Fallback to repository default branch if explicit baseBranch wasn't found
      const defaultBranchArgs = ["git", ...authArgs, "clone", ...refArgs, cloneUrl, "."];
      res = await execInSandbox(sandbox, handle, defaultBranchArgs, {
        cwd: handle.workspaceDir,
        signal,
      });
    }
    return res;
  };

  let cloneRes = await runCloneAttempt(mirrorPath);
  if (cloneRes.exitCode !== 0 && mirrorPath) {
    // Fall back cleanly to direct git clone if mirror-assisted clone fails
    mirrorPath = undefined;
    cloneRes = await runCloneAttempt(undefined);
  }

  if (cloneRes.exitCode !== 0) {
    throw new Error(
      `Failed to clone repository '${cloneUrl}': ${cloneRes.stderr.trim() || cloneRes.stdout.trim()}`,
    );
  }

  const shaRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
    cwd: handle.workspaceDir,
    signal,
  });
  const baseSha = shaRes.exitCode === 0 ? shaRes.stdout.trim() : undefined;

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
      ["git", "checkout", "-b", workingBranch],
      { cwd: handle.workspaceDir, signal },
    );
    if (createBranch.exitCode !== 0) {
      throw new Error(
        `Failed to checkout branch '${workingBranch}': ${createBranch.stderr.trim()}`,
      );
    }
  }

  return { baseBranch, workingBranch, baseSha, ...(mirrorPath ? { mirrorPath } : {}) };
}

export async function restoreWorkspaceSnapshot(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  snapshotKey: string;
  signal?: AbortSignal;
}): Promise<WorkspaceSnapshotBundle | null> {
  const { artifacts, sandbox, handle, snapshotKey, signal } = params;
  const raw = await artifacts.get(snapshotKey);
  if (!raw) return null;

  const parsed = JSON.parse(new TextDecoder().decode(raw)) as
    | WorkspaceSnapshotBundle
    | { version: 1; files?: Record<string, string> };

  // Support legacy v1 CheckpointBundle transparently so BlueprintOrchestrator gate resumes work seamlessly
  if (parsed.version === 1) {
    const filesToPut: Record<string, Uint8Array> = {};
    for (const [path, b64] of Object.entries(parsed.files ?? {})) {
      filesToPut[path] = new Uint8Array(Buffer.from(b64, "base64"));
    }
    if (Object.keys(filesToPut).length > 0) {
      await sandbox.putFiles(handle, filesToPut);
    }
    return null;
  }

  const bundle = parsed;

  // 1. Restore harness session files & untracked workspace files
  const filesToPut: Record<string, Uint8Array> = {};
  for (const [path, b64] of Object.entries(bundle.sessionFiles ?? {})) {
    filesToPut[path] = new Uint8Array(Buffer.from(b64, "base64"));
  }
  for (const [path, b64] of Object.entries(bundle.git?.untrackedFiles ?? {})) {
    filesToPut[path] = new Uint8Array(Buffer.from(b64, "base64"));
  }
  if (Object.keys(filesToPut).length > 0) {
    await sandbox.putFiles(handle, filesToPut);
  }

  // 2. Apply uncommitted tracked git diff if present
  if (bundle.git?.uncommittedDiff && bundle.git.uncommittedDiff.trim().length > 0) {
    const patchPath = ".specfoundry-restore.patch";
    await sandbox.putFiles(handle, { [patchPath]: bundle.git.uncommittedDiff });
    await execInSandbox(
      sandbox,
      handle,
      ["git", "apply", "--whitespace=nowarn", patchPath],
      { cwd: handle.workspaceDir, signal },
    );
    await execInSandbox(sandbox, handle, ["rm", "-f", patchPath], {
      cwd: handle.workspaceDir,
      signal,
    });
  }

  return bundle;
}

const DEFAULT_MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024; // 25 MiB

export async function captureWorkspaceSnapshot(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  runId: string;
  messageId: string;
  harnessType: string;
  harnessSessionId?: string;
  sessionStatePaths: string[];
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
  const maxBytes = params.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;

  // 1. Capture harness session state files
  const extractedSession =
    sessionStatePaths.length > 0 ? await sandbox.getFiles(handle, sessionStatePaths) : {};
  const sessionFiles: Record<string, string> = {};
  for (const [p, bytes] of Object.entries(extractedSession)) {
    sessionFiles[p] = Buffer.from(bytes).toString("base64");
  }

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
      execInSandbox(sandbox, handle, ["git", "ls-files", "--others", "--exclude-standard"], {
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
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && !s.startsWith(".specfoundry-"))
      : [];

    const untrackedFiles: Record<string, string> = {};
    if (untrackedPaths.length > 0) {
      const extractedUntracked = await sandbox.getFiles(handle, untrackedPaths);
      let usedBytes = Buffer.byteLength(uncommittedDiff, "utf8");
      for (const [p, bytes] of Object.entries(extractedUntracked)) {
        if (usedBytes + bytes.byteLength > maxBytes) continue;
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

    gitSection = {
      baseBranch: repoMeta?.baseBranch ?? "main",
      workingBranch,
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha } : {}),
      uncommittedDiff: diffAgainstBase,
      untrackedFiles,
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
 * Commits any dirty changes, pushes the working branch with ephemeral git credentials,
 * and opens or updates a pull request via the configured `CodeForgeAdapter`.
 */
export async function pushBranchAndOpenPr(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  runId: string;
  title: string;
  summary: string;
  repoSpec: RunRepoSpec;
  repoMeta: HydrateRepoResult;
  gitOutcome: RunGitOutcome;
  codeForge?: CodeForgeAdapter;
  secretScope: SecretScope;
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

  let headSha = gitOutcome.headSha;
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
        "user.name=SpecFoundry Agent",
        "-c",
        "user.email=agent@specfoundry.local",
        "commit",
        "-m",
        title || `SpecFoundry cloud agent run ${runId}`,
      ],
      { cwd: handle.workspaceDir },
    );
    if (commitRes.exitCode === 0) {
      const shaRes = await execInSandbox(sandbox, handle, ["git", "rev-parse", "HEAD"], {
        cwd: handle.workspaceDir,
      });
      if (shaRes.exitCode === 0) headSha = shaRes.stdout.trim();
    }
  }

  // Nothing new to push if head equals baseSha
  if (!headSha || headSha === repoMeta.baseSha) {
    return gitOutcome;
  }

  const authHeaders = codeForge ? await codeForge.resolveGitAuthHeaders(secretScope) : {};
  const authArgs = buildGitAuthArgs(authHeaders);

  const pushRes = await execInSandbox(
    sandbox,
    handle,
    ["git", ...authArgs, "push", "-u", "origin", `HEAD:refs/heads/${repoMeta.workingBranch}`],
    { cwd: handle.workspaceDir },
  );

  if (pushRes.exitCode !== 0) {
    throw new Error(`git push failed: ${pushRes.stderr.trim() || pushRes.stdout.trim()}`);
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
        title: title || `SpecFoundry run ${runId}`,
        body: [
          `Automated changes from SpecFoundry Cloud Agent Run \`${runId}\`.`,
          "",
          summary ? `### Summary\n\n${summary}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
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
