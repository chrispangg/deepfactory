Implement the approved plan in the DeepFactory repository (`chrispangg/deepfactory`).

## Requirements

1. Follow the approved scope tightly—avoid unrelated refactors or formatting churn.
2. Add or update unit and integration tests covering happy paths, edge cases, and compatibility guarantees.
3. Follow every DeepFactory invariant:
   - `apps/web/src/` unidirectional Bulletproof React layers (`shared` -> `features` -> `app`), zero cross-feature imports, zero barrel files, and Variant A design tokens.
   - Keep PostgreSQL (`packages/adapter-store-drizzle/src/pg-client.ts` + `drizzle/*_pg.sql`) and SQLite (`packages/adapter-store-drizzle/src/sqlite-store.ts`) migrations in lockstep if schemas change.
   - Keep `BUN_BE_BUN=1` in `packages/adapter-sandbox-docker/src/sandbox-network.ts` and backwards-compatibility aliases (`specfoundry`, `SPECFOUNDRY_*`, `/srv/specfoundry`) intact.
4. Update the corresponding Fumadocs pages under `apps/web/content/docs/` (and register any new page in its folder's `meta.json`).
5. Install dependencies and run the real checks (`bun run imports:check`, `bun run build:web && bun run build:cli`, targeted `bun test`, `bun run docs:check`) and report concrete outputs — see the `sandbox-tooling` skill for Bun and Playwright Chromium setup.
6. For UI changes, include real before/after browser screenshots in the PR body; do not substitute mockups unless a browser genuinely cannot be installed.
