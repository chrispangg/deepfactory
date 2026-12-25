# Stages that run at the same time

- `x-deepfactory.parallel` and its rules: `packages/spec/src/parallel-stages.ts`, tested in `packages/spec/test/parallel-stages.test.ts`. Unknown keys under `x-deepfactory` give a warning.
- `runParallelStages` and `mergeParallelStages` in `packages/core/src/orchestrator.ts`, `mergeStages` in `packages/core/src/cloud-agent-runner.ts`, and the texts for agents and reviewers in `packages/core/src/parallel-stages.ts`.
- The same result with 1, 2 and 3 worker slots, approvals in any order, send-backs, conflicts, failures, retries, stopping, limits, crashes, groups, a base branch that moves on, and one pull request: `apps/cli/test/parallel-stages.test.ts`. Set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too.
- How changes are merged is shared with child runs: see [child-runs.md](child-runs.md).
- In those tests, stages share `work.txt` unless `host.writeTo` gives them a file of their own. Sharing it makes them conflict.
- One merge without conflicts in real containers: `apps/cli/test/docker.test.ts`.
- The limits of the sandbox that merges, and no half-finished merge when it reaches one: `packages/core/test/run-limits.test.ts`.
- Not checked: how well a real model resolves a conflict, and how the app shows several stages at once.
