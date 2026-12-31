# Factory versions

- A run keeps the factory it started with, and an admin update via `PUT /api/v1/factory/files` reaches whatever starts next (`packages/core/src/factory-version.ts`, `findFactoryVersion` in `packages/core/src/cloud-agent-runner.ts`).
- The factory changes while real servers work, followed by a reply, a retry, a crash, a restart, a child run, an automation, and a reply to a run from an earlier version: `apps/cli/test/factory-version.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
- No secret values in a saved version, `spawnableBy`, and pinned source files served by `GET /api/tasks/:id/factory` and `GET /api/v1/runs/:id/factory`: `packages/core/test/factory-version.test.ts` and `packages/core/test/repo-factories.test.ts`.
- Databases from before runs had a version: `packages/adapter-store-drizzle/test/task-step.test.ts`.

Hook files aren't part of a version. No test covers a schedule saved while the server runs. Going back to an earlier release needs a check by hand: start a run, then reply to it with the older release on the same database.

- Tasks, Blueprint Runs and Agent Runs also pin `factoryResolution` (source, reason, factory name, snapshot id) resolved through organization/team/Factory precedence; changing an organization default or team override does not rewrite existing pinned resolutions, and child/stage runs inherit their parent/Blueprint Run resolution: `packages/core/test/org-factories.test.ts`.
