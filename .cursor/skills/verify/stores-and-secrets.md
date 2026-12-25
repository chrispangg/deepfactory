# Stores and secrets

- `packages/adapter-secrets-env` conformance tests.
- `LocalFsArtifactStore` conformance and path traversal, `SqliteStateStore` persistence and leases, the Postgres Drizzle DDL migrations, and `PgStateStore` (`FOR UPDATE SKIP LOCKED` multi-replica leases + `pg_notify` + `ON CONFLICT` webhook deduplication): `packages/adapter-store-drizzle/test/store.test.ts`.
- Transactions that move a task or claim a run: `packages/adapter-store-drizzle/test/task-step.test.ts`. Set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL too.
