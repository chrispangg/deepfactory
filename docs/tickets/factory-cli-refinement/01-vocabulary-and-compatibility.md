# Ticket 1 — Vocabulary foundation: Factory, Task, Blueprint Run (with compatibility)

**Depends on:** none. **Blocks:** tickets 2–7.
**Suggested execution:** Cloud Agent Run; large mechanical surface — split into follow-up fixes only if blocked.

## Goal

Rename the domain vocabulary across protocol, storage, HTTP/SSE API, web client/types, and CLI references, with a clean data migration and backward-compatible aliases:

- **Workspace → Factory** (the grouping object: `0..N` repos, goal/instructions, Library, Task board, default hosted manager chat).
- **ProjectTask → Task** (the real work item; `DF-N` keys).
- **Task (Blueprint execution) → Blueprint Run** (`kind: "blueprint"` execution object; Blueprint remains the definition in `factory.yaml`).
- **ProjectDocument / Workspace Library → Library Document / Factory Library**.

No behavioral redesign of task/run links happens here (that is ticket 2). Keep the existing legacy `/api/tasks` route behavior working as a Blueprint route; ticket 2 adds unified `/api/v1/runs` support. This ticket must leave the repo green and shipping.

## Agreed terminology (must be reflected in names and docs)

- **Factory** = grouping object (was Workspace).
- **Factory definition** = Open Factory Spec `factory.yaml` + `factory/` bundle. Never call the grouping object a “factory definition”.
- **Sandbox workspace / checkout** = the git working tree inside a sandbox. **Do not rename** `workspaceDir`, `workspaceSnapshotKey`, `WorkspaceSnapshotBundle`, snapshot paths, or “shared workspace” subagent wording; those are not the Factory object.
- **Task** = board work item; **Blueprint** = multi-stage definition; **Blueprint Run** = an execution of a Blueprint; **Run** = an agent or Blueprint execution (unified externally in ticket 2).
- **Factory Manager** = role/capability + hosted default manager chat per Factory.
- **Factory Library** = versioned documents (`MEMORY.md`, `preferences.md`, `docs/*`, `plans/*`, `internal/*`, `media/*`); API resource remains `/documents`.

Deliberate exceptions to keep unchanged for compatibility in this ticket:

- IDs stay stable: `ws-*`, `ptask-*` (with keys `DF-N`), `task-*` (Blueprint runs), `run-*`.
- Budget identifiers stay unchanged: `maxTaskTokens`, `maxTaskCostUsd`, `--max-task-tokens`, `--max-task-cost-usd`, `TaskBudget` field names; document that they cap a Blueprint Run.
- Benchmark tasks (`benchmarks/<suite>/tasks/*.yaml`, `BenchmarkTask`, `taskSlug`) are Open Factory Spec vocabulary and stay “benchmark tasks”.
- `FactorySource` type name stays; it describes where a Factory **definition** came from. Rename fields listed below but not the shared type.

## Naming contract

### Protocol / TypeScript (`packages/protocol/src/ports.ts`, web API types)

Rename and update every consumer so `bun run typecheck` passes:

| Current | New |
|---|---|
| `WorkspaceRecord`, `WorkspaceStatus`, `WorkspaceListFilter`, `WorkspaceUpdatePatch`, `WorkspaceMessageRecord`, `WorkspaceMessageRole` | `FactoryRecord`, `FactoryStatus`, `FactoryListFilter`, `FactoryUpdatePatch`, `FactoryMessageRecord`, `FactoryMessageRole` |
| `WorkspaceFactoryChoice` | `FactoryDefinitionMode` (`"auto" \| "repo" \| "server"`) |
| `WorkspaceRecord.factoryChoice` | `FactoryRecord.definitionMode` |
| `WorkspaceRecord.factoryName` | `FactoryRecord.definitionName` |
| `WorkspaceRecord.factorySource` / `RunRecord.factorySource` / `BlueprintRunRecord.factorySource` | `definitionSource` (same `FactorySource` type) |
| `workspaceId` on all records (`RunRecord`, `BlueprintRunRecord`, `UserQuestionRecord`, `ProjectTaskRecord`, `ProjectDocumentRecord`, events payloads, coordinator events) | `factoryId` |
| `ProjectTaskRecord`, `ProjectTaskStatus`, `ProjectTaskPriority`, `ProjectTaskPrRef`, `ProjectTaskCreateInput`, `ProjectTaskUpdatePatch`, `ProjectTaskListFilter` | `TaskRecord`, `TaskStatus`, `TaskPriority`, `TaskPrRef`, `TaskCreateInput`, `TaskUpdatePatch`, `TaskListFilter` |
| `TaskRecord`, `TaskStatus`, `TaskStep`, `TaskRetry` (Blueprint execution FSM) | `BlueprintRunRecord`, `BlueprintRunStatus`, `BlueprintRunStep`, `BlueprintRunRetry` |
| `taskId` on `RunRecord`, `GateRecord`, `UserQuestionRecord`, `EventRecord`, `ScoreRecord`, `MissingScoreRecord` (Blueprint execution foreign key) | `blueprintRunId` (legacy response shapes on `/api/tasks...` / `/api/v1/workspaces...` map it back to `taskId`) |
| `TaskSessionRecord` | `BlueprintRunSessionRecord` (concept stays “Blueprint run worker session”) |
| `ProjectDocumentRecord`, `ProjectDocumentRevisionRecord`, `ProjectDocumentAuthorKind`, `ProjectDocument*Input/Filter` | `LibraryDocumentRecord`, `LibraryDocumentRevisionRecord`, `LibraryDocumentAuthorKind`, `LibraryDocument*Input/Filter` |
| `CoordinatorEventBatch.workspace` / `CoordinatorEventRecord.workspaceId` | `factory` / `factoryId` |
| `WorkspaceDetailResponse`, `CreateWorkspaceRequest`, `UpdateWorkspaceRequest` (web types) | `FactoryDetailResponse`, `CreateFactoryRequest`, `UpdateFactoryRequest` |

