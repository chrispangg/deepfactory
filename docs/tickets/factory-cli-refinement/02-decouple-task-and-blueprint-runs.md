# Ticket 2 — Decouple Task from Blueprint; unify Runs and Task links

**Depends on:** ticket 1 (Factory/Task/Blueprint Run vocabulary and storage renames).
**Blocks:** tickets 3–7.
**Suggested execution:** Blueprint run or Cloud Agent Run (multi-part API/domain change; sequence subtasks carefully).

## Goal

Decouple the board **Task** from the **Blueprint execution**, unify top-level executions externally as **Run** (`kind: "agent" | "blueprint"`), let a Task link to `0..N` Runs and `0..N` PRs, and keep Task creation non-triggering by default with an explicit optional start on creation.

Read `AGENTS.md` and `.cursor/skills/verify/SKILL.md` first. Ticket 1 gives you the canonical names: **Factory** (was Workspace), **Task** (was ProjectTask / `ptask-*` / `DF-N`), **Blueprint Run** (was Blueprint Task / `task-*` / `BlueprintRunRecord`), **Blueprint** (definition in `factory.yaml`), **Factory Library**.

## Canonical model and API contract

### Task model

`TaskRecord` on `/api/v1/factories/:factoryId/tasks` keeps existing fields and behavior, with links unified:

- Keep: `id` (`ptask-*`), `factoryId`, `taskKey` (`DF-N` retained), `parentTaskId?`, `title`, `description?`, `status` (`queued|in_progress|needs_you|in_review|done|cancelled`), `priority`, `tags`, `notes?`, `prRefs`, `version`, `createdAt`, `updatedAt`.
- Replace `linkedRunIds` + `linkedBlueprintRunIds`/legacy `linkedTaskIds` with **one** `linkedRunIds: string[]` containing **top-level** runs only:
  - Agent Run IDs (`run-*`) for standalone/child agent runs started for this Task; Blueprint stage runs (`run-*` with `blueprintRunId`) are **not** separately linked.
  - Blueprint Run IDs (`task-*` retained, kind blueprint).
- `prRefs: TaskPrRef[]` remains the task-level aggregate (many PRs). Auto-sync from linked runs and Blueprint final PR outcomes; manual create/update via API/CLI allowed. Dedupe by URL; preserve existing state/title/number/repo merge rules from `project-task-sync.ts` (renamed per ticket 1).
- Migration for existing DB rows: merge existing `linked_run_ids_json` + `linked_blueprint_run_ids_json` (dedup, preserve order) into `linked_run_ids_json`; drop/stop reading the old column (PostgreSQL migration + SQLite upgrade). Legacy API input `linkedTaskIds` accepted as a deprecated alias for Blueprint run IDs mapped into `linkedRunIds`; legacy `/api/v1/workspaces/...` responses may still expose `linkedTaskIds` derived from linked IDs whose kind is blueprint.

Task endpoints (`/api/v1/factories/:id/tasks`):

- `GET` list (support `status` CSV, `parentTaskId`, `tag`, `limit`, `cursor` when ticket 4 adds cursors; ticket 2 may add `kind` filter only if needed).
- `POST` create: body `{ title, description?, status?, priority?, parentTaskId?, tags?, notes?, linkedRunIds?, prRefs?, start? }`.
  - **Default (no `start`) creates only the Task; no Run, agent or Blueprint.** Existing behavior stays default.
  - Optional `start` triggers and links one top-level Run atomically with creation:
    ```json
    {
      "kind": "blueprint",
      "prompt": "optional; defaults to task title + description",
      "repo": { "...RunRepoSpec": true },
      "startStage": "optional blueprint stage",
      "budget": { "maxTaskTokens": 0, "maxTaskCostUsd": 0 }
    }
    ```
    or
    ```json
    {
      "kind": "agent",
      "prompt": "optional; defaults to task title + description",
      "worker": "implementer",
      "harness": "optional",
      "model": "optional",
      "reasoningLevel": "optional",
      "runner": "optional",
      "repo": { "...RunRepoSpec": true },
      "budget": { "maxRunTokens": 0, "maxRunCostUsd": 0 }
    }
    ```
    Validate factory/definition/worker/repo/startStage **before** creating the Task; if starting the Run fails, no orphan Task is left behind (rollback newly created Task or pre-validate so failure cannot happen after insert). Response `201 { task, run }` when started, `201 { task }` when not; `run` has `kind` and the created Run summary/record. Run starts asynchronously by default (queued/Blueprint run created); do not block for completion.
  - `POST /api/v1/factories/:id/tasks/:taskIdOrKey/runs` starts and links a Run on an existing Task with the same `start` body (minus needing task); returns `202 { run }` (or `201` if existing style prefers; document). Refuse `409` when Task is `cancelled`; allow `done`/`needs_you`/`in_review`/`queued`/`in_progress` and let lifecycle sync move `queued`→`in_progress` without clobbering human terminal states (`done`/`cancelled`).
  - `GET /api/v1/factories/:id/tasks/:taskIdOrKey/runs` returns `{ runs: RunSummary[] }` in creation/link order with `kind`, `id`, `status`, `workerName?`, `title?`, `prUrl?`/`prRefs?`, etc. Resolve both tables by ID.
  - Existing `GET/PATCH/DELETE` keep optimistic `expectedVersion` conflicts (`TASK_VERSION_CONFLICT` canonical); PATCH accepts `linkedRunIds`, `prRefs` etc.
