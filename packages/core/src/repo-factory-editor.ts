import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  getRepoKey,
  type CodeForgeAdapter,
  type FactorySourceFile,
  type PullRequestResult,
  type RepoIdentity,
} from "@deepagentsdk/factory-protocol";
import {
  classifyEditableFactoryPath,
  collectFactorySourceFiles,
} from "./platform-api.ts";
import {
  cleanText,
  confineRepoFactory,
  type RepoFactoryLimits,
} from "./repo-factory-limits.ts";
import {
  buildRepoGitEnv,
  compileRepoFactoryFolder,
  isBuiltInName,
  isSafePathPart,
  REPO_FACTORY_FOLDER,
} from "./repo-factory-reader.ts";

const MB = 1024 * 1024;
const MAX_TREE_DOWNLOAD_BYTES = 256 * MB;
const MAX_PATH_BYTES = 1024;
const MAX_OPEN_PRS_PER_REPO = 20;

export interface FactoryEditPrSummary {
  number: number;
  url: string;
  state: PullRequestResult["state"];
  branch: string;
  baseBranch: string;
  baseCommit: string;
  changedFiles: string[];
  author?: string;
  createdAt: string;
}

export interface FactoryEditConflictFile {
  path: string;
  reason: "content_conflict" | "deleted_on_main" | "added_on_main";
  baseContent: string | null;
  currentContent: string | null;
  yoursContent: string;
}

export interface RepoFactoryEditState {
  editRevision: string;
  openPrs: FactoryEditPrSummary[];
}

export interface ValidateRepoFactoryEditsInput {
  repo: RepoIdentity;
  limits: RepoFactoryLimits;
  baseFiles: FactorySourceFile[];
  edits: Record<string, string>;
}

export interface ValidateRepoFactoryEditsResult {
  ok: boolean;
  problems: string[];
  notices: string[];
}

export interface ProposeRepoFactoryPrInput {
  forge: CodeForgeAdapter;
  repo: RepoIdentity;
  limits: RepoFactoryLimits;
  /** Default branch recorded when the run started (fallback if remote HEAD symref is missing). */
  defaultBranchHint: string;
  /** Commit the run is pinned to (reported back; never mutated). */
  pinnedCommit: string;
  /** Commit the user started editing from (equals pinnedCommit unless the user reloaded latest main). */
  baseCommit: string;
  /** Full factory files at `baseCommit`. */
  baseFiles: FactorySourceFile[];
  /** Relative path under `factory/` -> new UTF-8 file content. */
  edits: Record<string, string>;
  /** Optional PR title override. */
  title?: string;
  /** Optional PR description override. */
  body?: string;
  /** Authenticated author name (for commit author & concurrent-PR attribution). */
  author?: string;
  /** `editRevision` the caller loaded, used to detect concurrent factory PRs on the same repo. */
  expectedEditRevision?: string;
  /** Set true to open a separate PR even when another factory-edit PR is already open at this commit. */
  allowConcurrentPr?: boolean;
}

export type ProposeRepoFactoryPrResult =
  | {
      ok: true;
      status: 201;
      pr: PullRequestResult;
      branch: string;
      baseBranch: string;
      baseCommit: string;
      pinnedCommit: string;
      rebasedFrom?: string;
      mergedFiles?: string[];
      changedFiles: string[];
      notices: string[];
      editRevision: string;
    }
  | {
      ok: false;
      status: 400;
      code: "validation_failed" | "no_changes" | "invalid_path";
      error: string;
      problems?: string[];
    }
  | {
      ok: false;
      status: 403;
      code: "permission_denied" | "pr_permission_denied";
      error: string;
      branch?: string;
    }
  | {
      ok: false;
      status: 409;
      code: "concurrent_edit" | "merge_conflict" | "merge_validation_failed";
      error: string;
      latestCommit: string;
      branch: string;
      editRevision?: string;
      existingPr?: FactoryEditPrSummary;
      conflictingFiles?: FactoryEditConflictFile[];
      problems?: string[];
      latestFiles?: FactorySourceFile[];
    }
  | {
      ok: false;
      status: 502;
      code: "remote_error";
      error: string;
    };

interface CommandResult {
  exitCode: number;
  isOk: boolean;
  stdout: Buffer;
  stderr: string;
  stopped?: "time" | "size";
}

interface CommandOptions {
  cwd: string;
  env: Record<string, string>;
  stdin?: string | Buffer;
  timeoutMs: number;
  maxOutputBytes: number;
}

interface RepoTrack {
  revision: number;
  openPrs: FactoryEditPrSummary[];
}

export function isValidRepoFactoryEditPath(
  path: string,
  knownPaths: ReadonlySet<string>,
): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof path !== "string" || !path.trim()) {
    return { ok: false, error: "File path is required." };
  }
  const normalized = path.trim();
  if (
    normalized.includes("\0") ||
    normalized.includes("\\") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    return { ok: false, error: `Path "${cleanText(normalized)}" isn't allowed inside factory/.` };
  }
  const parts = normalized.split("/");
  if (!parts.every((part) => isSafePathPart(part) && !isBuiltInName(part))) {
    return { ok: false, error: `Path "${cleanText(normalized)}" isn't allowed inside factory/.` };
  }
  if (!knownPaths.has(normalized) && !classifyEditableFactoryPath(normalized)) {
    return {
      ok: false,
      error: `Path "${cleanText(normalized)}" is not an editable Open Factory Spec file.`,
    };
  }
  return { ok: true, normalized };
}

