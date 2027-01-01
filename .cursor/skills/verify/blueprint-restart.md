# Blueprint restart recovery

For runs outside a Blueprint, and replies to its finished stages, see [run-restart.md](run-restart.md). Unified `/api/v1/runs/:id` cancel/retry/detail resolve Blueprint Runs as well as legacy `/api/tasks/:id` (`packages/core/test/task-run-unification.test.ts`).

- `apps/cli/test/restart.test.ts` and `apps/cli/test/restart-approvals-and-leases.test.ts` start real `serve` processes, stop or crash them at chosen points (mid-agent, between stages, at an approval, in nested stages and send-back loops, around the pull request), and check what the next server does.
- The decision table: `packages/core/test/interrupted-run.test.ts`.
- Restoring a v3 commit bundle after a restart or branch move (and falling back to the patch with `SNAPSHOT_COMMIT_RESTORE_FALLBACK` when a prerequisite commit is missing) uses the same restore path covered by `packages/core/test/blueprint-stage-commits.test.ts` and `packages/core/test/run-recovery.test.ts`.

- On real Docker, a killed server's containers and networks are removed and the task still finishes: `apps/cli/test/docker-recovery.test.ts`. Set `DEEPFACTORY_TEST_DOCKER_IMAGE` as in [sandboxes.md](sandboxes.md).

After changing recovery or leases, also set `DEEPFACTORY_TEST_POSTGRES_URL` to an empty PostgreSQL database, to run the same cases plus several servers at once.