Keep `factorySnapshotId` / `FactorySnapshotRecord` / `factory_snapshots` names in this ticket; docs call them “factory definition snapshots”. `ProjectTask` names must disappear from public types; do not leave aliases in protocol except where a ticket explicitly requires runtime compatibility.

**HMAC run-scoped token compatibility:** keep the run-scoped MCP token secret/format working; accept both legacy `workspaceId` and new `factoryId` claims during the compatibility window (mint new tokens with `factoryId`, verify both), so in-flight run/coordinator tokens survive a server upgrade.

### Storage (`packages/adapter-store-drizzle`, SQLite + PostgreSQL)

Rename tables and columns and maintain both fresh installs and upgrades of existing databases:

- Tables:
  - `workspaces` → `factories`
  - `workspace_messages` → `factory_messages`
  - old `tasks` (Blueprint execution) → `blueprint_runs`
  - `project_tasks` → `tasks` (board tasks; keep `next_task_seq` on factories)
  - `task_sessions` → `blueprint_run_sessions`
  - `project_documents` → `library_documents`
  - `project_document_revisions` → `library_document_revisions`
- Columns:
  - `workspace_id` → `factory_id` on every table that has it (`coordinator_events`, `blueprint_runs`, `runs`, `user_questions`, `tasks`, `library_documents`).
  - On `factories`: `factory_choice` → `definition_mode`, `factory_name` → `definition_name`, `factory_source_json` → `definition_source_json`.
  - On Blueprint-run-backed tables (`blueprint_runs`, `blueprint_run_sessions`, `runs.task_id`, `gates.task_id`, `user_questions.task_id`, `events.task_id`, `scores.task_id`, `missing_scores.task_id`): rename Blueprint `task_id` columns to `blueprint_run_id` and update indexes/FKs/raw SQL. Keep benchmark trial `task_slug`, `benchmark_runs`, etc. unchanged.
  - On `tasks` (board): `linked_task_ids_json` → `linked_blueprint_run_ids_json` for this ticket (ticket 2 unifies links into `linked_run_ids_json`). Update `pr_refs_json` etc. only if types require; retain data.
  - On `runs` / `blueprint_runs`: `factory_source_json` → `definition_source_json`, `factory_name` → `definition_name` where it denotes the definition name (keep `factory_snapshot_id`).
- Rename associated indexes to the new table names.
- Update `StateStore` methods/types (`createWorkspace` → `createFactory`, `listWorkspaces` → `listFactories`, `getWorkspace` → `getFactory`, `updateWorkspace` → `updateFactory`, `appendWorkspaceMessage`/`listWorkspaceMessages` → `appendFactoryMessage`/`listFactoryMessages`, `attachRunToWorkspace`/`attachTaskToWorkspace`/`listTasksForWorkspace` etc. to factory/Blueprint run equivalents, `createProjectTask`/`listProjectTasks`/`getProjectTask`/`updateProjectTask`/`deleteProjectTask` → `createTask`/`listTasks`/`getTask`/`updateTask`/`deleteTask`, `createTask` for Blueprints → `createBlueprintRun`, etc.). Update every adapter implementation (`sqlite-store.ts`, `pg-store.ts`), `workspace-library.ts` (rename exported `WorkspaceLibrary`/`WorkspaceLibraryError` etc. -> `FactoryLibrary`/`FactoryLibraryError`; keep quotas config keys in `runtime.yaml` unchanged), `project-task-sync.ts` names, `orchestrator.ts`, `cloud-agent-runner.ts`, `coordinator-*`, `multi-agent-mcp.ts`, `server.ts`, CLI/web callers.
- Artifact keys: new Library writes use `factories/<factoryId>/blobs/<sha256>`; existing rows keep their stored `blobKey`, so no blob migration is required. Update `workspaceLibrary` config variable names/options carefully (`workspaceStoreQuotas` may stay in runtime config to avoid breaking `runtime.yaml`; internal names can be renamed with a config alias). Do not break `runtime.yaml` keys.

