import type {
  CodeForgeAdapter,
  CreatePullRequestInput,
  PullRequestResult,
  SecretProvider,
  SecretScope,
} from "@deepagentsdk/factory-protocol";
import { type ForgeFetchLike, REPO_NAME_TIMEOUT_MS } from "./code-forge.ts";
import { createForgeFetch } from "./git-auth.ts";

export interface GitLabForgeOptions {
  secretProvider: SecretProvider;
  /** GitLab base URL (defaults to https://gitlab.com; supports self-hosted instances). */
  baseUrl?: string;
  /** Secret name holding the GitLab personal/project/group access token (defaults to "GITLAB_TOKEN"). */
  tokenSecretName?: string;
  /** Optional ordered fallback secret names tried if `tokenSecretName` is not found. */
  tokenSecretNames?: string[];
  fetchImpl?: ForgeFetchLike;
}

interface GitLabMergeRequestDto {
  iid: number;
  web_url: string;
  state?: string;
  draft?: boolean;
  work_in_progress?: boolean;
  title?: string;
}

function mapGitLabMrState(mr: GitLabMergeRequestDto, requestedDraft: boolean): PullRequestResult["state"] {
  if (mr.state === "merged") return "merged";
  if (mr.state === "closed") return "closed";
  if (
    mr.draft === true ||
    mr.work_in_progress === true ||
    (typeof mr.title === "string" && /^(Draft|WIP):\s*/i.test(mr.title)) ||
    (mr.draft === undefined && mr.work_in_progress === undefined && requestedDraft)
  ) {
    return "draft";
  }
  return "open";
}

function formatGitLabTitle(title: string, draft: boolean): string {
  if (!draft) return title;
  if (/^Draft:\s*/i.test(title)) return title;
  return `Draft: ${title}`;
}

/**
 * Enterprise GitLab CodeForgeAdapter supporting gitlab.com and self-hosted GitLab instances.
 * Authenticates Git over HTTPS via ephemeral `Basic oauth2:<token>` headers (never persisted
 * in `.git/config`) and manages merge requests via GitLab REST API v4.
 */
export class GitLabCodeForgeAdapter implements CodeForgeAdapter {
  readonly forge = "gitlab" as const;
  private readonly secretProvider: SecretProvider;
  readonly webBaseUrl: string;
  private readonly tokenSecretNames: string[];
  private readonly fetchImpl: ForgeFetchLike;

  constructor(options: GitLabForgeOptions) {
    this.secretProvider = options.secretProvider;
    this.webBaseUrl = (options.baseUrl ?? "https://gitlab.com").replace(/\/+$/, "");
    const primary = options.tokenSecretName ?? "GITLAB_TOKEN";
    const extras = options.tokenSecretNames ?? [];
    this.tokenSecretNames = [primary, ...extras.filter((name) => name !== primary)];
    this.fetchImpl = createForgeFetch(options.fetchImpl);
  }

  getCloneUrl(owner: string, repo: string): string {
    const encodedOwner = owner
      .split("/")
      .map((seg) => seg.trim())
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");
    return `${this.webBaseUrl}/${encodedOwner}/${encodeURIComponent(repo)}.git`;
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
    const basic = Buffer.from(`oauth2:${token}`, "utf8").toString("base64");
    return { Authorization: `Basic ${basic}` };
  }