/**
 * Validates edits to a repo's `factory/` folder and proposes them as a pull request against the
 * repo's default branch. Never mutates an active run's pinned factory snapshot.
 */
export class RepoFactoryEditor {
  private readonly gitTimeoutMs: number;
  private readonly compileTimeoutMs: number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly tracks = new Map<string, RepoTrack>();

  constructor(options: { gitTimeoutMs?: number; compileTimeoutMs?: number } = {}) {
    this.gitTimeoutMs = options.gitTimeoutMs ?? 60_000;
    this.compileTimeoutMs = options.compileTimeoutMs ?? 10_000;
  }

  getEditState(repo: RepoIdentity): RepoFactoryEditState {
    const track = this.tracks.get(getRepoKey(repo));
    return {
      editRevision: String(track?.revision ?? 0),
      openPrs: track ? [...track.openPrs] : [],
    };
  }

  async validate(input: ValidateRepoFactoryEditsInput): Promise<ValidateRepoFactoryEditsResult> {
    const { repo, limits, baseFiles, edits } = input;
    const baseMap = new Map<string, string>(baseFiles.map((f) => [f.path, f.content]));
    const knownPaths = new Set(baseMap.keys());

    const merged = new Map<string, string>(baseMap);
    for (const [rawPath, content] of Object.entries(edits)) {
      if (typeof content !== "string") {
        return {
          ok: false,
          problems: [`"${cleanText(rawPath)}": file content must be text.`],
          notices: [],
        };
      }
      const checkedPath = isValidRepoFactoryEditPath(rawPath, knownPaths);
      if (!checkedPath.ok) {
        return { ok: false, problems: [checkedPath.error], notices: [] };
      }
      merged.set(checkedPath.normalized, content);
    }

    return this.validateFileMap(merged, repo, limits);
  }

  async proposePullRequest(input: ProposeRepoFactoryPrInput): Promise<ProposeRepoFactoryPrResult> {
    const repoKey = getRepoKey(input.repo);
    return this.withRepoLock(repoKey, () => this.proposePullRequestLocked(repoKey, input));
  }

