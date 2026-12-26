---
name: deepfactory-conventions
description: DeepFactory monorepo conventions, Bulletproof React & Variant A UI rules, migration parity, protected invariants, and verification commands.
---
# DeepFactory Codebase Conventions

Apply these rules on every DeepFactory (`chrispangg/deepfactory`) task:

## Runtime & Workspace Layout
- **Monorepo:** Bun workspaces (`packages/*`, `apps/*`, `demo`, `apps/site`).
- **Toolchains:** Bun `>= 1.4` for backend, CLI, and tests; Node.js `>= 22` for building `apps/web` (Next.js 16 + Fumadocs MDX).
- **Single-port serving (`4310`):** Default `NEXT_OUTPUT=export` builds static files to `apps/web/out`, served by `packages/core/src/server.ts` alongside `/api/*`, `/api/v1/*`, `/webhooks/*`, and SSE streams.

## `apps/web/src/` Bulletproof React & Variant A Design System
- Strict unidirectional imports:
  `shared` (`src/components/`, `src/lib/`, `src/types/`) -> `features` (`src/features/<feature>/`) -> `app` (`src/app/`)
- Zero cross-feature imports (`src/features/<a/>` must never import from `src/features/<b/>`; promote shared code to `shared`).
- Zero barrel files (`index.ts` / `index.tsx`) anywhere under `apps/web/src/`.
- Use query parameters (e.g. `/chat?id=...`) rather than unenumerable dynamic segments for static-export Control Plane deep links.
- Variant A design tokens: monochrome (`#0a0a0a` dark default / `#f5f5f5` light mode), `2px` border radius, `1px` dividers, `Jersey 15` display, `IBM Plex Mono` mono, `Geist` sans, and `#ff4b2b` signal red reserved strictly for danger/live accents.
- Always run `bun run imports:check` after touching `apps/web/src/`.

## Database Migration Parity
- Whenever database tables or columns change, keep PostgreSQL and SQLite in lockstep:
  - Add the PostgreSQL SQL file under `packages/adapter-store-drizzle/drizzle/*_pg.sql` AND statically import it in `packages/adapter-store-drizzle/src/pg-client.ts` (required for compiled single-file CLI binaries).
  - Mirror the schema change in `packages/adapter-store-drizzle/src/sqlite-store.ts`.

## Protected Invariants (Do Not Break)
- **Never touch `BUN_BE_BUN=1`** in `packages/adapter-sandbox-docker/src/sandbox-network.ts`.
- **Keep backwards-compatibility aliases** intact (`specfoundry`, `SPECFOUNDRY_*`, `/srv/specfoundry`, explicit `--factory` / `--dir` / `DEEPFACTORY_FACTORY_DIR` / `SPECFOUNDRY_FACTORY_DIR` / `/factory` container mounts).
- **No hardcoded credentials:** All API keys, tokens, and secrets must come from environment variables or `.env.secrets`.

## Mandatory Docs-with-Every-Feature-Release
- Any user-facing or developer-facing change must update the matching MDX pages under `apps/web/content/docs/` (see the mapping table in root `AGENTS.md`) and register new pages in `meta.json`.
- Validate docs with `bun run docs:check` and `bun run docs:changed`.

## Verification Commands
- `bun run imports:check`
- `bun run build:web && bun run build:cli`
- `bun run verify`
- After touching `apps/web/next.config.mjs`, docs routes, or API routes: `NEXT_OUTPUT=standalone bun run build:web && bun run build:web`