- Lifecycle sync (`project-task-sync.ts` → `task-run-sync.ts`): match linked Tasks by explicit task input or `linkedRunIds`; when a top-level agent or Blueprint run starts, link its ID into `linkedRunIds`, move `queued`→`in_progress`; aggregate PR refs from runs (including Blueprint final PR outcome), transition to `in_review`/`done`/`needs_you` per existing rules; never clobber human `done`/`cancelled`; update SSE. Keep old `triggerPayload._projectTaskId` readable and write new `_taskId` (fallback both) for in-flight/legacy rows.

### Unified Run API

Externally a top-level execution is a **Run** with `kind: "agent" | "blueprint"`:

- **Agent Run**: existing `RunRecord` (`run-*`), including standalone runs, stage runs, and child runs. Add `kind: "agent"` in API responses (internal column optional; API union discriminator).
- **Blueprint Run**: existing Blueprint execution (`BlueprintRunRecord`, ID `task-*` retained), containing `scopeStack`, `status` (`queued|running|waiting_on_gate|completed|failed|cancelled`), `prompt`, `snapshotId`, `factoryId?`, `definitionSource?`, budget, etc. Its stage/child agent runs stay in `runs` with `blueprintRunId` (renamed from `taskId` in ticket 1) and are exposed as `runs`/`stages` on detail; not top-level Task links.

Endpoints:

- `POST /api/v1/runs` accepts `kind?: "agent" | "blueprint"` (default `"agent"` to preserve existing behavior), shared `prompt`, `title?`, `factoryId?`, `taskId?`, `repo?`, `factory` (definition choice; keep legacy field), `budget?`, `triggerSource?`, `externalRef?`, plus kind-specific fields:
  - agent: existing `worker?`, `harness?`, `model?`, `reasoningLevel?`, `runner?`, `parentRunId?`, `author?`.
  - blueprint: `startStage?` (worker default/foreman handled by orchestrator as today).
  - `taskId` (or legacy `projectTaskId`/`taskKey`) links the created top-level run to that Task via the same helper as nested Task run endpoint. `factoryId` scopes/attaches to a Factory; if a Task is given infer/verify its Factory.
  - New canonical route defaults to asynchronous starts for both kinds (`202 { run, kind }`; for blueprint, create Blueprint run and schedule background execution via the existing `executeTaskInBackground`, or `?sync=true` to wait as existing). Document that legacy `/api/tasks` defaults to sync/blocking as today.
- `GET /api/v1/runs`:
  - Preserve current agent-run listing behavior by default (`kind` absent/`agent`); add `kind=agent|blueprint|all` and `factoryId`/`taskId` filters. When `kind=blueprint` or `all`, return top-level Blueprint runs with `kind: "blueprint"` in a stable combined shape (document exact summary fields; include `id`, `kind`, `status`, `title`/`prompt` snippet, `factoryId`, `taskId?`, `createdAt`, `updatedAt`, etc.). Existing `?standalone=true`, `?status=`, `?repo=`, `?parentRunId=`, `?limit=` keep working.