**PostgreSQL migration:** add `packages/adapter-store-drizzle/drizzle/0021_factory_vocabulary_pg.sql`, idempotent (`DO $$ ... IF EXISTS ...` guards for renames, fresh `CREATE TABLE IF NOT EXISTS` DDL for a new DB), and update bundled migration loading/tests. Run migrations on a seeded pre-0021 database and twice for idempotency.

**SQLite migration:** update `SQLITE_DDL` and add an upgrade path in `SqliteStateStore` that detects legacy tables/columns on an existing DB file and renames them transactionally (order: old `tasks` → `blueprint_runs` before `project_tasks` → `tasks`; handle FKs/indexes/columns safely). Test fresh in-memory DB and an upgraded legacy DB that seeds rows in workspaces/project_tasks/tasks/documents and reads them back with new names.

### HTTP routes (`packages/core/src/server.ts`)

Canonical routes:

- `/api/v1/factories` (GET list, POST create)
- `/api/v1/factories/:id` (GET detail, PATCH update; archive via status, no DELETE)
- `/api/v1/factories/:id/messages` (POST)
- `/api/v1/factories/:id/attach` (POST)
- `/api/v1/factories/:id/stream` (GET SSE)
- `/api/v1/factories/:id/promote-factory-pr` (POST)
- `/api/v1/factories/:id/tasks` and `/api/v1/factories/:id/tasks/:taskIdOrKey` (GET/POST, GET/PATCH/DELETE) — board Task API
- `/api/v1/factories/:id/documents` (+ `/content`, revisions, rollback) — Factory Library API
- `/api/events/stream`: accept `factoryId` filter; keep `workspaceId` filter as legacy alias.

Request bodies on canonical routes accept both new field names and legacy aliases where sensible (`definitionMode`/`factoryChoice`, `definitionName`/`factoryName`, `factoryId`/`workspaceId`, `linkedRunIds`? no change yet). Responses on canonical routes use new names.

**Legacy compatibility:**

- `/api/v1/workspaces...` routes stay mounted as aliases to the same handlers, with `Deprecation: true` + `Link: </api/v1/factories...>; rel="successor-version"` headers and response bodies in the legacy envelope (`workspace`, `workspaceId`, etc. mapped from new records) so existing clients keep working. Invalid `code` values in conflicts become `FACTORY_VERSION_CONFLICT` on canonical routes while legacy route keeps `WORKSPACE_VERSION_CONFLICT` (or add both codes? Keep old code on legacy path).
- Legacy error messages on legacy paths may stay “Workspace …”; canonical paths use “Factory …”. New canonical errors use new `code`s (`TASK_VERSION_CONFLICT`, `LIBRARY_DOCUMENT_VERSION_CONFLICT`; old aliases keep old codes on legacy paths).
- `/api/tasks` (Blueprint) stays behavior- and shape-compatible in this ticket (`{ task, ... }`), internally backed by `BlueprintRunRecord`; add a `Deprecation: true` header pointing to the unified run API that ticket 2 will add. Old `/api/tasks/:id/...` remain until ticket 2/5 aliases settle.
- **SSE:** introduce `?schema=2` on `/api/events/stream` and factory streams. Default (`schema=1` / absent) emits legacy event names (`workspace_updated`, `workspace_message_updated`, `project_task_updated`, `project_document_updated`, legacy `task_updated` for Blueprint runs, legacy `workspaceId` fields). `schema=2` emits canonical events: `factory_updated`, `factory_message_updated`, `task_updated` (board Task), `library_document_updated`, `blueprint_run_updated` (Blueprint runs), `run_updated`, plus existing gate/question/event frames with `factoryId`/`blueprintRunId` fields. Update `apps/web` to open streams with `schema=2` and listen to the new names. Document the schema switch in REST docs.

### Web client/types and CLI references