  private async proposePullRequestLocked(
    repoKey: string,
    input: ProposeRepoFactoryPrInput,
  ): Promise<ProposeRepoFactoryPrResult> {
    const { forge, repo, limits, baseCommit, pinnedCommit, baseFiles, edits } = input;
    const label = `${repo.owner}/${repo.name}`;

    if (![...repo.owner.split("/"), repo.name].every(isSafePathPart)) {
      return {
        ok: false,
        status: 400,
        code: "invalid_path",
        error: `"${cleanText(label)}" isn't a valid repo name.`,
      };
    }

    const baseMap = new Map<string, string>(baseFiles.map((f) => [f.path, f.content]));
    const knownPaths = new Set(baseMap.keys());
    const normalizedEdits = new Map<string, string>();
    for (const [rawPath, content] of Object.entries(edits)) {
      if (typeof content !== "string") {
        return {
          ok: false,
          status: 400,
          code: "invalid_path",
          error: `File "${cleanText(rawPath)}" content must be a string.`,
        };
      }
      const checkedPath = isValidRepoFactoryEditPath(rawPath, knownPaths);
      if (!checkedPath.ok) {
        return { ok: false, status: 400, code: "invalid_path", error: checkedPath.error };
      }
      normalizedEdits.set(checkedPath.normalized, content);
    }

    const changedPaths = [...normalizedEdits.entries()]
      .filter(([path, content]) => baseMap.get(path) !== content)
      .map(([path]) => path)
      .sort();

    if (changedPaths.length === 0) {
      return {
        ok: false,
        status: 400,
        code: "no_changes",
        error: "No changes to propose.",
      };
    }

    // 1. Validate the edited factory locally before contacting the git remote.
    const localMerged = new Map<string, string>(baseMap);
    for (const [path, content] of normalizedEdits) localMerged.set(path, content);
    const localCheck = await this.validateFileMap(localMerged, repo, limits);
    if (!localCheck.ok) {
      return {
        ok: false,
        status: 400,
        code: "validation_failed",
        error: "The edited factory isn't valid or exceeds this server's limits.",
        problems: localCheck.problems,
      };
    }

    // 2. Resolve host-scoped git authentication (token only goes to this forge's own origin).
    let url: string;
    try {
      url = forge.getCloneUrl(repo.owner, repo.name);
    } catch (error) {
      return {
        ok: false,
        status: 502,
        code: "remote_error",
        error: cleanText((error as Error).message),
      };
    }
    const gitHeaders = await resolveHostScopedGitHeaders(forge, url);
    const secretValues = Object.values(gitHeaders);
    const env = buildRepoGitEnv(url, gitHeaders);

    // 3. Check the current tip of the repo's default branch.
    const tip = await this.findDefaultBranchTip(url, env, input.defaultBranchHint, label, secretValues);
    if (!tip.ok) return tip.error;
    const { commit: latestCommit, branch: defaultBranch } = tip;

    // 4. Detect concurrent factory-edit PRs opened from the same baseCommit before pushing.
    const track = this.getOrCreateTrack(repoKey);
    const currentRevision = String(track.revision);
    if (latestCommit === baseCommit && !input.allowConcurrentPr) {
      const concurrent = findConcurrentPr(
        track,
        baseCommit,
        changedPaths,
        input.expectedEditRevision,
      );
      if (concurrent) {
        const who = concurrent.author ? `${concurrent.author} just opened` : "Another edit just opened";
        const filesSummary = concurrent.changedFiles.slice(0, 3).join(", ");
        return {
          ok: false,
          status: 409,
          code: "concurrent_edit",
          error: `${who} PR #${concurrent.number} editing ${filesSummary} from this commit. Review that PR first, or open a separate PR.`,
          latestCommit,
          branch: defaultBranch,
          editRevision: currentRevision,
          existingPr: concurrent,
        };
      }
    }

    // 5. Fetch `latestCommit` into a fresh temporary bare repo, inspect `factory/`, merge & push.
    const scratch = mkdtempSync(join(tmpdir(), "deepfactory-factory-pr-"));
    try {
      const repoDir = join(scratch, "repo.git");
      mkdirSync(repoDir);
      const remote = { cwd: repoDir, env };
      const local = { cwd: repoDir, env: { ...env, GIT_ALLOW_PROTOCOL: "none" } };

      const initRes = await this.git(["init", "--quiet", "--bare"], local);
      if (!initRes.isOk) {
        return remoteFailure(`Couldn't initialize temporary git repository for ${label}.`, initRes, secretValues);
      }

      // Try partial clone first; fall back to normal shallow fetch if host doesn't support filtering.
      const fetchRes = await this.fetchCommit(repoDir, url, latestCommit, env);
      if (!fetchRes.isOk) {
        if (isAuthFailure(fetchRes.stderr)) {
          return {
            ok: false,
            status: 403,
            code: "permission_denied",
            error: formatPushPermissionError(forge.forge, repo.owner, repo.name, Object.keys(gitHeaders).length > 0),
          };
        }
        return remoteFailure(`Couldn't fetch ${defaultBranch} from ${label}.`, fetchRes, secretValues);
      }

      // Read current `factory/` tree at `latestCommit`.
      const currentTree = await this.readFactoryTreeAtCommit({
        repoDir,
        url,
        env,
        commit: latestCommit,
        limits,
        label,
        secretValues,
      });
      if (!currentTree.ok) return currentTree.error;

      const currentFiles = currentTree.files; // path -> { mode, content: Buffer }
      const currentTextMap = new Map<string, string>();
      for (const [path, entry] of currentFiles) {
        currentTextMap.set(path, entry.content.toString("utf8"));
      }

      // 6. When `main` moved on since `baseCommit`, perform 3-way merge of edited files.
      const finalFileContents = new Map<string, string | Buffer>();
      for (const [path, entry] of currentFiles) {
        finalFileContents.set(path, entry.content);
      }

      const conflictingFiles: FactoryEditConflictFile[] = [];
      const mergedFiles: string[] = [];
      const effectiveChangedPaths: string[] = [];

      for (const path of changedPaths) {
        const yoursContent = normalizedEdits.get(path)!;
        const baseContent = baseMap.get(path);
        const currentContent = currentTextMap.get(path);

        if (latestCommit === baseCommit || currentContent === baseContent) {
          finalFileContents.set(path, yoursContent);
          if (currentContent !== yoursContent) effectiveChangedPaths.push(path);
          continue;
        }

        if (currentContent === yoursContent) {
          // `main` already has the exact same content.
          continue;
        }

        if (baseContent !== undefined && currentContent === undefined) {
          conflictingFiles.push({
            path,
            reason: "deleted_on_main",
            baseContent,
            currentContent: null,
            yoursContent,
          });
          continue;
        }

        if (baseContent === undefined && currentContent !== undefined) {
          conflictingFiles.push({
            path,
            reason: "added_on_main",
            baseContent: null,
            currentContent,
            yoursContent,
          });
          continue;
        }

        // Both `main` and the user edited this file — attempt a clean 3-way merge.
        const mergeResult = await this.mergeFileThreeWay(
          scratch,
          baseContent!,
          currentContent!,
          yoursContent,
        );
        if (!mergeResult.clean) {
          conflictingFiles.push({
            path,
            reason: "content_conflict",
            baseContent: baseContent!,
            currentContent: currentContent!,
            yoursContent,
          });
        } else {
          finalFileContents.set(path, mergeResult.merged);
          mergedFiles.push(path);
          if (currentContent !== mergeResult.merged) effectiveChangedPaths.push(path);
        }
      }

      if (conflictingFiles.length > 0) {
        const latestSourceFiles = await this.collectSourceFilesFromMap(scratch, currentFiles);
        const names = conflictingFiles.map((f) => f.path).join(", ");
        return {
          ok: false,
          status: 409,
          code: "merge_conflict",
          error: `${defaultBranch} moved to ${latestCommit.slice(0, 7)} and conflicts with your edits in ${names}. Load the latest files from ${defaultBranch} to resolve.`,
          latestCommit,
          branch: defaultBranch,
          editRevision: currentRevision,
          conflictingFiles,
          latestFiles: latestSourceFiles,
        };
      }

      if (effectiveChangedPaths.length === 0) {
        return {
          ok: false,
          status: 400,
          code: "no_changes",
          error: `Your edits already match ${defaultBranch} at ${latestCommit.slice(0, 7)}.`,
        };
      }

      // 7. Re-validate the final merged `factory/` tree against schema & repo-factory limits.
      const finalCheck = await this.validateFileMap(finalFileContents, repo, limits);
      if (!finalCheck.ok) {
        if (latestCommit !== baseCommit) {
          const latestSourceFiles = await this.collectSourceFilesFromMap(scratch, currentFiles);
          return {
            ok: false,
            status: 409,
            code: "merge_validation_failed",
            error: `Combining your edits with newer changes on ${defaultBranch} (${latestCommit.slice(0, 7)}) failed validation.`,
            latestCommit,
            branch: defaultBranch,
            editRevision: currentRevision,
            problems: finalCheck.problems,
            latestFiles: latestSourceFiles,
          };
        }
        return {
          ok: false,
          status: 400,
          code: "validation_failed",
          error: "The edited factory isn't valid or exceeds this server's limits.",
          problems: finalCheck.problems,
        };
      }

      // 8. Build a new commit on top of `latestCommit` using git plumbing (never touches working tree).
      const indexFile = join(scratch, "index");
      const indexEnv = { ...local.env, GIT_INDEX_FILE: indexFile };
      const readTreeRes = await this.git(["read-tree", latestCommit], { cwd: repoDir, env: indexEnv });
      if (!readTreeRes.isOk) {
        return remoteFailure(`Couldn't prepare commit tree for ${label}.`, readTreeRes, secretValues);
      }

      for (const path of effectiveChangedPaths) {
        const content = finalFileContents.get(path)!;
        const blobRes = await this.git(["hash-object", "-w", "--stdin"], {
          cwd: repoDir,
          env: indexEnv,
          stdin: typeof content === "string" ? Buffer.from(content, "utf8") : content,
        });
        if (!blobRes.isOk) {
          return remoteFailure(`Couldn't write updated blob for ${path}.`, blobRes, secretValues);
        }
        const blobOid = blobRes.stdout.toString().trim();
        const mode = currentFiles.get(path)?.mode ?? "100644";
        const updateRes = await this.git(
          ["update-index", "--add", "--cacheinfo", `${mode},${blobOid},${REPO_FACTORY_FOLDER}/${path}`],
          { cwd: repoDir, env: indexEnv },
        );
        if (!updateRes.isOk) {
          return remoteFailure(`Couldn't stage ${path}.`, updateRes, secretValues);
        }
      }

      // `--missing-ok` keeps unmodified blobs outside `factory/` lazy in a blob:none partial clone.
      const writeTreeRes = await this.git(["write-tree", "--missing-ok"], { cwd: repoDir, env: indexEnv });
      if (!writeTreeRes.isOk) {
        return remoteFailure(`Couldn't write git tree for ${label}.`, writeTreeRes, secretValues);
      }
      const treeOid = writeTreeRes.stdout.toString().trim();

      const authorName = sanitizeGitIdentity(input.author) || "DeepFactory";
      const authorEmail = input.author
        ? `${sanitizeGitEmailLocal(input.author)}@deepfactory.local`
        : "deepfactory@deepfactory.local";
      const prTitle =
        input.title?.trim() ||
        (effectiveChangedPaths.length === 1
          ? `Update ${REPO_FACTORY_FOLDER}/${effectiveChangedPaths[0]}`
          : `Update ${effectiveChangedPaths.length} factory files`);

      const commitRes = await this.git(
        ["commit-tree", treeOid, "-p", latestCommit, "-m", prTitle],
        {
          cwd: repoDir,
          env: {
            ...indexEnv,
            GIT_AUTHOR_NAME: authorName,
            GIT_AUTHOR_EMAIL: authorEmail,
            GIT_COMMITTER_NAME: authorName,
            GIT_COMMITTER_EMAIL: authorEmail,
          },
        },
      );
      if (!commitRes.isOk) {
        return remoteFailure(`Couldn't create commit for ${label}.`, commitRes, secretValues);
      }
      const commitOid = commitRes.stdout.toString().trim();

      // 9. Push to a fresh unique branch (never force-pushing, never touching `main`).
      const branch = `deepfactory/factory-edit-${latestCommit.slice(0, 7)}-${randomBytes(4).toString("hex")}`;
      const pushRes = await this.git(
        ["push", "--quiet", url, `${commitOid}:refs/heads/${branch}`],
        remote,
      );
      if (!pushRes.isOk) {
        if (isAuthFailure(pushRes.stderr) || isPermissionFailure(pushRes.stderr)) {
          return {
            ok: false,
            status: 403,
            code: "permission_denied",
            error: formatPushPermissionError(forge.forge, repo.owner, repo.name, Object.keys(gitHeaders).length > 0),
          };
        }
        return remoteFailure(`Couldn't push branch ${branch} to ${label}.`, pushRes, secretValues);
      }

      // 10. Open the pull request against the repo's default branch.
      const prBody =
        input.body?.trim() ||
        buildDefaultPrBody({
          changedFiles: effectiveChangedPaths,
          defaultBranch,
          baseCommit: latestCommit,
          pinnedCommit,
          rebasedFrom: latestCommit !== baseCommit ? baseCommit : undefined,
          mergedFiles,
          notices: finalCheck.notices,
          author: input.author,
        });

      let pr: PullRequestResult;
      try {
        pr = await forge.createOrUpdatePullRequest(
          {
            owner: repo.owner,
            repo: repo.name,
            headBranch: branch,
            baseBranch: defaultBranch,
            title: prTitle,
            body: prBody,
            draft: false,
          },
          { factoryName: "repo-factory", purpose: "worker" },
        );
      } catch (err) {
        const message = sanitizeErrorText(err instanceof Error ? err.message : String(err), secretValues);
        if (isPrPermissionFailure(message)) {
          return {
            ok: false,
            status: 403,
            code: "pr_permission_denied",
            branch,
            error: formatPrPermissionError(forge.forge, repo.owner, repo.name, branch),
          };
        }
        return {
          ok: false,
          status: 502,
          code: "remote_error",
          error: `Branch "${branch}" was pushed to ${label}, but opening the pull request failed: ${message}`,
        };
      }

      // 11. Record the opened PR so concurrent editors on this commit see it immediately.
      track.revision += 1;
      const summary: FactoryEditPrSummary = {
        number: pr.number,
        url: pr.url,
        state: pr.state,
        branch,
        baseBranch: defaultBranch,
        baseCommit: latestCommit,
        changedFiles: effectiveChangedPaths,
        ...(input.author ? { author: input.author } : {}),
        createdAt: new Date().toISOString(),
      };
      track.openPrs.unshift(summary);
      if (track.openPrs.length > MAX_OPEN_PRS_PER_REPO) {
        track.openPrs.length = MAX_OPEN_PRS_PER_REPO;
      }

      return {
        ok: true,
        status: 201,
        pr,
        branch,
        baseBranch: defaultBranch,
        baseCommit: latestCommit,
        pinnedCommit,
        ...(latestCommit !== baseCommit ? { rebasedFrom: baseCommit } : {}),
        ...(mergedFiles.length > 0 ? { mergedFiles } : {}),
        changedFiles: effectiveChangedPaths,
        notices: finalCheck.notices,
        editRevision: String(track.revision),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private async validateFileMap(
    fileMap: Map<string, string | Buffer>,
    repo: RepoIdentity,
    limits: RepoFactoryLimits,
  ): Promise<ValidateRepoFactoryEditsResult> {
    if (!fileMap.has("factory.yaml")) {
      return { ok: false, problems: ["Missing factory.yaml."], notices: [] };
    }
    if (fileMap.size > limits.files) {
      return {
        ok: false,
        problems: [`The folder has more than ${limits.files} files.`],
        notices: [],
      };
    }

    let totalBytes = 0;
    for (const [path, content] of fileMap) {
      const parts = path.split("/");
      if (!parts.every((part) => isSafePathPart(part) && !isBuiltInName(part))) {
        return {
          ok: false,
          problems: [`${cleanText(path)}: this file name isn't allowed.`],
          notices: [],
        };
      }
      totalBytes += typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
    }
    if (totalBytes > limits.bytes) {
      return {
        ok: false,
        problems: [`The folder is over ${Math.round((limits.bytes / MB) * 10) / 10} MB.`],
        notices: [],
      };
    }

    const scratch = mkdtempSync(join(tmpdir(), "deepfactory-factory-validate-"));
    try {
      const folder = join(scratch, REPO_FACTORY_FOLDER);
      mkdirSync(folder, { recursive: true });
      for (const [path, content] of fileMap) {
        const dest = join(folder, path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content);
      }
      const compiled = await compileRepoFactoryFolder(scratch, folder, this.compileTimeoutMs);
      if (compiled.kind !== "compiled") {
        return { ok: false, problems: compiled.problems, notices: [] };
      }
      const confined = confineRepoFactory(compiled.factory, repo, limits);
      return confined.ok
        ? { ok: true, problems: [], notices: confined.notices }
        : { ok: false, problems: confined.problems, notices: [] };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private async findDefaultBranchTip(
    url: string,
    env: Record<string, string>,
    defaultBranchHint: string,
    label: string,
    secretValues: string[],
  ): Promise<
    | { ok: true; commit: string; branch: string }
    | { ok: false; error: Extract<ProposeRepoFactoryPrResult, { ok: false }> }
  > {
    const listed = await this.git(
      ["ls-remote", "--symref", "--", url, "HEAD", `refs/heads/${defaultBranchHint}`],
      { cwd: tmpdir(), env, maxOutputBytes: MB },
    );
    if (!listed.isOk) {
      if (isAuthFailure(listed.stderr)) {
        return {
          ok: false,
          error: {
            ok: false,
            status: 403,
            code: "permission_denied",
            error: `Couldn't authenticate with ${label}. Check that this server's git token is configured and has access to this repo.`,
          },
        };
      }
      return {
        ok: false,
        error: remoteFailure(`Couldn't inspect ${label}.`, listed, secretValues),
      };
    }

    const lines = listed.stdout.toString().split("\n").map((line) => line.split("\t"));
    const headSymref = lines.find(([value, ref]) => ref === "HEAD" && value!.startsWith("ref: "))?.[0];
    const headCommit = lines.find(([value, ref]) => ref === "HEAD" && !value!.startsWith("ref: "))?.[0];
    const hintRef = `refs/heads/${defaultBranchHint}`;
    const hintCommit = lines.find(([value, ref]) => ref === hintRef && !value!.startsWith("ref: "))?.[0];

    const branch = headSymref?.replace("ref: refs/heads/", "") || defaultBranchHint;
    const commit = headCommit ?? hintCommit;
    if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
      return {
        ok: false,
        error: {
          ok: false,
          status: 502,
          code: "remote_error",
          error: `Couldn't find the default branch (${branch}) on ${label}.`,
        },
      };
    }
    return { ok: true, commit, branch };
  }

  private async fetchCommit(
    repoDir: string,
    url: string,
    commit: string,
    env: Record<string, string>,
  ): Promise<CommandResult> {
    const remote = { cwd: repoDir, env };
    const local = { cwd: repoDir, env: { ...env, GIT_ALLOW_PROTOCOL: "none" } };
    // Try partial clone first (fast even on huge repos); fall back if host disallows filters.
    await this.git(["config", "remote.origin.url", url], local);
    await this.git(["config", "remote.origin.promisor", "true"], local);
    await this.git(["config", "remote.origin.partialclonefilter", "blob:none"], local);
    const partial = await this.git(
      ["fetch", "--quiet", "--depth=1", "--filter=blob:none", "--no-tags", "origin", commit],
      { ...remote, maxOutputBytes: MB, maxFileBytes: MAX_TREE_DOWNLOAD_BYTES },
    );
    if (partial.isOk) return partial;
    if (isAuthFailure(partial.stderr)) return partial;

    // Fallback: shallow fetch without blob filter.
    await this.git(["config", "--unset-all", "remote.origin.promisor"], local);
    await this.git(["config", "--unset-all", "remote.origin.partialclonefilter"], local);
    return this.git(
      ["fetch", "--quiet", "--depth=1", "--no-tags", "origin", commit],
      { ...remote, maxOutputBytes: MB, maxFileBytes: MAX_TREE_DOWNLOAD_BYTES },
    );
  }

  private async readFactoryTreeAtCommit(options: {
    repoDir: string;
    url: string;
    env: Record<string, string>;
    commit: string;
    limits: RepoFactoryLimits;
    label: string;
    secretValues: string[];
  }): Promise<
    | { ok: true; files: Map<string, { mode: string; content: Buffer }> }
    | { ok: false; error: Extract<ProposeRepoFactoryPrResult, { ok: false }> }
  > {
    const { repoDir, env, commit, limits, label, secretValues } = options;
    const remote = { cwd: repoDir, env };
    const local = { cwd: repoDir, env: { ...env, GIT_ALLOW_PROTOCOL: "none" } };

    const listed = await this.git(
      ["ls-tree", "-r", "-z", commit, "--", `${REPO_FACTORY_FOLDER}/`],
      { ...local, maxOutputBytes: limits.files * MAX_PATH_BYTES },
    );
    if (!listed.isOk) {
      return {
        ok: false,
        error: remoteFailure(`Couldn't read ${REPO_FACTORY_FOLDER}/ from ${label}.`, listed, secretValues),
      };
    }

    const entries = listed.stdout
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [mode, , id] = line.slice(0, tab).split(" ");
        return {
          mode: mode!,
          id: id!,
          path: line.slice(tab + 1 + REPO_FACTORY_FOLDER.length + 1),
        };
      });

    const files = new Map<string, { mode: string; content: Buffer }>();
    if (entries.length === 0) return { ok: true, files };
    if (entries.length > limits.files) {
      return {
        ok: false,
        error: {
          ok: false,
          status: 400,
          code: "validation_failed",
          error: `The ${REPO_FACTORY_FOLDER}/ folder on ${label} has more than ${limits.files} files.`,
          problems: [`The folder has more than ${limits.files} files.`],
        },
      };
    }

    const ids = `${entries.map(({ id }) => id).join("\n")}\n`;
    const readSizes = async (): Promise<number[] | null> => {
      const checked = await this.git(["cat-file", "--batch-check=%(objectsize)"], {
        ...local,
        stdin: ids,
      });
      const sizes = checked.stdout.toString().trim().split("\n");
      const complete = sizes.length === entries.length && sizes.every((size) => /^\d+$/.test(size));
      return checked.isOk && complete ? sizes.map(Number) : null;
    };

    let sizes = await readSizes();
    if (!sizes) {
      const fetched = await this.git(
        [
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--stdin",
          "origin",
        ],
        { ...remote, stdin: ids, maxFileBytes: limits.bytes * 2 },
      );
      if (!fetched.isOk) {
        return {
          ok: false,
          error: remoteFailure(`Couldn't fetch factory blobs from ${label}.`, fetched, secretValues),
        };
      }
      sizes = await readSizes();
      if (!sizes) {
        return {
          ok: false,
          error: {
            ok: false,
            status: 502,
            code: "remote_error",
            error: `${label} didn't return all of its factory files.`,
          },
        };
      }
    }

    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (total > limits.bytes) {
      return {
        ok: false,
        error: {
          ok: false,
          status: 400,
          code: "validation_failed",
          error: `The ${REPO_FACTORY_FOLDER}/ folder is over ${Math.round((limits.bytes / MB) * 10) / 10} MB.`,
          problems: [`The folder is over ${Math.round((limits.bytes / MB) * 10) / 10} MB.`],
        },
      };
    }

    const contents = await this.git(["cat-file", "--batch"], {
      ...local,
      stdin: ids,
      maxOutputBytes: total + entries.length * 100,
    });
    if (!contents.isOk) {
      return {
        ok: false,
        error: remoteFailure(`Couldn't read factory file contents from ${label}.`, contents, secretValues),
      };
    }

    let offset = 0;
    for (const [index, entry] of entries.entries()) {
      const start = contents.stdout.indexOf("\n", offset) + 1;
      const end = start + sizes[index]!;
      files.set(entry.path, {
        mode: entry.mode,
        content: Buffer.from(contents.stdout.subarray(start, end)),
      });
      offset = end + 1;
    }

    return { ok: true, files };
  }

  private async mergeFileThreeWay(
    scratch: string,
    baseContent: string,
    currentContent: string,
    yoursContent: string,
  ): Promise<{ clean: true; merged: string } | { clean: false }> {
    const mergeDir = mkdtempSync(join(scratch, "merge-"));
    const basePath = join(mergeDir, "base");
    const currentPath = join(mergeDir, "current");
    const yoursPath = join(mergeDir, "yours");
    writeFileSync(basePath, baseContent, "utf8");
    writeFileSync(currentPath, currentContent, "utf8");
    writeFileSync(yoursPath, yoursContent, "utf8");

    const res = await this.git(
      ["merge-file", "-p", yoursPath, basePath, currentPath],
      {
        cwd: mergeDir,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        maxOutputBytes: 4 * MB,
      },
    );
    if (res.exitCode === 0 && !res.stopped) {
      return { clean: true, merged: res.stdout.toString("utf8") };
    }
    return { clean: false };
  }

  private async collectSourceFilesFromMap(
    scratch: string,
    files: Map<string, { mode: string; content: Buffer }>,
  ): Promise<FactorySourceFile[]> {
    const folder = mkdtempSync(join(scratch, "latest-factory-"));
    for (const [path, entry] of files) {
      const parts = path.split("/");
      if (!parts.every((part) => isSafePathPart(part) && !isBuiltInName(part))) continue;
      const dest = join(folder, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, entry.content);
    }
    const compiled = await compileRepoFactoryFolder(scratch, folder, this.compileTimeoutMs);
    return collectFactorySourceFiles(folder, compiled.kind === "compiled" ? compiled.factory : undefined);
  }

  private getOrCreateTrack(repoKey: string): RepoTrack {
    let track = this.tracks.get(repoKey);
    if (!track) {
      track = { revision: 0, openPrs: [] };
      this.tracks.set(repoKey, track);
    }
    return track;
  }

  private async withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(repoKey, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(repoKey) === tail) {
        this.locks.delete(repoKey);
      }
    }
  }

