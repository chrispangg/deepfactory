# A repo's own factory

- Reading `factory/` at a commit, the git token, one test for each thing a hostile factory tries, and one repo factory for each unsupported Open Factory Spec part: `packages/core/test/repo-factory.test.ts`, `packages/core/test/spec-gaps.test.ts`. The tests use local repos and need no network.
- Choosing between the repo's factory and the server's, and running within the limits: `packages/core/test/repo-factories.test.ts`.
- Editing a repo's factory files from inside a run and opening a pull request (validation, limits, concurrent edits, `main` advancing, merge conflicts, push/PR permission errors, host-scoped tokens, viewer & server-factory read-only checks): `packages/core/test/repo-factory-editor.test.ts`.
- A renamed repo in `?repo=` and `/api/v1/repos/check`: `packages/core/test/repo-factories.test.ts`.
- Tests that run a repo's factory without its limits in mind use `packages/core/test/allow-repo-factories.ts`. An engine without `repoFactories` refuses such a run.
- One repo under several names, and what each code host answers: `packages/core/test/repo-name.test.ts`.
- `validate --repo`: `apps/cli/test/check-repo.test.ts`. `secrets`, and when the feature is off: `apps/cli/test/repo-secrets.test.ts`. Admin-only `/api/v1/repo-secrets` HTTP API and `RepoSecretStore.listAll()`: `packages/core/test/repo-secrets-api.test.ts`. Admin web form and role checks: `apps/web/e2e/control-plane.e2e.ts`.
- The prompt box: `apps/web/e2e/repo-factory.e2e.ts`. Its servers have no Docker, so it answers the check itself.
- When you add a field to `CompiledFactory`, `confineRepoFactory` drops it until you check and copy it there.
- A run from a repo's factory is one with `factorySource`. Look at that, never at the factory's name or version, before you trust anything in it.
- Repo factories need a sandbox provider with `capabilities.networkPolicyEnforcement === "strict"` (Docker, with local `DOCKER_HOST` and `useInternalNetwork` on) or the explicit `repoFactories.allowUnenforcedNetwork: true` / `DEEPFACTORY_REPO_FACTORIES_ALLOW_UNENFORCED_NETWORK=true` opt-in; env wins over runtime.yaml, and `repoFactories.enabled: false` wins over both. Tests for the gate, env override, and `/api/health` live in `apps/cli/test/repo-secrets.test.ts`; strict YAML parsing in `packages/core/test/repo-factories-config.test.ts`.
- To try it for real, use Docker sandboxes with sign-in on (accounts, not `DEEPFACTORY_AUTH_ENABLED=false`). The `Factories:` line says whether it's on. The sandbox clones the repo itself, so it needs an address the sandbox can reach, not `file://`. On ComputeSDK or another provider without strict network enforcement, set `repoFactories.allowUnenforcedNetwork: true` (or the env var) to try it, knowing repo factory prompts/agents can then reach arbitrary hosts.
- Not covered: a real GitHub, GitLab or Azure DevOps server. Try a public repo with `bun run apps/cli/src/index.ts validate --repo <owner/name>`.
