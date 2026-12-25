# Sign-in, roles, redaction and run budgets

- API key and `sf_session` cookie auth with RBAC (`admin`, `operator`, `viewer`), secret redaction, and per-run token/USD budget caps (`packages/core/src/auth-guardrails.ts`): `packages/core/test/auth-guardrails.test.ts`, plus admin-only enforcement on `/api/v1/repo-secrets` and `PUT /api/v1/factory/files` in `packages/core/test/repo-secrets-api.test.ts`.
- Sign-in without any keys (`packages/core/src/sign-in.ts`): `apps/cli/test/sign-in.test.ts` starts real servers on SQLite and PostgreSQL. A new server that other machines can reach makes an admin key and keeps it, one already in use stays open with a warning, and `SPECFOUNDRY_AUTH_ENABLED` decides either way. In the browser, `apps/web/e2e/control-plane.e2e.ts` checks the warning.
- CPU, memory, disk and time limits are in [sandboxes.md](sandboxes.md).
- How tokens are counted is in [model-keys.md](model-keys.md).
- A whole task's limit is in [blueprint-stop-retry-limits.md](blueprint-stop-retry-limits.md).
- Redaction also finds secrets split by terminal codes or invisible characters, raw or JSON-escaped, and leaves other output unchanged. The same test file covers it, with a speed check on large hostile output. It doesn't cover a secret split between two events, which still gets through.
