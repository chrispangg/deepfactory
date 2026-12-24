# One line for all agents

- Blueprint stages, queued runs, child runs and replies share `worker.concurrency` per server (`packages/core/src/run-slots.ts`), and a task's position is saved with its next run or gate (`commitTaskStep`).
- Limits of 1 and 2, a crash while stages wait, stopping one, and replies after a stage finished, failed or was stopped: `apps/cli/test/waiting-stages.test.ts`.
- Order and lent places: `packages/core/test/run-slots.test.ts`.
- The transaction: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too.
