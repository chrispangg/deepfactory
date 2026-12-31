# Blueprint approvals and conditions

- Every gate on a stage or group, conditions on starts and group exits, and send-backs: `apps/cli/test/approvals.test.ts` (real servers with keywords and a stand-in model, the CLI, crashes around an approval, tasks from earlier versions). Set `DEEPFACTORY_TEST_POSTGRES_URL` to run them on PostgreSQL too.
- How answers and conditions pick a stage: `packages/core/test/blueprint-routing.test.ts`.
- The browser: `apps/web/e2e/approvals.e2e.ts` with `apps/web/e2e/approvals-factory`.
- Real-server tests share `apps/cli/test/blueprint-host.ts`.
- Unified `POST /api/v1/runs/:id/cancel` and `/retry` resolve Blueprint Runs; SSE schema 2 emits `blueprint_run_updated` for gate/state changes and schema 1 keeps legacy `task_updated`: `packages/core/test/task-run-unification.test.ts`, `packages/core/test/workspace-api.test.ts`.
- Remote `deepfactory gate list`/`gate respond` + `inbox` and `GET /api/gates` status/factory/task/run filters + cursor, with manager/approver permission separation and no auto-approve; local gate mode preserved: `apps/cli/test/factory-cli.test.ts`, `packages/core/test/factory-scoped-access.test.ts`.
