import type { CodeForgeAdapter, RunRepoSpec } from "@deepagentsdk/factory-protocol";

/**
 * Checks what a request says about where the work starts. A commit without a branch would leave the
 * pull request's base to a guess.
 */
export function assertRepoStart(repo: RunRepoSpec | undefined): void {
  if (repo?.commit === undefined) return;
  if (typeof repo.commit !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(repo.commit)) {
    throw new Error("'repo.commit' must be a full commit id.");
  }
  if (!repo.baseBranch?.trim()) throw new Error("'repo.commit' also needs 'repo.baseBranch'.");
}

/** `host/path`, so that the https and SSH addresses of a repo give the same text. */
function toPlace(address: string): string {
  const text = address.trim();
  const ssh = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  let place = ssh ? `${ssh[1]}/${ssh[2]}` : text;
  if (!ssh && URL.canParse(text)) {
    const { hostname, pathname } = new URL(text);
    place = `${hostname}${pathname}`;
  }
  return place.replace(/\/+$/, "").replace(/\.git$/i, "");
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

const normalizeAddress = (address: string) => toPlace(address).toLowerCase();

export type KnownRepo = Required<Pick<RunRepoSpec, "codeForge" | "owner" | "name">>;

/**
 * Finds the repo at an address on one of the server's code hosts. Clone the repo by the name this
 * returns, never by the address: only the host is compared, not the port or `http` or `https`.
 */
export function findRepo(address: string, forges: CodeForgeAdapter[]): KnownRepo | undefined {
  const target = normalizeAddress(address);
  const parts = decodePath(toPlace(address)).split("/").slice(1).filter((part) => part && part !== "_git");
  const name = parts.pop();
  if (!name) return undefined;
  for (const forge of forges) {
    // The host may keep its repos under a path, so try every place the owner can start.
    for (let start = 0; start < parts.length; start += 1) {
      const owner = parts.slice(start).join("/");
      try {
        if (normalizeAddress(forge.getCloneUrl(owner, name)) === target) {
          return { codeForge: forge.forge, owner, name };
        }
      } catch {
        // Some hosts refuse an owner that doesn't have all of its parts.
      }
    }
  }
  return undefined;
}

/**
 * Matches repos by `owner/name` on any git host, or by clone address on that host only.
 * `getCloneUrl` gives the address of a repo that was saved by its name.
 */
export function createRepoFilter(
  wanted: string,
  getCloneUrl: (repo: RunRepoSpec) => string | undefined,
): (repo: RunRepoSpec | undefined) => boolean {
  const target = normalizeAddress(wanted);
  const isName = /^[^/:\s]+\/[^/:\s]+$/.test(wanted.trim());
  return (repo) => {
    if (!repo) return false;
    if (isName && repo.owner && repo.name && `${repo.owner}/${repo.name}`.toLowerCase() === target) {
      return true;
    }
    const cloneUrl = repo.cloneUrl?.trim() || getCloneUrl(repo);
    if (!cloneUrl) return false;
    const address = normalizeAddress(cloneUrl);
    return isName ? address.slice(address.indexOf("/") + 1) === target : address === target;
  };
}
