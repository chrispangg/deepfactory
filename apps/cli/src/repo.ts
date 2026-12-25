import { isAbsolute, resolve } from "node:path";
import { CliError } from "./cli-error.ts";
import { isInRepo, readGit, runGit } from "./git.ts";
import { cleanText } from "./servers.ts";

export interface RepoAddress {
  /** What a server gets. Never has a password. */
  address: string;
  /** What people call it, such as `acme/shop`. */
  label: string;
  /** The Git remote is a folder on this machine. */
  isFolder: boolean;
}

export interface RepoState extends RepoAddress {
  /** Git's own remote, such as `origin`. */
  gitRemote: string;
  branch: string;
  /** What's checked out here, or this branch's latest. Missing for a branch that's only on the git host. */
  local?: string;
  /** The branch's latest commit on the git host. */
  pushed?: string;
  /** Missing when neither has all of the other's commits. */
  ahead?: number;
  uncommittedFiles: number;
}

/** Hosts that take SSH under another name than their web address. */
const SSH_HOSTS: Record<string, string> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
  "altssh.bitbucket.org": "bitbucket.org",
  "ssh.dev.azure.com": "dev.azure.com",
};

/** An SSH alias, such as `github-work`, only means something on this machine. */
function resolveSshHost(host: string): string {
  let real = host;
  if (!host.includes(".")) {
    try {
      const { stdout } = Bun.spawnSync(["ssh", "-G", "--", host], { stdout: "pipe", stderr: "ignore" });
      real = /^hostname (\S+)$/m.exec(stdout.toString())?.[1] ?? host;
    } catch {
      // Without SSH there are no aliases.
    }
  }
  return SSH_HOSTS[real.toLowerCase()] ?? real;
}

/** Turns the address of a Git remote into one that a server can use, without what belongs to this person. */
export function describeAddress(raw: string, folder: string): RepoAddress {
  const ssh = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  const url = !ssh && URL.canParse(raw) ? new URL(raw) : undefined;

  if (url?.protocol === "file:" || (!ssh && !url)) {
    const path = url ? decodeURIComponent(url.pathname) : isAbsolute(raw) ? raw : resolve(folder, raw);
    const label = path.replace(/\/+$/, "").replace(/\/?\.git$/, "").split("/").at(-1) || path;
    return { address: Bun.pathToFileURL(path).href, label: cleanText(label), isFolder: true };
  }

  let host: string;
  let path: string;
  if (ssh) {
    [host, path] = [resolveSshHost(ssh[1]!), ssh[2]!];
  } else if (url!.protocol === "ssh:") {
    [host, path] = [resolveSshHost(url!.hostname), url!.pathname];
  } else if (url!.protocol === "https:" || url!.protocol === "http:") {
    [host, path] = [url!.host, url!.pathname];
  } else {
    throw new CliError(`This repo's git remote uses '${cleanText(url!.protocol)}', which a server can't use.`);
  }

  path = path.replace(/^\/+|\/+$/g, "");
  const azure = host === "dev.azure.com" && /^v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
  if (azure) path = `${azure[1]}/${azure[2]}/_git/${azure[3]}`;
  const address = `${url?.protocol === "http:" ? "http" : "https"}://${host}/${path}`;
  if (!URL.canParse(address)) throw new CliError("This repo's git remote has an address that can't be read.");
  return { address, label: cleanText(path.replaceAll("%20", " ").replace(/\.git$/, "").replace("/_git/", "/")), isFolder: false };
}

function findGitRemote(branch: string | undefined): string {
  const names = (readGit("remote") ?? "").split("\n").filter(Boolean);
  const own = branch && readGit("config", "--get", `branch.${branch}.remote`);
  if (own && names.includes(own)) return own;
  if (names.includes("origin")) return "origin";
  if (names.length === 1) return names[0]!;
  throw new CliError(
    names.length === 0
      ? "This repo isn't on a git host yet, so a server can't get it. Push it to one first."
      : `This branch doesn't say which git remote it belongs to. Push it with 'git push -u <name> ${branch ?? "<branch>"}' first.`,
  );
}

function findRepo(branch: string | undefined): RepoAddress & { gitRemote: string } {
  if (!isInRepo()) throw new CliError("This folder isn't a Git repo. Go to the repo that this is about.");
  const gitRemote = findGitRemote(branch);
  const raw = readGit("remote", "get-url", gitRemote);
  if (!raw) throw new CliError(`Git has no address for '${cleanText(gitRemote)}'.`);
  return { ...describeAddress(raw, readGit("rev-parse", "--show-toplevel") ?? process.cwd()), gitRemote };
}

const getBranch = () => readGit("symbolic-ref", "--quiet", "--short", "HEAD");

export function readRepoAddress(): RepoAddress {
  return findRepo(getBranch());
}

/** Looks at the repo in this folder and at its git host, with the person's own access. Changes no branch or file. */
export function readRepo(wantedBranch?: string): RepoState {
  const current = isInRepo() ? getBranch() : undefined;
  const repo = findRepo(wantedBranch ?? current);
  const branch = wantedBranch ?? current;
  if (!branch) throw new CliError("You're not on a branch. Switch to one, or add --branch <name>.");
  if (runGit(["check-ref-format", "--branch", branch]).exitCode !== 0) {
    throw new CliError(`'${cleanText(branch)}' isn't a branch name.`);
  }

  const ref = `refs/heads/${branch}`;
  const listed = runGit(["ls-remote", "--", repo.gitRemote, ref]);
  if (listed.exitCode !== 0) {
    throw new CliError(`Git couldn't reach '${cleanText(repo.gitRemote)}': ${cleanText(listed.stderr)}`);
  }
  // `ref` is a pattern to Git, so only an exact match counts.
  const pushed = listed.stdout.split("\n").map((line) => line.split("\t")).find((line) => line[1] === ref)?.[0];
  const local = readGit("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  if (!pushed && !local) {
    throw new CliError(`There's no branch called '${cleanText(branch)}', here or on ${cleanText(repo.gitRemote)}.`);
  }
  const uncommittedFiles =
    branch === current ? (readGit("status", "--porcelain") ?? "").split("\n").filter(Boolean).length : 0;

  const state = { ...repo, branch, uncommittedFiles, ...(local ? { local } : {}), ...(pushed ? { pushed } : {}) };
  if (!pushed || !local) return state;
  if (!hasCommit(pushed)) {
    runGit(["fetch", "--quiet", "--no-tags", repo.gitRemote, ref]);
  }
  const isInPushed = runGit(["merge-base", "--is-ancestor", local, pushed]).exitCode === 0;
  const isInLocal = runGit(["merge-base", "--is-ancestor", pushed, local]).exitCode === 0;
  if (isInPushed) return { ...state, ahead: 0 };
  return isInLocal ? { ...state, ahead: Number(readGit("rev-list", "--count", `${pushed}..${local}`)) } : state;
}

function hasCommit(commit: string): boolean {
  return runGit(["cat-file", "-e", `${commit}^{commit}`]).exitCode === 0;
}

/** Pushes the branch as it is here, under its own name. Never overwrites what's there. */
export function pushBranch({ gitRemote, branch, local }: RepoState): void {
  const pushed = runGit(["push", "--quiet", "--set-upstream", "--", gitRemote, `refs/heads/${branch}:refs/heads/${branch}`]);
  if (pushed.exitCode !== 0) {
    throw new CliError(`Git couldn't push, so nothing was sent:\n${pushed.stderr}`);
  }
  if (readGit("rev-parse", `refs/heads/${branch}`) !== local) {
    throw new CliError("The branch changed while it was being pushed, so nothing was sent. Try again.");
  }
}
