Review the implemented diff and run the full DeepFactory verification gate before pull request delivery.

## Verification Steps

1. Inspect `git status` and `git diff` for unintended edits, tracked secrets, `.env*` files, or `.db` artifacts.
2. Confirm protected invariants:
   - `apps/web/src/` passes `bun run imports:check` with zero cross-feature imports and zero barrel files; UI follows Variant A design tokens.
   - Any database schema edit updates both PostgreSQL (`packages/adapter-store-drizzle/src/pg-client.ts` + `drizzle/*_pg.sql`) and SQLite (`sqlite-store.ts`).
   - `BUN_BE_BUN=1` in `packages/adapter-sandbox-docker/src/sandbox-network.ts` and `specfoundry` / `SPECFOUNDRY_*` / `/srv/specfoundry` aliases remain intact.
3. Run:
   - `bun run imports:check`
   - `bun run build:web && bun run build:cli`
   - `bun run verify`
   - If `apps/web/next.config.mjs`, docs routes, or API routes changed: `NEXT_OUTPUT=standalone bun run build:web && bun run build:web`.
4. Confirm whether the change touches database migrations, auth/RBAC guardrails, or Docker sandbox networking so `sensitive_change_signoff` triggers when warranted.
5. Report exact pass/fail status and any issues that require looping back to `implement`.
