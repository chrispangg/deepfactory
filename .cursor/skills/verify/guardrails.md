# Sign-in, roles, redaction and run budgets

- API key and `sf_session` cookie auth with RBAC (`admin`, `operator`, `viewer`), secret redaction, and per-run token/USD budget caps (`packages/core/src/auth-guardrails.ts`): `packages/core/test/auth-guardrails.test.ts`.
- How tokens are counted is in [model-keys.md](model-keys.md).
- CPU, memory, disk and time limits are in [sandboxes.md](sandboxes.md).
- A whole task's limit is in [blueprint-stop-retry-limits.md](blueprint-stop-retry-limits.md).
