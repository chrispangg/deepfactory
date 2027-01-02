# One line for all agents

- Blueprint stages, queued runs, child runs and replies share `worker.concurrency` per server (`packages/core/src/run-slots.ts`), and a task's position is saved with its next run or gate (`commitTaskStep`).
- Limits of 1 and 2, a crash while stages wait, stopping one, and replies after a stage finished, failed or was stopped: `apps/cli/test/waiting-stages.test.ts`.
- Order and lent places: `packages/core/test/run-slots.test.ts`.
- A separate worker polling while a new Task is being linked must see no available Run until the server announces creation. Exercise both stores in `packages/core/test/task-creation-event-order.test.ts`.
- Stages that start at the same time get in line in the Blueprint's order, however slow the database is (`startInOrder` in `packages/core/src/orchestrator.ts`): `packages/core/test/run-limits.test.ts`. A model that never answers where a group begins can't hold up the stages after it for more than a minute (`packages/core/src/llm-judge.ts`).
- A repo's share of the places, for runs that follow its own factory: `packages/core/test/run-slots.test.ts` and `packages/core/test/run-limits.test.ts`.
- The transaction: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
