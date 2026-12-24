# Blueprint approvals and conditions

- Every gate on a stage or group, conditions on starts and group exits, and send-backs: `apps/cli/test/approvals.test.ts` (real servers with keywords and a stand-in model, the CLI, crashes around an approval, tasks from earlier versions). Set `SPECFOUNDRY_TEST_POSTGRES_URL` to run them on PostgreSQL too.
- How answers and conditions pick a stage: `packages/core/test/blueprint-routing.test.ts`.
- The browser: `apps/web/e2e/approvals.e2e.ts` with `apps/web/e2e/approvals-factory`.
- Real-server tests share `apps/cli/test/blueprint-host.ts`.
