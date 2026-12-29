# Stores and secrets

- `packages/adapter-secrets-env` conformance tests.
- `LocalFsArtifactStore` conformance and path traversal, `SqliteStateStore` persistence and leases, the Postgres Drizzle DDL migrations (including `0017_foreman_workspaces_pg.sql` and `0018_workspace_tasks_and_library_pg.sql` fresh + upgrade idempotency, and `_deepfactory_migrations` schema-hash fast-path skipping), Factory Manager workspace CRUD/optimistic versioning/wake-event deduplication/concurrent `claimNextCoordinatorBatch` leasing (`FOR UPDATE SKIP LOCKED` on Postgres, WAL transactions on SQLite), and `PgStateStore` (`FOR UPDATE SKIP LOCKED` multi-replica leases + `pg_notify` + `ON CONFLICT` webhook deduplication): `packages/adapter-store-drizzle/test/store.test.ts`.
- Factory Manager `/api/v1/workspaces` REST API, RBAC, `SecretRedactor`, optimistic `409`, SSE streams, `PgEventBusBridge` forwarding, and `coordinator.enabled` feature gating: `packages/core/test/workspace-api.test.ts`.
- Transactions that move a task or claim a run: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
