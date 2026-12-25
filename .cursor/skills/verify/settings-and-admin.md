# Settings and Admin

- The top bar holds only everyday links. `/settings` is the account page, and **Server factory** (`/settings/admin/factory`), **Repo secrets** (`/settings/admin/secrets`, admin-only when sign-in is on), **Scores**, **Benchmarks**, and **Analytics** are under `/settings/admin/*`.
- Old links (`/studio`, `/settings/admin/studio`, `/blueprints`, `/settings/admin/blueprint`, `/scores`, `/benchmarks`, `/analytics`, `/gates`, `/runs`, and `?tab=` / `?task=` / `?run=`) redirect through `resolveLegacyRoute`: `apps/web/test/control-plane-routes.test.ts`.
- Spend Analytics (`/settings/admin/analytics`), the Webhook Inspector on the Analytics page, server factory files API (`GET/PUT /api/v1/factory/files`), and snapshot files API (`packages/core/src/platform-api.ts`): `packages/core/test/platform-api.test.ts`.
- Admin-only `/api/v1/repo-secrets` and admin-only `PUT /api/v1/factory/files` RBAC: `packages/core/test/repo-secrets-api.test.ts`.
- All pages, redirects, Server factory (Overview, Blueprint, read-only Factory files), and role-by-role browser checks (`admin`, `operator`, `viewer`) on desktop and phone: `apps/web/e2e/control-plane.e2e.ts`.
