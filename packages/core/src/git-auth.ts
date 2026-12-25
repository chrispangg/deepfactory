import { buildGitAuthArgs, type CodeForgeAdapter, type SecretScope } from "@deepagentsdk/factory-protocol";
import type { ForgeFetchLike } from "./code-forge.ts";

const MAX_REDIRECTS = 3;

export interface GitAuth {
  /** Pass this address to git, not the original: git and `URL` can read a different host in an odd one. */
  url: string;
  /** Goes between `git` and the command. */
  args: string[];
  headers: Record<string, string>;
  /** False if the address isn't on the forge's own host, so its token must not go there. */
  isForgeHost: boolean;
}

function parseWebUrl(url: string | undefined): URL | undefined {
  if (!url || !/^https?:/i.test(url) || !URL.canParse(url)) return undefined;
  return new URL(url);
}

/** The forge's token for `cloneUrl`, or nothing if that address isn't on the forge's own host. */
export async function resolveGitAuth(
  codeForge: CodeForgeAdapter | undefined,
  cloneUrl: string,
  scope: SecretScope,
): Promise<GitAuth> {
  const target = parseWebUrl(cloneUrl);
  if (!codeForge || !target || target.origin !== parseWebUrl(codeForge.webBaseUrl)?.origin) {
    return { url: cloneUrl, args: [], headers: {}, isForgeHost: false };
  }
  const headers = await codeForge.resolveGitAuthHeaders(scope);
  return {
    url: target.href,
    args: buildGitAuthArgs(target.href, headers),
    headers,
    isForgeHost: true,
  };
}

/** Where a renamed repository's forge says it is now, or undefined if it hasn't moved. */
export async function findMovedRepo({ url, headers }: GitAuth): Promise<string | undefined> {
  const suffix = "/info/refs?service=git-upload-pack";
  const res = await fetch(url.replace(/\/+$/, "") + suffix, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  const location = res && res.status >= 300 && res.status < 400 && res.headers.get("location");
  if (!location) return undefined;
  const moved = new URL(location, url).href;
  return moved.endsWith(suffix) ? moved.slice(0, -suffix.length) : undefined;
}

/**
 * A `fetch` for calls that hold a forge's token. It follows redirects on the same host only: the
 * built-in one would take `Authorization` off for another host, but not a header like `PRIVATE-TOKEN`.
 */
export function createForgeFetch(fetchImpl: ForgeFetchLike = fetch): ForgeFetchLike {
  return async (input, init) => {
    let url = new URL(input);
    let request = init;
    for (let redirects = 0; ; redirects++) {
      const res = await fetchImpl(url.href, { ...request, redirect: "manual" });
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) return res;
      const next = new URL(location, url);
      if (next.origin !== url.origin) {
        throw new Error(
          `${url.origin} redirected to another host, ${next.origin}, so the token wasn't sent there.`,
        );
      }
      if (redirects === MAX_REDIRECTS) throw new Error(`${url.origin} redirected too many times.`);
      url = next;
      if (res.status === 303) request = { ...init, method: "GET", body: undefined };
    }
  };
}
