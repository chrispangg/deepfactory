import type { ArtifactStore, SandboxHandle, SandboxProvider } from "@specfoundry/protocol";
import { isSubmoduleChange, splitPatch, type PatchFile } from "./git-patch.ts";
import {
  createWorkspaceShell,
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
const MAX_MIB = MAX_SNAPSHOT_BYTES / 1024 / 1024;

export interface Handoff {
  files: PatchFile[];
  /** Files that changed but aren't handed over: they hold a secret, were too large to save, or are a submodule. */
  leftOut: string[];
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

/** Reads what one run may hand to another from a snapshot. Returns null if it isn't a git snapshot. */
export async function readHandoff(
  artifacts: ArtifactStore,
  snapshotKey: string,
): Promise<(Handoff & { baseSha?: string }) | null> {
  const raw = await artifacts.get(snapshotKey);
  if (!raw) throw new Error(`Snapshot '${snapshotKey}' no longer exists.`);
  const { git } = JSON.parse(new TextDecoder().decode(raw)) as WorkspaceSnapshotBundle;
  if (!git || git.restorePatch === undefined) return null;

  const secretFiles = new Set(git.secretFiles ?? []);
  const changes = splitPatch(Buffer.from(git.restorePatch, "base64")).filter(
    (f) => !secretFiles.has(f.path),
  );
  const submodules = changes.filter(isSubmoduleChange);
  return {
    files: changes.filter((f) => !submodules.includes(f)),
    leftOut: [...secretFiles, ...(git.unsavedFiles ?? []), ...submodules.map((f) => f.path)],
    ...(git.baseSha ? { baseSha: git.baseSha } : {}),
  };
}

function joinPatch(files: PatchFile[]): Buffer {
  const patch = Buffer.concat(files.map((f) => f.patch));
  if (patch.byteLength <= MAX_SNAPSHOT_BYTES) return patch;
  const largest = [...files]
    .sort((a, b) => b.patch.byteLength - a.patch.byteLength)
    .slice(0, 5)
    .map((f) => f.path);
  throw new Error(
    `The changes are over the ${MAX_MIB} MiB limit for passing files between runs. Largest: ${largest.join(", ")}.`,
  );
}

/** Fails if the parent's files are too large to hand over, so that the spawn fails and not the child. */
export function assertHandoffFits(handoff: Handoff): void {
  joinPatch(handoff.files);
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
  signal?: AbortSignal;
}): Promise<{ commit: string; remoteBaseSha: string }> {
  const { artifacts, snapshotKeys, ...target } = params;
  let commit: string | undefined;
  let remoteBaseSha: string | undefined;
  for (const key of snapshotKeys) {
    const start = await readHandoff(artifacts, key);
    if (!start) throw new Error("the parent's snapshot has no files in it.");
    commit = await buildStartCommit({ ...target, start });
    remoteBaseSha ??= start.baseSha;
  }
  if (!commit || !remoteBaseSha) throw new Error("the parent has no snapshot.");
  return { commit, remoteBaseSha };
}

async function buildStartCommit(params: {
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  start: Handoff & { baseSha?: string };
  signal?: AbortSignal;
}): Promise<string> {
  const { sandbox, handle, start, signal } = params;
  if (!start.baseSha) throw new Error("the parent's snapshot doesn't say which commit it's based on.");
  if (start.files.length === 0) return start.baseSha;

  const shell = createWorkspaceShell(sandbox, handle, signal);
  try {
    await sandbox.putFiles(handle, { [PATCH_FILE]: joinPatch(start.files) });
    const tree = await writePatchedTree(shell, start.baseSha);
    const date = "2000-01-01T00:00:00Z";
    return await shell.run(
      ["git", ...SNAPSHOT_IDENTITY, "commit-tree", tree, "-p", start.baseSha, "-m", "Files from the parent run"],
      { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
    );
  } finally {
    await shell.cleanUp();
  }
}

/**
 * Puts the parent's files in a child's freshly cloned workspace, as the commit its branch starts
 * from. The child's own changes are then whatever differs from that commit.
 */
export async function startFromParent(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  snapshotKeys: string[];
  repoMeta: HydrateRepoResult;
  signal?: AbortSignal;
}): Promise<HydrateRepoResult> {
  const { repoMeta, ...source } = params;
  const { sandbox, handle, signal } = source;
  try {
    const { commit, remoteBaseSha } = await buildStartCommits(source);
    await createWorkspaceShell(sandbox, handle, signal).run([
      "git",
      "checkout",
      "--quiet",
      "-B",
      repoMeta.workingBranch,
      commit,
    ]);
    return { ...repoMeta, baseSha: commit, startSha: commit, remoteBaseSha };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Couldn't give this run its parent's files, so it didn't start: ${reason}`);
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

/**
 * Merges a child's changes into its parent's workspace, as uncommitted changes. What the parent
 * staged stays as it was. If anything conflicts, nothing changes unless `allowConflicts` is set.
 * Then the workspace gets both versions of everything that conflicts.
 */
export async function applyChildChanges(params: {
  artifacts: ArtifactStore;
  sandbox: SandboxProvider;
  handle: SandboxHandle;
  childRunId: string;
  changes: Handoff & { baseSha?: string };
  /** What the child started from. Merging needs the files these hold. */
  startSnapshotKeys: string[];
  allowConflicts?: boolean;
}): Promise<ApplyResult> {
  const { artifacts, sandbox, handle, childRunId, changes, startSnapshotKeys } = params;
  const files = changes.files.map((f) => f.path);
  const refuse = (reason: string, conflicts: MergeConflict[] = []): ApplyResult => ({
    applied: false,
    files,
    conflicts,
    reason,
  });
  if (files.length === 0) return refuse("There are no changes.");
  const patch = joinPatch(changes.files);

  // A parent that was replied to is in a new sandbox, whose repository may lack those files.
  await buildStartCommits({ artifacts, sandbox, handle, snapshotKeys: startSnapshotKeys }).catch(
    () => {},
  );

  const shell = createWorkspaceShell(sandbox, handle);
  /** Puts the workspace as it is now in the shell's own index. */
  const stageWorkspace = async () => {
    const parentIndex = await shell.run(["git", "rev-parse", "--git-path", "index"]);
    // Git compares files with the index's own date to catch quick edits, so the copy keeps it.
    await shell.attempt(["cp", "-p", parentIndex, INDEX_FILE]);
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
    const base = changes.baseSha;
    const hasBase =
      base !== undefined &&
      (await shell.attempt(["git", "cat-file", "-e", `${base}^{commit}`])).exitCode === 0;
    const parentTree = await shell.run(["git", "write-tree"], { ownIndex: true });
    const merge = hasBase
      ? await mergeTrees(shell, base, [
          { tree: parentTree, label: PARENT_LABEL, who: "you" },
          { tree: await writePatchedTree(shell, base), label: childRunId, who: "the child" },
        ])
      : undefined;

    if (!merge) {
      await stageWorkspace();
      const problem = await applyPatch();
      if (!problem) return { applied: true, files, conflicts: [] };
      const cause = hasBase
        ? "Merging takes git 2.38 or newer, so git here"
        : "The files the child started from are gone, so git";
      return refuse(
        `${cause} can only apply changes that fit exactly. These don't, so nothing was applied, also with allowConflicts: ${problem}. Read them with get_child_changes and make them yourself.`,
      );
    }
    const { conflicts } = merge;
    if (conflicts.length > 0 && !params.allowConflicts) {
      return {
        ...refuse("These files changed in both places. Nothing was applied.", conflicts),
        ...(merge.moved.length > 0 ? { moved: merge.moved } : {}),
      };
    }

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
      parentTree,
      merge.tree,
    ]);
    await stageWorkspace();
    const isEmpty = parentTree === merge.tree;
    const problem = isEmpty ? undefined : await applyPatch();
    if (problem) return refuse(`Git couldn't change your files, so nothing was applied: ${problem}`);
    return {
      applied: true,
      files,
      conflicts,
      ...(merge.moved.length > 0 ? { moved: merge.moved } : {}),
      ...(conflicts.length > 0
        ? {
            reason:
              "Both versions of the conflicting files are now in your workspace: between conflict markers, or as a second file named in otherVersion. Resolve them and delete the second files before you finish.",
          }
        : {}),
    };
  } finally {
    await shell.cleanUp();
  }
}
