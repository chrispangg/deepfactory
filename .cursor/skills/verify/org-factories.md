# Organization default Factory definition, team overrides & resolution

## Storage & migrations

- SQLite DDL/column upgrades (`organization_factory_settings`, `team_factory_overrides`, `factory_resolution_json` on `tasks`, `blueprint_runs`, `runs`) and PostgreSQL `0027_org_team_factory_definitions_pg.sql` imported statically in `pg-client.ts`.
- Store parity for defaults (`allowTeamDefinitionOverride` false, no default), saving/clearing org default Factory definitions, team overrides, and pinned Task/Blueprint Run/Run resolution on SQLite + PostgreSQL: `packages/adapter-store-drizzle/test/org-factory.test.ts` (set `DEEPFACTORY_TEST_POSTGRES_URL` for PostgreSQL).

## Validation, resolution & pinning

- `packages/core/src/org-factory.ts` validates file maps with the Open Factory Spec `v0.2.0` compiler, normalizes `rootDir` for deterministic snapshot ids, saves snapshots via `saveFactoryVersion`, and resolves repo → Factory explicit (`definitionMode`/`definitionName`) → team override (only when organization `allowTeamDefinitionOverride` is on) → organization default → server/instance default; standalone private Factories (no organization) resolve to the server default unless they set an explicit definition.
- Org/team Factory definition APIs (`GET/PUT/PATCH /api/v1/organizations/:id/factory`, `GET/PUT/PATCH/DELETE /api/v1/teams/:id/factory`, `/effective-factory` for organizations/teams/Factories), permissions (org member read vs org admin/instance admin write, non-member 403, team admin write only while toggle on, `TEAM_OVERRIDE_DISABLED` when off), `validateOnly` no-save/no-snapshot, compiler diagnostics, ignored stored override behavior, precedence, standalone private Factory server-default rule, and Task/Run `factoryResolution` pinning/inheritance: `packages/core/test/org-factories.test.ts`.
- Factory list/detail, Task, Blueprint Run and Agent Run payloads expose effective definition/source/reason; DirectCoordinatorTurnRunner resolves the Factory definition through the CLI callback (`packages/core/src/coordinator-runner.ts`, `apps/cli/src/cli.ts`).
- Control Plane UI `/settings/factories` organization default Factory definition editor, **Allow teams to override** toggle, disabled/enabled team override editor, effective Factory display, and `/manager` effective Factory header/settings/run panel: `apps/web/e2e/org-factories.e2e.ts` with real Chromium screenshots under `docs/prototypes/p2-3-org-factories/`.

## Known limits

- Team overrides are refused or ignored while `allowTeamDefinitionOverride` is off; stored overrides are preserved for later re-enable.
- Organization/team Factory definition updates only reach the server instance handling the write (same single-writer behavior as `PUT /api/v1/factory/files`).
