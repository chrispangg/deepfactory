# Remote clients

- `/api/version`, `?sync=false` on answers, two answers at once, whose name is saved, `?repo=`, and whether the server can read a repo, where the work starts (commit, missing branch, default branch): `packages/core/test/remote-clients.test.ts`, against real local git repositories.
- `?repo=` with a renamed repo: `packages/core/test/repo-factories.test.ts`.
- Not covered: fetching a rewritten commit from GitHub, GitLab or Azure DevOps. The test uses a local repository that allows it.
- When the API gains something a client must not assume, add a name to `API_FEATURES` in `packages/core/src/server.ts` and to the table in `reference/rest-api.mdx`.
