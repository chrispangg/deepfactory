# Settings and Admin

- The top bar holds only everyday links. `/settings` is the account page, and Blueprint, Studio, Scores, Benchmarks and Analytics are under `/settings/admin/*`.
- Old links redirect through `resolveLegacyRoute`: `apps/web/test/control-plane-routes.test.ts`.
- Spend Analytics (`/settings/admin/analytics`), the Webhook Inspector on the Analytics page, and the snapshot files API (`packages/core/src/platform-api.ts`): `packages/core/test/platform-api.test.ts`.
- The pages in the browser: `apps/web/e2e/control-plane.e2e.ts`. Factory Studio has its own file, [factory-studio.md](factory-studio.md).