  private git(
    args: string[],
    options: Omit<CommandOptions, "timeoutMs" | "maxOutputBytes"> & {
      maxOutputBytes?: number;
      maxFileBytes?: number;
    },
  ): Promise<CommandResult> {
    const { maxFileBytes, maxOutputBytes = MB, ...rest } = options;
    const gitArgs = ["-c", "core.hooksPath=/dev/null", ...args];
    const command =
      maxFileBytes === undefined
        ? ["git", ...gitArgs]
        : [
            "sh",
            "-c",
            'trap "" XFSZ && ulimit -f "$1" && shift && exec "$@"',
            "sh",
            String(Math.ceil(maxFileBytes / 512)),
            "git",
            ...gitArgs,
          ];
    return runCommand(command, { ...rest, maxOutputBytes, timeoutMs: this.gitTimeoutMs });
  }
}

function findConcurrentPr(
  track: RepoTrack,
  baseCommit: string,
  changedPaths: string[],
  expectedEditRevision: string | undefined,
): FactoryEditPrSummary | undefined {
  const atCommit = track.openPrs.filter((pr) => pr.baseCommit === baseCommit);
  if (atCommit.length === 0) return undefined;
  const changedSet = new Set(changedPaths);
  const overlapping = atCommit.find((pr) => pr.changedFiles.some((p) => changedSet.has(p)));
  if (overlapping) return overlapping;
  if (expectedEditRevision !== undefined && expectedEditRevision !== String(track.revision)) {
    return atCommit[0];
  }
  return undefined;
}