- `GET /api/v1/runs/:id` resolves either ID space (`run-*` vs `task-*`; IDs unique):
  - Agent run: existing `{ run, messages, eventsCount, scores, missingScores, children, subagents, mailbox, questions }` plus `kind: "agent"` and `run.kind = "agent"`.
  - Blueprint run: `{ kind: "blueprint", run: BlueprintRunRecord, stages, runs, gates, questions, events, scores, missingScores, usage, limit, reachedLimit?, blueprintGraph?, sessions?, foremanRunId? }` (same data as legacy `/api/tasks/:id`, with `task` renamed to `run`).
  - Add `GET /api/v1/runs/:id/events`, `/stream`, `/diff`, `/files`, `/followups`, `/cancel`, `/retry`, `/scores`, `/score` resolution for either kind where meaningful:
    - Agent run endpoints keep existing behavior and shapes.
    - Blueprint run: `/events` returns task events; `/cancel` maps to existing cancel Blueprint; `/retry` maps to existing retry Blueprint (optional budget, `?sync=true`); `/diff`/`/files` resolve the latest/final stage run or the selected run (document; if ambiguous, 400 with stage run IDs); `/followups` can target active stage run or return clear guidance/error; `/stream` streams task/run SSE; `/score` works on Blueprint run or stage as existing. Do not break existing `/api/v1/runs/:id/*` agent behavior.
- Legacy compatibility:
  - `/api/tasks` and `/api/tasks/:id...` remain mounted as aliases to Blueprint Run behavior and keep their existing response shapes/status semantics (`{ task, ... }`, default sync), with `Deprecation: true` header + `Link` to `/api/v1/runs`. Accept old body fields (`projectTaskId`, `taskKey`, `prompt`, `repo`, `factory`, `budget`, `startStage`, `triggerSource`).
  - SSE schema 2: add `blueprint_run_updated`/`blueprint_run_created` (or equivalent documented event) when Blueprint runs change; `task_updated` is now exclusively board Task. Legacy schema 1 emits old `task_updated` for Blueprint runs and `project_task_updated` for board Tasks. Keep gate/question/run events consistent.
  - Web app API client/types (`apps/web/src/types/api.ts`, `api-client.ts`) updated to call canonical routes and parse `kind`; ticket 6 handles UI copy/visuals.

### Manager tools (`coordinator-tools.ts`, `coordinator-loop.ts`, docs/prompts)

- Rename tool names/descriptions to new vocabulary while keeping the same capabilities:
  - `start_blueprint_task` → `start_blueprint_run`; `stop_blueprint_task` → `stop_blueprint_run`; `list_workspace_runs` → `list_factory_runs`; keep `create_task`, `update_task`, `list_tasks` (now board Tasks), `spawn_worker_run`/`message_worker_run`/`stop_worker_run`/`get_worker_status` (update descriptions: Workspace→Factory, Project Task→Task, Blueprint task→Blueprint run). `get_factory_health` stays.
  - Parameters: replace `projectTaskId` with `taskId` (+ keep `taskKey`), accept legacy `projectTaskId` alias in validation if cheap. `deliverablePaths` docs say Factory Library.
  - `start_blueprint_run`/`spawn_worker_run` link the created top-level run ID into Task `linkedRunIds` (no separate `linkedTaskIds`).
  - Keep `answer_gate` excluded (human-only approval invariant). Do **not** add destructive delete/rollback tools to the hosted manager in this ticket; manager role capabilities for human/CLI credentials are defined in ticket 3.
  - Update coordinator system prompts, docs, tests, and MCP tool tests to new names/vocabulary; ensure coordinator wake logic still fires on blueprint gates/finish (`coordinator_events` kinds may stay internal or rename with read-compat for queued legacy rows — document choice).
  - Update `multi-agent-mcp.ts` tool descriptions and prompt-injection text for new naming; keep HMAC token claims compatible (rename workspace claim in ticket 3 or accept both now; at minimum keep existing tokens working).

### PR links

- Ensure Task `prRefs` aggregates:
  - Agent run `gitOutcome.prUrl` (existing extraction).
  - Blueprint run final PR outcome (existing `syncBlueprintTaskFinishedToProjectTasks` iterated stage runs; make sure final Blueprint PR is captured even if the PR is opened after the last stage run; store/expose it on the Blueprint Run detail/summary as `prUrl?`/`prRefs?` if not already persisted).
  - Manual Task create/PATCH `prRefs` links.
