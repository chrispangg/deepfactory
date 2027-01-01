---
name: deepfactory-conventions
description: DeepFactory monorepo invariants and only the observed pitfalls for contributions.
---
# DeepFactory Conventions

- **Bulletproof React imports (`apps/web/src/`):** Strict unidirectional imports `shared` (`src/components/`, `src/lib/`, `src/types/`) -> `features` (`src/features/<feature>/`) -> `app` (`src/app/`). Never import across features; promote shared code to `shared`. Zero barrel files (`index.ts` / `index.tsx`) anywhere under `apps/web/src/`. Run `bun run imports:check`.
- **Database migration parity:** Keep PostgreSQL and SQLite in lockstep. Add the PG SQL file under `packages/adapter-store-drizzle/drizzle/*_pg.sql`, mirror it in `packages/adapter-store-drizzle/src/sqlite-store.ts`, statically import the PG file in `packages/adapter-store-drizzle/src/pg-client.ts` (required for one-file CLI builds), and use PostgreSQL `$n` placeholders. Check/renumber the migration number against latest `origin/main` before committing.
- **CLI command allowlist:** When adding a CLI command, also add it to the allowlist in `deploy/docker/entrypoint.sh` (tested by `apps/cli/test/entrypoint.test.ts`).
- **Docs with every feature:** Update the matching Fumadocs MDX pages under `apps/web/content/docs/` per root `AGENTS.md`, and register new pages in the folder's `meta.json`. For UI changes, commit real browser screenshots (Playwright/Chromium), not mockups.
- **Git and PR hygiene:** Sign commits for DCO with `git commit -s`. Never touch `BUN_BE_BUN=1` in `packages/adapter-sandbox-docker/src/sandbox-network.ts` or remove compatibility aliases (`specfoundry`, `SPECFOUNDRY_*`, `/srv/specfoundry`). Write the PR body with the repository's `.agents/skills/pr/SKILL.md` template.