async function resolveHostScopedGitHeaders(
  forge: CodeForgeAdapter,
  cloneUrl: string,
): Promise<Record<string, string>> {
  const parsed = URL.parse(cloneUrl);
  const forgeOrigin = forge.webBaseUrl ? URL.parse(forge.webBaseUrl)?.origin : undefined;
  if (
    parsed &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    forgeOrigin &&
    parsed.origin !== forgeOrigin
  ) {
    return {};
  }
  return forge.resolveGitAuthHeaders({ factoryName: "repo-factory", purpose: "worker" });
}

function isAuthFailure(stderr: string): boolean {
  return /\b(401|403)\b|authentication failed|could not read username|invalid username or token|bad credentials|not authorized|unauthorized|access denied|missing token/i.test(
    stderr,
  );
}

function isPermissionFailure(stderr: string): boolean {
  return /permission to .* denied|write access to repository not granted|unable to access.*403|push declined|insufficient permission|denied to|repository rule violations|protected branch/i.test(
    stderr,
  );
}

function isPrPermissionFailure(message: string): boolean {
  return /\b(401|403)\b|requires one of|resource not accessible|forbidden|unauthorized|permission|not allowed/i.test(
    message,
  );
}

function formatPushPermissionError(
  forge: string,
  owner: string,
  name: string,
  hasToken: boolean,
): string {
  const label = `${owner}/${name}`;
  if (!hasToken) {
    return `No git token is configured on this server for ${label}, so it can't push a branch or open a pull request.`;
  }
  if (forge === "gitlab") {
    return `Couldn't push to ${label}. This server's GitLab token lacks push permission (needs "write_repository" and "api" scopes on this project).`;
  }
  if (forge === "azure-devops") {
    return `Couldn't push to ${label}. This server's Azure DevOps PAT lacks push permission (needs "Code (Read & write)" scope on this repository).`;
  }
  return `Couldn't push to ${label}. This server's GitHub token lacks push permission (needs "Contents: Read and write" and "Pull requests: Read and write" on this repository).`;
}