- A Task may have many linked runs and PRs. Document that a Run currently produces at most one PR; multiple PRs come from multiple runs or manual PR links (multi-PR per run is out of scope).

## Out of scope

- CLI command additions (tickets 4/5), factory-scoped auth roles (ticket 3), UI labels/layout/screenshots (ticket 6), skill update (ticket 7).
- Renaming budget flags/keys or benchmark tasks.
- Multiple named Blueprints per factory definition.

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md` and feature files `factory-manager.md`, `blueprint-stages.md`, `blueprint-approvals.md`, `blueprint-stop-retry-limits.md`, `blueprint-pull-request.md`, `blueprint-parallel-stages.md`, `blueprint-restart.md`, `cloud-agent-runs.md`, `child-runs.md`, `remote-clients.md`, `stores-and-secrets.md`.

Primary code: `packages/protocol/src/ports.ts`, `packages/adapter-store-drizzle/src/{sqlite-store,pg-store,schema-*}.ts` + new migration `packages/adapter-store-drizzle/drizzle/0022_*.sql`, `packages/core/src/{server,orchestrator,cloud-agent-runner,project-task-sync→task-run-sync,coordinator-tools,coordinator-loop,coordinator-runner,multi-agent-mcp,user-questions}.ts`, `apps/web/src/types/api.ts`, `apps/web/src/lib/api-client.ts`, `apps/web/src/features/**` type/API callers, tests in `packages/core/test`, `packages/adapter-store-drizzle/test`, `apps/web/test`.

## Acceptance criteria

- [ ] A Task links via one `linkedRunIds` list to top-level Agent Runs and Blueprint Runs; Blueprint stage runs are children of the Blueprint Run and not separately linked; PR refs aggregate from all linked runs and manual links (many runs/PRs per Task).
- [ ] `POST /api/v1/factories/:id/tasks` without `start` creates no run and triggers no Blueprint; with valid `start` it atomically creates Task + top-level Run (`kind` agent or blueprint) and links it; failed start leaves no orphan Task.
- [ ] `POST /api/v1/factories/:id/tasks/:taskIdOrKey/runs` starts/links a run; refused for cancelled tasks; lifecycle status sync rules preserved.
- [ ] Unified `POST /api/v1/runs` supports both kinds; `GET /api/v1/runs` and `/api/v1/runs/:id` resolve both kinds with `kind` discriminator; Blueprint detail includes stages/runs/gates/etc.; legacy `/api/tasks...` routes preserve old shapes/status behavior with deprecation headers.
- [ ] Manager tools use new names/descriptions and link tasks correctly; `answer_gate` still absent; existing coordinator loop/wake tests pass (updated for names).
- [ ] Legacy `linkedTaskIds`/`projectTaskId`/`taskKey` inputs still work where documented; SSE schema 1/2 compatibility preserved; data migration preserves task links and PRs.
- [ ] Web app and CLI compile and existing tests pass with new types/routes.

## Verification and PR evidence

- Targeted tests: store migration (SQLite + PG) for link merge and Blueprint columns; server API tests for Task create default no-run vs `--start`/start payload, nested task runs, unified run create/list/detail for both kinds, legacy `/api/tasks` aliases, PR aggregation from standalone + Blueprint + manual, lifecycle transitions, cancellation/retry; manager tool tests; coordinator loop tests; web API tests.
- Source `~/.specfoundry-services.env`; run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:cli`, `(cd apps/web && npx @fumadocs/cli@latest agent)`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and `bun run verify` when feasible. Include exact output.
- Docs updates in same branch: `reference/rest-api.mdx` (canonical factory/task/run routes + aliases + deprecations + SSE schema 2), `cloud-runs/factory-manager.mdx` (Task board links, manager tools, default no-trigger + optional start), `cloud-runs/multi-agent-orchestration.mdx` (tool names and run model), `concepts/blueprints-and-gates.mdx`, `concepts/cloud-agent-runs.mdx`, `cloud-runs/{launching-runs,live-streaming-and-diffs,followups-and-cancellation,pull-request-delivery}.mdx`, `foundry-config/blueprints.mdx`, `user-guide/index.mdx` where terms changed. Update verify skill files listed above.
- `git commit -s`; do not push/merge. Final summary must list behavior changes, migration notes, exact tests/output, and any residual legacy aliases.
