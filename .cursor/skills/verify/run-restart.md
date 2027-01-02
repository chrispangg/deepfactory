# Run restart recovery

For a Blueprint's own stages, see [blueprint-restart.md](blueprint-restart.md).

- Runs outside a Blueprint, and replies to its finished stages, carry on after their server stops (`recoverNextRun` in `packages/core/src/cloud-agent-runner.ts`).
- Crashes at each step up to the final status, the second attempt, stopping, dead tokens, a frozen server, a clean stop, a limit of 1, and child runs: `apps/cli/test/cut-off-runs.test.ts` and `apps/cli/test/cut-off-runs-lifecycle.test.ts`.
- The decision table: `packages/core/test/interrupted-run.test.ts`.
- For a new Task, expire the Agent Run lease on either side of saving the link. Recovery must cancel the unfinished start without emitting a Task update. After publication and release, recovery can restart the work. See `packages/core/test/task-creation-event-order.test.ts`.
- The claims: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.

Removing a leftover container and network needs a check on real Docker. `apps/cli/test/docker-recovery.test.ts` and `apps/cli/test/docker-blueprint.test.ts` do that for Blueprint stages only.