function formatPrPermissionError(
  forge: string,
  owner: string,
  name: string,
  branch: string,
): string {
  const label = `${owner}/${name}`;
  if (forge === "gitlab") {
    return `Branch "${branch}" was pushed to ${label}, but this server's GitLab token doesn't have permission to open a merge request (needs "api" scope). Open the merge request from that branch or update the server's token.`;
  }
  if (forge === "azure-devops") {
    return `Branch "${branch}" was pushed to ${label}, but this server's Azure DevOps PAT doesn't have permission to open a pull request (needs "Code (Read & write)" scope). Open the pull request from that branch or update the server's token.`;
  }
  return `Branch "${branch}" was pushed to ${label}, but this server's GitHub token doesn't have permission to open a pull request (needs "Pull requests: Read and write"). Open the pull request from that branch or update the server's token.`;
}

function sanitizeErrorText(text: string, secretValues: string[]): string {
  let out = text.replace(/\/\/[^/@\s]*@/g, "//");
  for (const secret of secretValues) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return cleanText(out.trim(), 400);
}

function remoteFailure(
  prefix: string,
  result: CommandResult,
  secretValues: string[],
): Extract<ProposeRepoFactoryPrResult, { ok: false; code: "remote_error" }> {
  const detail =
    result.stopped === "time"
      ? "The git command timed out."
      : sanitizeErrorText(result.stderr || result.stdout.toString(), secretValues);
  return {
    ok: false,
    status: 502,
    code: "remote_error",
    error: detail ? `${prefix} ${detail}` : prefix,
  };
}

