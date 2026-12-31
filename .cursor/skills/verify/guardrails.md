# Sign-in, roles, redaction and run budgets

- Better Auth accounts (Google/GitHub OAuth + email/password), first-admin bootstrap, invitation-only onboarding, personal API keys, sessions and admin Users APIs (`packages/core/src/accounts.ts`, `auth-guardrails.ts`, Drizzle auth tables): `packages/core/test/accounts.test.ts` and `apps/cli/test/sign-in.test.ts` (SQLite and PostgreSQL when `DEEPFACTORY_TEST_POSTGRES_URL` is set). Old `DEEPFACTORY_API_KEYS`, `/api/auth/login` and `admin-key` are removed; tests seed users + personal keys with `packages/core/test/auth-helpers.ts`.
- Roles: `admin` is the instance admin, `member` is a standard signed-in user, legacy `viewer` stays read-only. RBAC on admin-only routes (`/api/v1/providers*`, `/api/v1/repo-secrets`, `PUT /api/v1/factory/files`, `/api/v1/users*`, `/api/v1/invitations*`): `packages/core/test/accounts.test.ts`, `repo-secrets-api.test.ts`, `provider-credentials-api.test.ts`, `workspace-api.test.ts`.
- Browser sign-in gate, invitation acceptance (`/invite/<token>`), Account personal API keys/sessions/password, Admin Users page: `apps/web/e2e/control-plane.e2e.ts`, `onboarding.e2e.ts`, and screenshots under `docs/prototypes/better-auth/`.
- CPU, memory, disk and time limits are in [sandboxes.md](sandboxes.md).
- How tokens are counted is in [model-keys.md](model-keys.md).
- A whole task's limit is in [blueprint-stop-retry-limits.md](blueprint-stop-retry-limits.md).
- Redaction also finds secrets split by terminal codes or invisible characters, raw or JSON-escaped, personal/invite token shapes (`df_pat_`, `df_inv_`), and leaves other output unchanged. The same test file covers it, with a speed check on large hostile output. It doesn't cover a secret split between two events, which still gets through.
