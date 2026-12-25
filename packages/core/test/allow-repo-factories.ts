import { join } from "node:path";
import type { CodeForgeAdapter, RepoIdentity } from "@deepagentsdk/factory-protocol";
import { RepoFactories, RepoSecretStore } from "../src/index.ts";

/** Lets an engine run the factories of repos, and gives these repos their secrets. */
export function allowRepoFactories(
  dir: string,
  { forges = {}, secrets = {}, repos = [] }: {
    forges?: Record<string, CodeForgeAdapter>;
    secrets?: Record<string, string>;
    repos?: RepoIdentity[];
  } = {},
): RepoFactories {
  const store = new RepoSecretStore(join(dir, "repo-secrets"));
  for (const repo of repos) {
    for (const [name, value] of Object.entries(secrets)) store.set(repo, name, value);
  }
  return new RepoFactories({ forges, agents: [], secrets: store });
}
