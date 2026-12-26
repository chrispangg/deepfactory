Investigate the user's request in the DeepFactory repository (`chrispangg/deepfactory`) and produce a concise, decision-ready implementation plan.

## Required Outputs

1. **Affected packages & files:** Exact paths under `packages/`, `apps/cli/`, `apps/web/`, `deploy/`, or `factory/` that need changes.
2. **Design & root cause:** Clear explanation of the approach, reusing existing helpers and patterns.
3. **Invariant & risk check:**
   - Does this touch `apps/web/src/` (Bulletproof React + Variant A design tokens)?
   - Does this touch DB schemas (PostgreSQL `packages/adapter-store-drizzle/src/pg-client.ts` + SQLite `sqlite-store.ts` sync)?
   - Does this touch auth/RBAC, repo-factory limits, or Docker sandbox networking (confirming `BUN_BE_BUN=1` in `packages/adapter-sandbox-docker/src/sandbox-network.ts` stays untouched)?
   - Does this preserve backwards-compatibility aliases (`specfoundry`, `SPECFOUNDRY_*`, `/srv/specfoundry`)?
4. **Docs checklist:** Exact MDX pages under `apps/web/content/docs/` (and `README.md` / `.cursor/skills/verify/*.md` if applicable) to update in the same PR.
5. **Verification plan:** Unit/integration tests to add or update, plus commands (`bun run imports:check`, `bun run build:web && bun run build:cli`, `bun run verify`).
