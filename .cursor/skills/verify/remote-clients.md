# Remote clients

- `/api/version`, `?sync=false` on answers, two answers at once, whose name is saved, `?repo=`, and whether the server can read a repo, where the work starts (commit, missing branch, default branch): `packages/core/test/remote-clients.test.ts`, against real local git repositories.
- `?repo=` with a renamed repo: `packages/core/test/repo-factories.test.ts`.
- Not covered: fetching a rewritten commit from GitHub, GitLab or Azure DevOps. The test uses a local repository that allows it.
- The web Control Plane calls canonical `/api/v1/factories` and `/api/v1/runs` routes (both Agent and Blueprint Runs with `kind` discrimination) and opens SSE streams with `?schema=2`; legacy `/api/v1/workspaces` and `/api/tasks` aliases and `schema=1` event names remain for external clients (covered in `packages/core/test/workspace-api.test.ts`, `workspace-library-api.test.ts`, and `task-run-unification.test.ts`).
- When the API gains something a client must not assume, add a name to `API_FEATURES` in `packages/core/src/server.ts` and to the table in `reference/rest-api.mdx`.
