# Organization factories, team overrides & resolution

## Storage & migrations

- SQLite DDL/column upgrades (`organization_factory_settings`, `team_factory_overrides`, `tasks.factory_resolution_json`, `runs.factory_resolution_json`) and PostgreSQL `0024_org_team_factories_pg.sql` imported statically in `pg-client.ts`.
- Store parity for defaults (`allowTeamFactoryOverride` false, no factory), saving/toggling/clearing org defaults, team overrides, and pinned task/run resolution on SQLite + PostgreSQL: `packages/adapter-store-drizzle/test/tenancy.test.ts` (set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL).

## Validation, resolution & pinning

- `packages/core/src/org-factory.ts` validates file maps with the Open Factory Spec `v0.2.0` compiler, normalizes `rootDir` for deterministic snapshot ids, saves snapshots via `saveFactoryVersion`, and resolves repo → workspace choice → team override → organization default → instance default (personal spaces always instance default).
- Org/team factory editor APIs (`GET/PUT/PATCH /api/v1/organizations/:id/factory`, `GET/PUT/PATCH/DELETE /api/v1/teams/:id/factory`, `.../effective-factory` and `GET /api/v1/workspaces/:id/effective-factory`), permissions (org member read vs org admin write, non-member 403, team admin write only while toggle on, `TEAM_OVERRIDE_DISABLED` when off), `validateOnly` no-save/no-snapshot, compiler diagnostics, toggle-ignores-saved-override behavior, repo/team/org/instance precedence, personal-space instance fallback, and task/run `factoryResolution` pinning: `packages/core/test/org-factory.test.ts`.
- Workspace list/detail and task/run detail/factory payloads expose effective factory + reason; the Factory Manager resolver uses the same org/team/personal precedence (`packages/core/src/coordinator-runner.ts`, `apps/cli/src/cli.ts`).
- Control Plane UI `/settings/workspaces` org default factory file editor, allow-team-override toggle, disabled/enabled team override editor, workspace effective factory, and `/manager` workspace settings effective factory: `apps/web/e2e/org-factory.e2e.ts` with real Chromium screenshots under `docs/prototypes/phase2-factories/`.

## Known limits

- Team overrides are refused or ignored while `allowTeamFactoryOverride` is off; stored overrides are preserved for later re-enable.
- Organization/team factory updates only reach the server instance handling the write (same single-writer behavior as `PUT /api/v1/factory/files`).
