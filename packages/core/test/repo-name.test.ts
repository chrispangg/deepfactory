import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import type { CodeForgeAdapter } from "@deepagentsdk/factory-protocol";
import {
  AzureDevOpsCodeForgeAdapter,
  type ForgeFetchLike,
  GitHubCodeForgeAdapter,
  GitLabCodeForgeAdapter,
  identifyRepo,
  RepoFactories,
  RepoSecretStore,
} from "../src/index.ts";
import { BASE, createForge, createRepo, root } from "./repo-host.ts";

afterAll(() => rmSync(root, { recursive: true, force: true }));

const secretProvider = new EnvSecretProvider({
  env: { GITHUB_TOKEN: "test-gh", GITLAB_TOKEN: "test-gl", AZURE_DEVOPS_PAT: "test-az" },
});

/** Answers with one status and body, and keeps what was asked. */
function answer(body: unknown, status = 200) {
  const asked: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl: ForgeFetchLike = async (input, init) => {
    asked.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json(body, { status });
  };
  return { asked, fetchImpl };
}

const ask = (forge: CodeForgeAdapter, owner: string, name: string) =>
  forge.getRepoName!(owner, name, { factoryName: "repo-factory", purpose: "worker" });

describe("the host's own name for a repo", () => {
  test("comes from GitHub", async () => {
    const { asked, fetchImpl } = answer({ name: "Store", owner: { login: "Acme" } });
    const forge = new GitHubCodeForgeAdapter({ secretProvider, fetchImpl });
    expect(await ask(forge, "acme", "shop")).toEqual({ owner: "Acme", name: "Store" });
    expect(asked[0]!.url).toBe("https://api.github.com/repos/acme/shop");
    expect(asked[0]!.headers.get("authorization")).toBe("Bearer test-gh");
  });

  test("isn't asked of github.com for a repo on another GitHub server", async () => {
    const { asked, fetchImpl } = answer({ name: "shop", owner: { login: "stranger" } });
    const webBaseUrl = "https://github.example.com";
    expect(await ask(new GitHubCodeForgeAdapter({ secretProvider, fetchImpl, webBaseUrl }), "acme", "shop")).toBeNull();
    expect(asked).toEqual([]);
  });

  test("comes from GitLab, with groups inside groups", async () => {
    const { asked, fetchImpl } = answer({ path: "store", namespace: { full_path: "acme/web" } });
    const forge = new GitLabCodeForgeAdapter({ secretProvider, fetchImpl });
    expect(await ask(forge, "acme/old", "shop")).toEqual({ owner: "acme/web", name: "store" });
    expect(asked[0]!.url).toBe("https://gitlab.com/api/v4/projects/acme%2Fold%2Fshop");
  });

  test("comes from Azure DevOps, but not from its sign-in page", async () => {
    const { asked, fetchImpl } = answer({ name: "store", project: { name: "Web" } });
    const forge = new AzureDevOpsCodeForgeAdapter({ secretProvider, fetchImpl });
    expect(await ask(forge, "acme/web", "shop")).toEqual({ owner: "acme/Web", name: "store" });
    expect(asked[0]!.url).toStartWith("https://dev.azure.com/acme/web/_apis/git/repositories/shop?");

    const signIn = new AzureDevOpsCodeForgeAdapter({ secretProvider, fetchImpl: answer("<html>", 203).fetchImpl });
    expect(await ask(signIn, "acme/web", "shop")).toBeNull();
  });
});

describe("one repo with more than one name", () => {
  function createRepoFactories(getRepoName: CodeForgeAdapter["getRepoName"]) {
    const secrets = new RepoSecretStore(join(root, "secrets"));
    const forges = { github: Object.assign(createForge(), { getRepoName }) };
    return { secrets, repoFactories: new RepoFactories({ forges, agents: ["claude-code"], secrets }) };
  }

  test("counts as one, and gets that one's secrets", async () => {
    const { name } = createRepo({
      ...BASE,
      "workers/lead/worker.md": "---\nworkerRole: foreman\nsecrets: [NPM_TOKEN]\n---\nLead the work.\n",
    });
    let calls = 0;
    const { secrets, repoFactories } = createRepoFactories(async () => {
      calls += 1;
      return { owner: "acme", name };
    });
    secrets.set({ codeForge: "github", owner: "acme", name }, "NPM_TOKEN", "x");

    const renamed = await repoFactories.choose({ codeForge: "github", owner: "old", name: "shop" }, "repo", undefined);
    const current = await repoFactories.choose({ codeForge: "github", owner: "acme", name }, "repo", undefined);
    expect(renamed.definitionSource).toMatchObject({ owner: "acme", name });
    expect(renamed.definitionSource).toEqual(current.definitionSource!);
    expect(renamed.repo).toMatchObject({ owner: "acme", name });

    await repoFactories.choose({ codeForge: "github", owner: "OLD", name: "shop" }, "repo", undefined);
    expect(calls).toBe(2);
  });

  test("keeps the name it was asked for if the host can't say", async () => {
    const { name } = createRepo(BASE);
    for (const getRepoName of [undefined, async () => null, async () => Promise.reject(new Error("Offline"))]) {
      const { repoFactories } = createRepoFactories(getRepoName);
      const { definitionSource } = await repoFactories.choose({ codeForge: "github", owner: "acme", name }, "repo", undefined);
      expect(definitionSource).toMatchObject({ owner: "acme", name });
    }
  });

  test("goes by the address that gets cloned", () => {
    const forges = {
      "azure-devops": new AzureDevOpsCodeForgeAdapter({ secretProvider, project: "web" }),
      gitlab: new GitLabCodeForgeAdapter({ secretProvider }),
    };
    for (const owner of ["acme", "acme/web", "acme/web/anything"]) {
      expect(identifyRepo({ codeForge: "azure-devops", owner, name: "shop" }, forges)).toEqual({
        codeForge: "azure-devops",
        owner: "acme/web",
        name: "shop",
      });
    }
    expect(identifyRepo({ codeForge: "gitlab", owner: "acme/ web", name: "shop" }, forges)?.owner).toBe("acme/web");
  });
});
