import type { ArtifactStore, SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";
import { isSubmoduleChange, splitPatch, type PatchFile } from "./git-patch.ts";
import {
  createWorkspaceShell,
  importSnapshotCommitBundle,
  INDEX_FILE,
  MAX_SNAPSHOT_BYTES,
  PATCH_FILE,
  SNAPSHOT_IDENTITY,
  writePatchedTree,
  type HydrateRepoResult,
  type WorkspaceSnapshotBundle,
} from "./workspace-snapshot.ts";
import { mergeTrees, PARENT_LABEL, type MergeConflict, type MovedChanges } from "./workspace-merge.ts";

const MAX_DIFF_CHARS = 30_000;
const MAX_LISTED_FILES = 500;

export interface Handoff {
  files: PatchFile[];
  /** Files that changed but aren't handed over: they hold a secret, were too large to save, or are a submodule. */
  leftOut: string[];
  /** v3 snapshot commits after baseSha, when they may be handed to the other run. */
  commitBundleKey?: string;
  headSha?: string;
  /** Uncommitted changes relative to headSha, when the commit bundle may be imported. */
  worktreeFiles?: PatchFile[];
}

export interface ChildChanges {
  files: Array<Omit<PatchFile, "patch">>;
  /** Set when there are more files than are listed. */
  totalFiles?: number;
  leftOut: string[];
  diff: string;
  /** Pass it as `offset` to read the rest of the diff. */
  nextOffset?: number;
}

export interface ApplyResult {
  applied: boolean;
  files: string[];
  conflicts: MergeConflict[];
  /** Changes that went to another file, because the other side had renamed theirs. */
  moved?: MovedChanges[];
  reason?: string;
}

/**
 * Reads what one run may hand to another from a snapshot. Returns null if it isn't a git snapshot.
 * Files with a secret stay out, except between stages of one task, which also share them when they
 * take turns.
 */
export async function readHandoff(
  artifacts: ArtifactStore,
  snapshotKey: string,
  { isSameTask = false }: { isSameTask?: boolean } = {},
): Promise<(Handoff & { baseSha?: string }) | null> {
  const raw = await artifacts.get(snapshotKey);
  if (!raw) throw new Error(`Snapshot '${snapshotKey}' no longer exists.`);
  const { git } = JSON.parse(new TextDecoder().decode(raw)) as WorkspaceSnapshotBundle;
  if (!git || git.restorePatch === undefined) return null;

  const secretFiles = new Set(isSameTask ? [] : git.secretFiles);
  const changes = splitPatch(Buffer.from(git.restorePatch, "base64")).filter(
    (f) => !secretFiles.has(f.path),
  );
  const submodules = changes.filter(isSubmoduleChange);
  const canHandCommits = Boolean(
    git.commitBundleKey &&
      git.headSha &&
      git.baseSha &&
      git.headSha !== git.baseSha &&
      (isSameTask || secretFiles.size === 0),
  );
  let worktreeFiles: PatchFile[] | undefined;
  if (canHandCommits) {
    const worktree =
      git.worktreePatch !== undefined
        ? splitPatch(Buffer.from(git.worktreePatch, "base64")).filter(
            (f) => !secretFiles.has(f.path),
          )
        : [];
    worktreeFiles = worktree.filter((f) => !isSubmoduleChange(f));
  }
  return {
    files: changes.filter((f) => !submodules.includes(f)),
    leftOut: [...secretFiles, ...(git.unsavedFiles ?? []), ...submodules.map((f) => f.path)],
    ...(git.baseSha ? { baseSha: git.baseSha } : {}),
    ...(canHandCommits
      ? {
          commitBundleKey: git.commitBundleKey!,
          headSha: git.headSha!,
          worktreeFiles: worktreeFiles ?? [],
        }
      : {}),
  };
}

function joinPatch(
  files: PatchFile[],
  { isSameTask = false, maxBytes = MAX_SNAPSHOT_BYTES }: { isSameTask?: boolean; maxBytes?: number } = {},
): Buffer {
  const patch = Buffer.concat(files.map((f) => f.patch));
  if (isSameTask || patch.byteLength <= maxBytes) return patch;
  const largest = [...files]
    .sort((a, b) => b.patch.byteLength - a.patch.byteLength)
    .slice(0, 5)
    .map((f) => f.path);
  const maxMib = maxBytes / 1024 / 1024;
  throw new Error(
    `The changes are over the ${maxMib} MiB limit for passing files between runs. Largest: ${largest.join(", ")}.`,
  );
}

/** Fails if the parent's files are too large to hand over, so that the spawn fails and not the child. */
export function assertHandoffFits(handoff: Handoff, opts?: { maxBytes?: number }): void {
  joinPatch(handoff.files, opts);
}

/**
 * Rebuilds the commit a child starts from. There's more than one snapshot when the parent had
 * finished and was itself a child: each is based on the commit made from the one before it. Hashes
 * depend only on the snapshots, so a child that gets a reply finds the same commit in its new sandbox.
 */
async function buildStartCommits(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  snapshotKeys: string[];
  isSameTask?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<{ commit: string; remoteBaseSha: string; leftOut: string[]; warnings: string[] }> {
  const { artifacts, snapshotKeys, ...target } = params;
  let commit: string | undefined;
  let remoteBaseSha: string | undefined;
  let leftOut: string[] = [];
  const warnings: string[] = [];
  for (const key of snapshotKeys) {
    const start = await readHandoff(artifacts, key, target);
    if (!start) throw new Error("the snapshot has no files in it.");
    if (start.commitBundleKey && start.headSha && start.baseSha) {
      try {
        await importSnapshotCommitBundle({
          artifacts,
          sandbox: target.sandbox,
          handle: target.handle,
          commitBundleKey: start.commitBundleKey,
          headSha: start.headSha,
          ...(target.signal ? { signal: target.signal } : {}),
        });
        commit =
          (start.worktreeFiles?.length ?? 0) > 0
            ? await buildStartCommitFromFiles({
                sandbox: target.sandbox,
                handle: target.handle,
                baseSha: start.headSha,
                files: start.worktreeFiles!,
                ...(target.isSameTask ? { isSameTask: target.isSameTask } : {}),
                ...(target.maxBytes !== undefined ? { maxBytes: target.maxBytes } : {}),
                ...(target.signal ? { signal: target.signal } : {}),
              })
            : start.headSha;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push(
          `The saved commits couldn't be imported as commits (${reason}); the files were handed over as a patch instead.`,
        );
        commit = await buildStartCommit({ ...target, start });
      }
    } else {
      commit = await buildStartCommit({ ...target, start });
    }
    remoteBaseSha ??= start.baseSha;
    leftOut = [...leftOut, ...start.leftOut];
  }
  if (!commit || !remoteBaseSha) throw new Error("there is no snapshot.");
  return { commit, remoteBaseSha, leftOut, warnings };
}

async function buildStartCommitFromFiles(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  baseSha: string;
  files: PatchFile[];
  isSameTask?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const { sandbox, handle, baseSha, files, signal } = params;
  if (files.length === 0) return baseSha;
  const shell = createWorkspaceShell(sandbox, handle, signal);
  try {
    await sandbox.putFiles(handle, { [PATCH_FILE]: joinPatch(files, params) });
    const tree = await writePatchedTree(shell, baseSha);
    const date = "2000-01-01T00:00:00Z";
    return await shell.run(
      ["git", ...SNAPSHOT_IDENTITY, "commit-tree", tree, "-p", baseSha, "-m", "Files from the parent run"],
      { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
    );
  } finally {
    await shell.cleanUp();
  }
}

async function buildStartCommit(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  start: Handoff & { baseSha?: string };
  isSameTask?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const { start } = params;
  if (!start.baseSha) throw new Error("the snapshot doesn't say which commit it's based on.");
  return buildStartCommitFromFiles({
    sandbox: params.sandbox,
    handle: params.handle,
    baseSha: start.baseSha,
    files: start.files,
    ...(params.isSameTask ? { isSameTask: params.isSameTask } : {}),
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
  });
}

/**
 * Puts another run's files in a freshly cloned workspace, as the commit its branch starts from: the
 * parent's for a child run, or those of the stage before for stages that run at the same time. The
 * run's own changes are then whatever differs from that commit.
 */
export async function startFromSnapshots(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  snapshotKeys: string[];
  repoMeta: HydrateRepoResult;
  isSameTask: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
}): Promise<{ repoMeta: HydrateRepoResult; leftOut: string[]; warnings: string[] }> {
  const { repoMeta, ...source } = params;
  const { sandbox, handle, signal } = source;
  try {
    const { commit, remoteBaseSha, leftOut, warnings } = await buildStartCommits(source);
    await createWorkspaceShell(sandbox, handle, signal).run([
      "git",
      "checkout",
      "--quiet",
      "--force",
      "-B",
      repoMeta.workingBranch,
      commit,
    ]);
    return {
      repoMeta: { ...repoMeta, baseSha: commit, startSha: commit, remoteBaseSha },
      leftOut,
      warnings,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const owner = source.isSameTask ? "the earlier stage's" : "its parent's";
    throw new Error(`Couldn't give this run ${owner} files, so it didn't start: ${reason}`);
  }
}

/** Describes a child's changes for its parent, one page of the diff at a time. */
export function describeChanges(
  handoff: Handoff,
  opts: { path?: string; offset?: number } = {},
): ChildChanges {
  const files = opts.path ? handoff.files.filter((f) => f.path === opts.path) : handoff.files;
  if (opts.path && files.length === 0) {
    throw new Error(`The child didn't change '${opts.path}'.`);
  }
  const full = files
    .map((f) =>
      f.binary ? `Binary file ${f.path} (${f.change})\n` : new TextDecoder().decode(f.patch),
    )
    .join("");
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const end = offset + MAX_DIFF_CHARS;
  return {
    files: files.slice(0, MAX_LISTED_FILES).map(({ patch: _, ...file }) => file),
    ...(files.length > MAX_LISTED_FILES ? { totalFiles: files.length } : {}),
    leftOut: handoff.leftOut,
    diff: full.slice(offset, end),
    ...(end < full.length ? { nextOffset: end } : {}),
  };
}

type MergeOutcome =
  | { problem?: undefined; conflicts: MergeConflict[]; moved: MovedChanges[] }
  | {
      /** Nothing changed in the workspace, because of this. */
      problem: "conflicts" | "old-git" | "no-base" | "not-writable";
      detail: string;
      conflicts: MergeConflict[];
      moved: MovedChanges[];
    };

/**
 * Imports a child's saved commits into the parent's repository as real commits, preserving
 * messages and DCO trailers. Fast-forwards when the parent is at or behind the child's base,
 * cherry-picks in order when it has diverged, and returns false without leaving partial state
 * when the commits can't be applied cleanly.
 */
async function tryApplyCommitBundle(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  changes: Handoff & { baseSha?: string };
}): Promise<boolean> {
  const { artifacts, sandbox, handle, changes } = params;
  if (!changes.commitBundleKey || !changes.headSha || !changes.baseSha) return false;
  const baseSha = changes.baseSha;
  const childHead = changes.headSha;
  const shell = createWorkspaceShell(sandbox, handle);
  try {
    const inside = await shell.attempt(["git", "rev-parse", "--is-inside-work-tree"]);
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") return false;
    const savedHeadRes = await shell.attempt(["git", "rev-parse", "--verify", "HEAD"]);
    if (savedHeadRes.exitCode !== 0) return false;
    const parentHead = savedHeadRes.stdout.trim();
    const hasBase = await shell.attempt(["git", "cat-file", "-e", `${baseSha}^{commit}`]);
    if (hasBase.exitCode !== 0) return false;
    await importSnapshotCommitBundle({
      artifacts,
      sandbox,
      handle,
      commitBundleKey: changes.commitBundleKey,
      headSha: childHead,
    });
    const baseIsAncestor = await shell.attempt([
      "git",
      "merge-base",
      "--is-ancestor",
      baseSha,
      childHead,
    ]);
    if (baseIsAncestor.exitCode !== 0) return false;

    // Already applied, or the parent's branch contains the child's commits.
    const alreadyContains = await shell.attempt([
      "git",
      "merge-base",
      "--is-ancestor",
      childHead,
      parentHead,
    ]);
    if (alreadyContains.exitCode === 0) return true;

    const parentIsAncestor = await shell.attempt([
      "git",
      "merge-base",
      "--is-ancestor",
      parentHead,
      childHead,
    ]);
    if (parentIsAncestor.exitCode === 0) {
      const ff = await shell.attempt(["git", "merge", "--ff-only", "--quiet", childHead]);
      return ff.exitCode === 0;
    }

    const list = await shell.attempt([
      "git",
      "rev-list",
      "--reverse",
      `${baseSha}..${childHead}`,
    ]);
    if (list.exitCode !== 0) return false;
    const commits = list.stdout.trim().split(/\s+/).filter(Boolean);
    if (commits.length === 0) return false;
    const picked = await shell.attempt(["git", ...SNAPSHOT_IDENTITY, "cherry-pick", ...commits]);
    if (picked.exitCode === 0) return true;
    // Only abort when git actually started a pick; a refusal caused by local staged changes leaves
    // those staged files untouched for the existing patch path.
    const nowHead = await shell.attempt(["git", "rev-parse", "--verify", "HEAD"]);
    const inProgress = await shell.attempt(["git", "rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]);
    if (
      (nowHead.exitCode === 0 && nowHead.stdout.trim() !== parentHead) ||
      inProgress.exitCode === 0
    ) {
      await shell.attempt(["git", "cherry-pick", "--abort"]);
    }
    return false;
  } catch {
    return false;
  } finally {
    await shell.cleanUp();
  }
}

/**
 * Merges another run's changes into a workspace, as uncommitted changes. What is staged there stays
 * as it was. If anything conflicts, nothing changes unless `allowConflicts` is set. Then the
 * workspace gets both versions of everything that conflicts.
 */
export async function mergeChanges(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  changes: Handoff & { baseSha?: string };
  /** What that run started from. Merging needs the files these hold. */
  startSnapshotKeys: string[];
  /** Names that run in conflict markers and file names. */
  label: string;
  /** Names the two sides in a sentence. */
  who: { ours: string; theirs: string };
  allowConflicts?: boolean;
  isSameTask?: boolean;
  maxBytes?: number;
}): Promise<MergeOutcome> {
  const { artifacts, sandbox, handle, changes, startSnapshotKeys, label, who, isSameTask, maxBytes } = params;

  // The workspace can be in a new sandbox, whose repository may lack those files.
  await buildStartCommits({
    artifacts,
    sandbox,
    handle,
    snapshotKeys: startSnapshotKeys,
    isSameTask,
    maxBytes,
  }).catch(() => {});

  let effective = changes;
  if (changes.commitBundleKey && changes.headSha && changes.baseSha) {
    const applied = await tryApplyCommitBundle({ artifacts, sandbox, handle, changes });
    if (applied) {
      const worktreeFiles = changes.worktreeFiles ?? [];
      if (worktreeFiles.length === 0) return { conflicts: [], moved: [] };
      effective = { ...changes, baseSha: changes.headSha, files: worktreeFiles };
    }
  }
  const patch = joinPatch(effective.files, params);

  const shell = createWorkspaceShell(sandbox, handle);
  /** Puts the workspace as it is now in the shell's own index. */
  const stageWorkspace = async () => {
    const ownIndex = await shell.run(["git", "rev-parse", "--git-path", "index"]);
    // Git compares files with the index's own date to catch quick edits, so the copy keeps it.
    await shell.attempt(["cp", "-p", ownIndex, INDEX_FILE]);
    await shell.run(["git", "add", "--all", "--", ".", ":(exclude).specfoundry-*"], { ownIndex: true });
  };
  /** All or nothing. Returns what git has against it, if anything. */
  const applyPatch = async () => {
    const res = await shell.attempt(["git", "apply", "--index", "--whitespace=nowarn", PATCH_FILE], {
      ownIndex: true,
    });
    if (res.exitCode === 0) return undefined;
    const errors = res.stderr.split("\n").filter((line) => line.startsWith("error:"));
    return errors.map((line) => line.slice("error:".length).trim()).join("; ") || res.stderr.trim();
  };

  try {
    await sandbox.putFiles(handle, { [PATCH_FILE]: patch });
    await stageWorkspace();
    const base = effective.baseSha;
    const hasBase =
      base !== undefined &&
      (await shell.attempt(["git", "cat-file", "-e", `${base}^{commit}`])).exitCode === 0;
    const ownTree = await shell.run(["git", "write-tree"], { ownIndex: true });
    const merge = hasBase
      ? await mergeTrees(shell, base, [
          { tree: ownTree, label: PARENT_LABEL, who: who.ours },
          { tree: await writePatchedTree(shell, base), label, who: who.theirs },
        ])
      : undefined;

    if (!merge) {
      await stageWorkspace();
      const detail = await applyPatch();
      if (!detail) return { conflicts: [], moved: [] };
      return { problem: hasBase ? "old-git" : "no-base", detail, conflicts: [], moved: [] };
    }
    const { conflicts, moved } = merge;
    if (conflicts.length > 0 && !params.allowConflicts) {
      return { problem: "conflicts", detail: "", conflicts, moved };
    }

    if (ownTree !== merge.tree) {
      await shell.run([
        "git",
        "diff",
        "--binary",
        "--full-index",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        `--output=${PATCH_FILE}`,
        ownTree,
        merge.tree,
      ]);
      await stageWorkspace();
      const detail = await applyPatch();
      if (detail) return { problem: "not-writable", detail, conflicts: [], moved: [] };
    }
    return { conflicts, moved };
  } finally {
    await shell.cleanUp();
  }
}

/** Merges a child's changes into its parent's workspace, and tells the parent how it went. */
export async function applyChildChanges(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  childRunId: string;
  changes: Handoff & { baseSha?: string };
  startSnapshotKeys: string[];
  allowConflicts?: boolean;
  maxBytes?: number;
}): Promise<ApplyResult> {
  const { childRunId, ...rest } = params;
  const files = params.changes.files.map((f) => f.path);
  if (files.length === 0) return { applied: false, files, conflicts: [], reason: "There are no changes." };

  const { problem, conflicts, moved, ...merge } = await mergeChanges({
    ...rest,
    label: childRunId,
    who: { ours: "you", theirs: "the child" },
  });
  const describe = (): string | undefined => {
    const detail = "detail" in merge ? merge.detail : "";
    switch (problem) {
      case "conflicts":
        return "These files changed in both places. Nothing was applied.";
      case "not-writable":
        return `Git couldn't change your files, so nothing was applied: ${detail}`;
      case "old-git":
      case "no-base": {
        const cause =
          problem === "old-git"
            ? "Merging takes git 2.38 or newer, so git here"
            : "The files the child started from are gone, so git";
        return `${cause} can only apply changes that fit exactly. These don't, so nothing was applied, also with allowConflicts: ${detail}. Read them with get_child_changes and make them yourself.`;
      }
    }
    return conflicts.length > 0
      ? "Both versions of the conflicting files are now in your workspace: between conflict markers, or as a second file named in otherVersion. Resolve them and delete the second files before you finish."
      : undefined;
  };
  const reason = describe();
  return {
    applied: !problem,
    files,
    conflicts,
    ...(moved.length > 0 ? { moved } : {}),
    ...(reason ? { reason } : {}),
  };
}