  async getRepoName(
    owner: string,
    repo: string,
    scope: SecretScope,
  ): Promise<{ owner: string; name: string } | null> {
    const token = await this.resolveToken(scope);
    const res = await this.fetchImpl(
      `${this.webBaseUrl}/api/v4/projects/${encodeURIComponent(`${owner}/${repo}`)}`,
      {
        headers: token ? { "PRIVATE-TOKEN": token } : {},
        signal: AbortSignal.timeout(REPO_NAME_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const found = (await res.json()) as { path?: string; namespace?: { full_path?: string } };
    return found.path && found.namespace?.full_path
      ? { owner: found.namespace.full_path, name: found.path }
      : null;
  }

  async createOrUpdatePullRequest(
    input: CreatePullRequestInput,
    scope: SecretScope,
  ): Promise<PullRequestResult> {
    const token = await this.resolveToken(scope);
    if (!token) {
      throw new Error(
        `GitLab merge request creation requires one of [${this.tokenSecretNames.join(", ")}] to be configured in SecretProvider.`,
      );
    }

    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": token,
      "content-type": "application/json",
      "user-agent": "deepfactory",
    };

    const projectId = encodeURIComponent(`${input.owner}/${input.repo}`);
    const apiBase = `${this.webBaseUrl}/api/v4/projects/${projectId}/merge_requests`;
    const isDraft = Boolean(input.draft);
    const title = formatGitLabTitle(input.title, isDraft);

    // Check for an existing open merge request for this source branch
    const listRes = await this.fetchImpl(
      `${apiBase}?state=opened&source_branch=${encodeURIComponent(input.headBranch)}`,
      { method: "GET", headers },
    );

    if (listRes.ok) {
      const existing = (await listRes.json()) as GitLabMergeRequestDto[];
      if (existing.length > 0) {
        const mr = existing[0]!;
        const updateRes = await this.fetchImpl(`${apiBase}/${mr.iid}`, {
          method: "PUT",
          headers,
          body: JSON.stringify({
            title,
            description: input.body,
            target_branch: input.baseBranch,
          }),
        });
        if (!updateRes.ok) {
          const errText = await updateRes.text();
          throw new Error(`GitLab updateMergeRequest failed (${updateRes.status}): ${errText}`);
        }
        const updated = (await updateRes.json()) as GitLabMergeRequestDto;
        return {
          number: updated.iid ?? mr.iid,
          url: updated.web_url ?? mr.web_url,
          state: mapGitLabMrState(updated, isDraft),
        };
      }
    }

    const createRes = await this.fetchImpl(apiBase, {
      method: "POST",
      headers,
      body: JSON.stringify({
        source_branch: input.headBranch,
        target_branch: input.baseBranch,
        title,
        description: input.body,
      }),
    });

    if (!createRes.ok) {
      const errText = await createRes.text();
      throw new Error(`GitLab createMergeRequest failed (${createRes.status}): ${errText}`);
    }

    const created = (await createRes.json()) as GitLabMergeRequestDto;
    return {
      number: created.iid,
      url: created.web_url,
      state: mapGitLabMrState(created, isDraft),
    };
  }
}

export interface AzureDevOpsForgeOptions {
  secretProvider: SecretProvider;
  /** Azure DevOps Services or Server base URL (defaults to https://dev.azure.com). */
  baseUrl?: string;
  /** Default project name when `owner` is supplied as `<org>` rather than `<org>/<project>`. */
  project?: string;
  /** Secret name holding the Azure DevOps PAT (defaults to "AZURE_DEVOPS_PAT"). */
  tokenSecretName?: string;
  /** Optional ordered fallback secret names tried if `tokenSecretName` is not found. */
  tokenSecretNames?: string[];
  /** Azure DevOps REST API version (defaults to "7.1"). */
  apiVersion?: string;
  fetchImpl?: ForgeFetchLike;
}

interface AzureDevOpsPrDto {
  pullRequestId: number;
  url?: string;
  status?: string;
  isDraft?: boolean;
  _links?: {
    web?: { href?: string };
  };
}

function toGitRefName(branch: string): string {
  return branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
}

function mapAzureDevOpsPrState(
  pr: AzureDevOpsPrDto,
  requestedDraft: boolean,
): PullRequestResult["state"] {
  if (pr.status === "completed") return "merged";
  if (pr.status === "abandoned") return "closed";
  if (pr.isDraft === true || (pr.isDraft === undefined && requestedDraft)) return "draft";
  return "open";
}

/**
 * Enterprise Azure DevOps CodeForgeAdapter supporting Azure DevOps Services (`dev.azure.com`)
 * and Azure DevOps Server. Accepts `owner` as `"org/project"` (or `"org"` with a configured
 * default `project`), authenticates Git over HTTPS via ephemeral `Basic :<PAT>` headers,
 * and manages pull requests via Azure DevOps Git Pull Requests REST API 7.1.
 */
export class AzureDevOpsCodeForgeAdapter implements CodeForgeAdapter {
  readonly forge = "azure-devops" as const;
  private readonly secretProvider: SecretProvider;
  readonly webBaseUrl: string;
  private readonly defaultProject?: string;
  private readonly tokenSecretNames: string[];
  private readonly apiVersion: string;
  private readonly fetchImpl: ForgeFetchLike;

  constructor(options: AzureDevOpsForgeOptions) {
    this.secretProvider = options.secretProvider;
    this.webBaseUrl = (options.baseUrl ?? "https://dev.azure.com").replace(/\/+$/, "");
    this.defaultProject = options.project?.trim() || undefined;
    const primary = options.tokenSecretName ?? "AZURE_DEVOPS_PAT";
    const extras = options.tokenSecretNames ?? [];
    this.tokenSecretNames = [primary, ...extras.filter((name) => name !== primary)];
    this.apiVersion = options.apiVersion ?? "7.1";
    this.fetchImpl = createForgeFetch(options.fetchImpl);
  }

  private parseOwner(owner: string): { org: string; project: string } {
    const parts = owner
      .split("/")
      .map((seg) => seg.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return { org: parts[0]!, project: parts[1]! };
    }
    if (parts.length === 1 && this.defaultProject) {
      return { org: parts[0]!, project: this.defaultProject };
    }
    throw new Error(
      `Azure DevOps owner '${owner}' must be in '<org>/<project>' format or configure a default 'project' option.`,
    );
  }

  getCloneUrl(owner: string, repo: string): string {
    const { org, project } = this.parseOwner(owner);
    return `${this.webBaseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}`;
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
    const pat = await this.resolveToken(scope);
    if (!pat) return {};
    const basic = Buffer.from(`:${pat}`, "utf8").toString("base64");
    return { Authorization: `Basic ${basic}` };
  }

  async getRepoName(
    owner: string,
    repo: string,
    scope: SecretScope,
  ): Promise<{ owner: string; name: string } | null> {
    const pat = await this.resolveToken(scope);
    const { org, project } = this.parseOwner(owner);
    const path = [org, project, "_apis", "git", "repositories", repo].map(encodeURIComponent).join("/");
    const res = await this.fetchImpl(
      `${this.webBaseUrl}/${path}?api-version=${encodeURIComponent(this.apiVersion)}`,
      {
        headers: pat ? { Authorization: `Basic ${Buffer.from(`:${pat}`, "utf8").toString("base64")}` } : {},
        signal: AbortSignal.timeout(REPO_NAME_TIMEOUT_MS),
      },
    );
    // Without access, it answers with a sign-in page and a status of 203.
    if (res.status !== 200) return null;
    const found = (await res.json()) as { name?: string; project?: { name?: string } };
    return found.name && found.project?.name
      ? { owner: `${org}/${found.project.name}`, name: found.name }
      : null;
  }

  async createOrUpdatePullRequest(
    input: CreatePullRequestInput,
    scope: SecretScope,
  ): Promise<PullRequestResult> {
    const pat = await this.resolveToken(scope);
    if (!pat) {
      throw new Error(
        `Azure DevOps PR creation requires one of [${this.tokenSecretNames.join(", ")}] to be configured in SecretProvider.`,
      );
    }

    const { org, project } = this.parseOwner(input.owner);
    const encOrg = encodeURIComponent(org);
    const encProject = encodeURIComponent(project);
    const encRepo = encodeURIComponent(input.repo);

    const basic = Buffer.from(`:${pat}`, "utf8").toString("base64");
    const headers: Record<string, string> = {
      Authorization: `Basic ${basic}`,
      "content-type": "application/json",
      "user-agent": "deepfactory",
    };

    const sourceRefName = toGitRefName(input.headBranch);
    const targetRefName = toGitRefName(input.baseBranch);
    const isDraft = Boolean(input.draft);
    const apiBase = `${this.webBaseUrl}/${encOrg}/${encProject}/_apis/git/repositories/${encRepo}/pullrequests`;
    const resolveWebUrl = (pr: AzureDevOpsPrDto): string => {
      if (pr._links?.web?.href) return pr._links.web.href;
      if (pr.url && !pr.url.includes("/_apis/")) return pr.url;
      return `${this.webBaseUrl}/${encOrg}/${encProject}/_git/${encRepo}/pullrequest/${pr.pullRequestId}`;
    };

    // Check for an active PR matching this sourceRefName
    const listUrl =
      `${apiBase}?searchCriteria.status=active` +
      `&searchCriteria.sourceRefName=${encodeURIComponent(sourceRefName)}` +
      `&api-version=${encodeURIComponent(this.apiVersion)}`;
    const listRes = await this.fetchImpl(listUrl, { method: "GET", headers });

    if (listRes.ok) {
      const data = (await listRes.json()) as { value?: AzureDevOpsPrDto[] };
      const existing = data.value ?? [];
      if (existing.length > 0) {
        const pr = existing[0]!;
        const patchRes = await this.fetchImpl(
          `${apiBase}/${pr.pullRequestId}?api-version=${encodeURIComponent(this.apiVersion)}`,
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({
              title: input.title,
              description: input.body,
              isDraft,
            }),
          },
        );
        if (!patchRes.ok) {
          const errText = await patchRes.text();
          throw new Error(`Azure DevOps updatePullRequest failed (${patchRes.status}): ${errText}`);
        }
        const updated = (await patchRes.json()) as AzureDevOpsPrDto;
        const mergedDto: AzureDevOpsPrDto = {
          ...pr,
          ...updated,
          pullRequestId: updated.pullRequestId ?? pr.pullRequestId,
        };
        return {
          number: mergedDto.pullRequestId,
          url: resolveWebUrl(mergedDto),
          state: mapAzureDevOpsPrState(mergedDto, isDraft),
        };
      }
    }

    const createRes = await this.fetchImpl(
      `${apiBase}?api-version=${encodeURIComponent(this.apiVersion)}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          sourceRefName,
          targetRefName,
          title: input.title,
          description: input.body,
          isDraft,
        }),
      },
    );

    if (!createRes.ok) {
      const errText = await createRes.text();
      throw new Error(`Azure DevOps createPullRequest failed (${createRes.status}): ${errText}`);
    }

    const created = (await createRes.json()) as AzureDevOpsPrDto;
    return {
      number: created.pullRequestId,
      url: resolveWebUrl(created),
      state: mapAzureDevOpsPrState(created, isDraft),
    };
  }
}
