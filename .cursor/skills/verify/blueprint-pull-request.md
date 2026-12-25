# One pull request per Blueprint

- The task opens it after its last stage and approvals (`openPullRequest` in `packages/core/src/orchestrator.ts` and `packages/core/src/cloud-agent-runner.ts`).
- Groups, approvals, loops, failed and stopped tasks, crashes around the push and the sandbox they leave behind, a clean stop during it, a forge that refuses, and pull requests an earlier version opened early: `apps/cli/test/one-pull-request.test.ts`. Set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too.
- How the app shows it: `apps/web/test/requests.test.ts`.
- In every Blueprint test, the repository is on the test forge's own address and needs its token (`startForge` in `apps/cli/test/blueprint-host.ts`), so the server does the push. `host.forge.pushes` counts them.
