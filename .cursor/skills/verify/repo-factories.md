# A repo's own factory

- Reading `factory/` at a commit, the git token, and one test for each thing a hostile factory tries: `packages/core/test/repo-factory.test.ts`. The tests use local repos and need no network.
- `validate --repo`: `apps/cli/test/check-repo.test.ts`.
- When you add a field to `CompiledFactory`, `confineRepoFactory` drops it until you check and copy it there.
- Not covered: a real GitHub, GitLab or Azure DevOps server. Try a public repo with `bun run apps/cli/src/index.ts validate --repo <owner/name>`.
