import type {
  CodeForgeAdapter,
  CreatePullRequestInput,
  PullRequestResult,
  SecretProvider,
  SecretScope,
} from "@deepagentsdk/factory-protocol";
import { createForgeFetch } from "./git-auth.ts";

export type ForgeFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Short, because a run waits for it and can start without it. */
export const REPO_NAME_TIMEOUT_MS = 5_000;
const PUBLIC_API = "https://api.github.com";
const PUBLIC_WEB = "https://github.com";

export interface GitHubForgeOptions {
  secretProvider: SecretProvider;
  /** Secret name(s) to try in order (defaults to ["GITHUB_TOKEN", "GH_TOKEN"]). */
  tokenSecretNames?: string[];
  /** Override GitHub API base URL (defaults to https://api.github.com). */
  apiBaseUrl?: string;
  /** Override GitHub web/clone base URL (defaults to https://github.com). */
  webBaseUrl?: string;
  fetchImpl?: ForgeFetchLike;
}

/**
 * Pluggable GitHub CodeForgeAdapter supporting authenticated HTTPS clones/pushes
 * (via ephemeral Authorization headers, never written into `.git/config`) and
 * idempotent pull request creation/updates.
 */
export class GitHubCodeForgeAdapter implements CodeForgeAdapter {
  readonly forge = "github" as const;
  private readonly secretProvider: SecretProvider;
  private readonly tokenSecretNames: string[];
  private readonly apiBaseUrl: string;
  readonly webBaseUrl: string;
  private readonly fetchImpl: ForgeFetchLike;

  constructor(options: GitHubForgeOptions) {
    this.secretProvider = options.secretProvider;
    this.tokenSecretNames = options.tokenSecretNames ?? ["GITHUB_TOKEN", "GH_TOKEN"];
    this.apiBaseUrl = (options.apiBaseUrl ?? PUBLIC_API).replace(/\/+$/, "");
    this.webBaseUrl = (options.webBaseUrl ?? PUBLIC_WEB).replace(/\/+$/, "");
    this.fetchImpl = createForgeFetch(options.fetchImpl);
  }

  getCloneUrl(owner: string, repo: string): string {
    return `${this.webBaseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
  }

  private async resolveToken(scope: SecretScope): Promise<string | null> {
    for (const name of this.tokenSecretNames) {
      try {
        const resolved = await this.secretProvider.resolve([name], scope);
        const val = resolved[name]?.trim();
        if (val) return val;
      } catch {
        // Try next candidate secret name
      }
    }
    return null;
  }

  async resolveGitAuthHeaders(scope: SecretScope): Promise<Record<string, string>> {
    const token = await this.resolveToken(scope);
    if (!token) return {};
    const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    return { Authorization: `Basic ${basic}` };
  }

  async getRepoName(
    owner: string,
    repo: string,
    scope: SecretScope,
  ): Promise<{ owner: string; name: string } | null> {
    // Another server's repos aren't on github.com, where the same name can be someone else's repo.
    if (this.apiBaseUrl === PUBLIC_API && this.webBaseUrl !== PUBLIC_WEB) return null;
    const token = await this.resolveToken(scope);
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "user-agent": "deepfactory",
        },
        signal: AbortSignal.timeout(REPO_NAME_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const found = (await res.json()) as { name?: string; owner?: { login?: string } };
    return found.name && found.owner?.login ? { owner: found.owner.login, name: found.name } : null;
  }

  async createOrUpdatePullRequest(
    input: CreatePullRequestInput,
    scope: SecretScope,
  ): Promise<PullRequestResult> {
    const token = await this.resolveToken(scope);
    if (!token) {
      throw new Error(
        `GitHub PR creation requires one of [${this.tokenSecretNames.join(", ")}] to be configured in SecretProvider.`,
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "content-type": "application/json",
      "user-agent": "deepfactory",
    };

    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const headQuery = encodeURIComponent(`${input.owner}:${input.headBranch}`);

    // Check if an open PR already exists for this branch
    const listRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${owner}/${repo}/pulls?head=${headQuery}&state=open`,
      { method: "GET", headers },
    );

    if (listRes.ok) {
      const existing = (await listRes.json()) as Array<{
        number: number;
        html_url: string;
        draft?: boolean;
        state?: string;
      }>;
      if (existing.length > 0) {
        const pr = existing[0]!;
        await this.fetchImpl(`${this.apiBaseUrl}/repos/${owner}/${repo}/pulls/${pr.number}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: input.title, body: input.body }),
        });
        return {
          number: pr.number,
          url: pr.html_url,
          state: pr.draft ? "draft" : "open",
        };
      }
    }

    const createRes = await this.fetchImpl(`${this.apiBaseUrl}/repos/${owner}/${repo}/pulls`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.headBranch,
        base: input.baseBranch,
        draft: input.draft ?? true,
      }),
    });

    if (!createRes.ok) {
      const errText = await createRes.text();
      throw new Error(`GitHub createPullRequest failed (${createRes.status}): ${errText}`);
    }

    const created = (await createRes.json()) as {
      number: number;
      html_url: string;
      draft?: boolean;
    };
    return {
      number: created.number,
      url: created.html_url,
      state: created.draft ? "draft" : "open",
    };
  }

  async postPullRequestComment(
    input: { owner: string; repo: string; prNumber: number; body: string },
    scope: SecretScope = { factoryName: "deepfactory", purpose: "webhook" },
  ): Promise<{ url?: string }> {
    const token = await this.resolveToken(scope);
    if (!token) {
      throw new Error(
        `GitHub PR comment requires one of [${this.tokenSecretNames.join(", ")}] to be configured in SecretProvider.`,
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "content-type": "application/json",
      "user-agent": "deepfactory",
    };

    const owner = encodeURIComponent(input.owner);
    const repo = encodeURIComponent(input.repo);
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${owner}/${repo}/issues/${input.prNumber}/comments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ body: input.body }),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`GitHub postPullRequestComment failed (${res.status}): ${errText}`);
    }

    const created = (await res.json()) as { html_url?: string };
    return { ...(created.html_url ? { url: created.html_url } : {}) };
  }
}
