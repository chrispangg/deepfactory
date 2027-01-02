# Stop, retry and task limit

- In `apps/cli/test/stop-and-retry.test.ts`, a server picks up a saved Blueprint default between attempts. An explicit deployment ceiling survives both zero and larger retry overrides. Run with PostgreSQL enabled to check both stores.

- `stopTask`, `retryTask` and `getTaskUsage` in `packages/core/src/orchestrator.ts`, `packages/core/src/task-limit.ts`, canonical `POST /api/v1/runs/:id/{cancel,retry}` and legacy `POST /api/tasks/:id/{cancel,retry}` plus `deepfactory task cancel|retry`.
- Retrying each kind of failure without earlier stages, stopping with child runs, at an approval, against an answer and from another process, crashes around both, a worker limit of 1, and limits with child runs: `apps/cli/test/stop-and-retry.test.ts`.
- The transactions: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
- Stop removes the task's containers and networks on real Docker: `apps/cli/test/docker-blueprint.test.ts`.
- The chat's Stop, Continue and Try again: `apps/web/e2e/stop-and-retry.e2e.ts`.