function sanitizeGitIdentity(raw: string | undefined): string {
  if (!raw) return "";
  return raw.replace(/[<>\r\n\0]/g, "").trim().slice(0, 80);
}

function sanitizeGitEmailLocal(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 40);
  return cleaned || "user";
}

function buildDefaultPrBody(input: {
  changedFiles: string[];
  defaultBranch: string;
  baseCommit: string;
  pinnedCommit: string;
  rebasedFrom?: string;
  mergedFiles: string[];
  notices: string[];
  author?: string;
}): string {
  const lines = [
    "Proposed factory update from DeepFactory.",
    "",
    "### Changed files",
    ...input.changedFiles.map((file) => `- \`${REPO_FACTORY_FOLDER}/${file}\``),
    "",
    `Validated against the Open Factory Spec v0.2.0 schema and this server's repo-factory limits against \`${input.defaultBranch}\` (\`${input.baseCommit.slice(0, 7)}\`).`,
  ];
  if (input.rebasedFrom) {
    lines.push(
      "",
      `> Note: \`${input.defaultBranch}\` advanced since the run started (\`${input.rebasedFrom.slice(0, 7)}\` -> \`${input.baseCommit.slice(0, 7)}\`). This PR is based on the latest \`${input.defaultBranch}\`.`,
    );
  }
  if (input.mergedFiles.length > 0) {
    lines.push(
      "",
      `Cleanly 3-way merged with newer changes on \`${input.defaultBranch}\`: ${input.mergedFiles.map((f) => `\`${REPO_FACTORY_FOLDER}/${f}\``).join(", ")}.`,
    );
  }
  if (input.notices.length > 0) {
    lines.push("", "### Server limit notices", ...input.notices.map((n) => `- ${n}`));
  }
  lines.push(
    "",
    "Active runs keep the pinned factory version they started with. New runs will use this change once merged.",
  );
  if (input.author) {
    lines.push("", `Proposed by: ${input.author}`);
  }
  return lines.join("\n");
}

async function runCommand(command: string[], options: CommandOptions): Promise<CommandResult> {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let stopped: CommandResult["stopped"];
  const stop = (reason: "time" | "size") => {
    stopped ??= reason;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const timer = setTimeout(() => stop("time"), options.timeoutMs);
  try {
    const collect = async (stream: ReadableStream<Uint8Array>, max: number, onFull?: () => void) => {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size <= max) chunks.push(chunk);
        else onFull?.();
      }
      return Buffer.concat(chunks);
    };
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(child.stdout, options.maxOutputBytes, () => stop("size")),
      collect(child.stderr, 64 * 1024),
      child.exited,
    ]);
    return {
      exitCode,
      isOk: exitCode === 0 && !stopped,
      stdout,
      stderr: stderr.toString(),
      ...(stopped ? { stopped } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
