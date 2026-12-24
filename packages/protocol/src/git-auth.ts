/**
 * Arguments for `git` that send `headers` to the host of `url` and nowhere else. A header set without
 * an address goes to every host the command talks to: redirects, submodules, Git LFS servers, and
 * wherever the repository's own config sends it.
 */
export function buildGitAuthArgs(url: string, headers: Record<string, string>): string[] {
  const entries = Object.entries(headers);
  if (entries.length === 0) return [];
  const { origin } = new URL(url);
  return [
    ...entries.flatMap(([name, value]) => ["-c", `http.${origin}/.extraHeader=${name}: ${value}`]),
    // Git keeps sending the header to the new host after a redirect.
    "-c",
    "http.followRedirects=false",
  ];
}
