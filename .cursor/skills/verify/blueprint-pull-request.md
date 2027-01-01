# One pull request per Blueprint

- The Blueprint Run opens it after its last stage and approvals (`openPullRequest` in `packages/core/src/orchestrator.ts` and `packages/core/src/cloud-agent-runner.ts`). Its detail/summary derives `prUrl`/`prRefs` from stage runs, and linked board Tasks aggregate that final PR plus every linked Agent Run PR and manual `prRefs` (many PRs per Task): `packages/core/test/task-run-unification.test.ts`.
- Groups, approvals, loops, failed and stopped tasks, crashes around the push and the sandbox they leave behind, a clean stop during it, a forge that refuses, and pull requests an earlier version opened early: `apps/cli/test/one-pull-request.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
- How the app shows it: `apps/web/test/requests.test.ts`.
- In every Blueprint test, the repository is on the test forge's own address and needs its token (`startForge` in `apps/cli/test/blueprint-host.ts`), so the server does the push. `host.forge.pushes` counts them.
- The final Blueprint PR restores the v3 commit bundle, exports the authored commits and creates no generic `DeepFactory Agent` commit for committed work: `packages/core/test/blueprint-stage-commits.test.ts`.
