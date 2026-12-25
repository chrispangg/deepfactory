import type { RunRepoSpec } from "@specfoundry/protocol";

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

/** `host/path` in lower case, so that the https and SSH addresses of a repo give the same text. */
function normalizeAddress(address: string): string {
  const text = address.trim();
  const ssh = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  let place = ssh ? `${ssh[1]}/${ssh[2]}` : text;
  if (!ssh && URL.canParse(text)) {
    const { hostname, pathname } = new URL(text);
    place = `${hostname}${pathname}`;
  }
  return place.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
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