- Update `apps/web/src/types/api.ts`, `apps/web/src/lib/api-client.ts`, `lib/sample-data.ts`, `app/provider.tsx`, and all components purely enough to compile with renamed types/endpoints and `schema=2` SSE. **Do not do the user-facing copy/layout rename here** — ticket 6 handles labels, dialogs, UI copy, and screenshots. It is fine for labels to temporarily still say “Workspace” if the code compiles and tests pass; update route/API calls to canonical factory paths.
- Update `apps/cli/src/**` imports/usages to renamed protocol/web types so the CLI compiles and existing commands keep working; do not add new CLI commands or the new `--factory` semantics here (tickets 4/5).
- Update `packages/core/src/coordinator-tools.ts` tool implementations/descriptions enough to compile and use new types/names (`workspace` → `factory`); keep tool names stable until ticket 2 renames Blueprint run tools. Update prompt-injection strings/docs mentions in manager prompt assembly.
- Update `factory/runtime.yaml`/examples only if variable/type references changed; do not rename config keys.

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, `.cursor/skills/verify/stores-and-secrets.md`, `.cursor/skills/verify/factory-manager.md`, `.cursor/skills/verify/remote-clients.md`, `.cursor/skills/verify/spec-and-cli.md`, `docs/CLOUD_AGENT_RUNS.md`, `docs/specs/blueprint-worker-sessions.md`.

Primary code: `packages/protocol/src/ports.ts`, `packages/adapter-store-drizzle/src/{sqlite-store,pg-store,schema-sqlite,schema-pg}.ts`, `packages/adapter-store-drizzle/drizzle/0021_*.sql`, `packages/core/src/{server,workspace-library,project-task-sync,orchestrator,cloud-agent-runner,coordinator-loop,coordinator-runner,coordinator-tools,multi-agent-mcp,user-questions}.ts`, `apps/web/src/types/api.ts`, `apps/web/src/lib/{api-client,sample-data}.ts`, `apps/web/src/app/provider.tsx`, `apps/web/src/features/**` mechanical type imports, `apps/cli/src/**` mechanical type imports, tests across `packages/adapter-store-drizzle/test`, `packages/core/test`, `apps/cli/test`, `apps/web/test`/`e2e` for renamed fixtures.

## Acceptance criteria

- [ ] No public protocol/type/table/column uses “Workspace” for the grouping object, “ProjectTask” for Tasks, or “Task” for Blueprint executions (except deliberate compatibility fields/routes/SSE schema 1 and sandbox-workspace/budget/benchmark exceptions listed above).
- [ ] Fresh SQLite and PostgreSQL databases create the new schema; upgrading seeded pre-0021/legacy SQLite and PostgreSQL databases preserves all rows and relationships; migrations are idempotent.
- [ ] Canonical `/api/v1/factories...` routes work; legacy `/api/v1/workspaces...` aliases return legacy-compatible envelopes and deprecation headers; canonical errors use new codes.
- [ ] `/api/tasks` legacy Blueprint route still works with current response shape and tests pass.
- [ ] SSE schema 1 preserves legacy event names; schema 2 emits canonical events; web app uses schema 2 and receives updates.
- [ ] Existing CLI commands still work (type rename only), and `bun run typecheck` + full tests pass.
- [ ] Library documents write new artifact keys under `factories/<factoryId>/...`; existing stored rows still resolve.

## Verification and PR evidence

- Run targeted tests: adapter store fresh+upgrade tests (SQLite and PG), core server/route/SSE tests, web tests, CLI tests.
- Run `bun install --frozen-lockfile`; source `~/.specfoundry-services.env` so PostgreSQL/Docker tests run; run `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:cli`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and `bun run verify` if feasible (include exact output).
- Run `(cd apps/web && npx @fumadocs/cli@latest agent)`; fix warnings.
- Update mapped docs in the same branch: `apps/web/content/docs/(user-guide)/reference/rest-api.mdx`, `developers/protocol-ports.mdx`, `developers/plugins/state-artifact-secrets.mdx`, `developers/extending-control-plane.mdx`, `(user-guide)/cloud-runs/factory-manager.mdx`, `(user-guide)/cloud-runs/multi-agent-orchestration.mdx`, `(user-guide)/concepts/blueprints-and-gates.mdx`, `(user-guide)/concepts/cloud-agent-runs.mdx`, `(user-guide)/index.mdx`, `(user-guide)/reference/cli.mdx` (only mechanical mentions; CLI reference rewrite lands in tickets 4/5), `self-hosting/security-and-networking.mdx`, `self-hosting/runtime-yaml.mdx`, `developers/contributing.mdx` if README/demo touched. Also update matching `.cursor/skills/verify/*.md` files (stores-and-secrets, factory-manager, remote-clients, spec-and-cli).
- Commit with `git commit -s`; do not push/merge. Report exact test commands/results, migration coverage, and any follow-up conflicts found for ticket 2.
