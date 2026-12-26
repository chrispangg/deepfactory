# Foreman Coordinator

## Persistence, wake inbox & REST/SSE API

- Workspaces (`0..N` `repos_json` array), `workspace_messages`, `coordinator_events`, `workspaceId` on runs/tasks, optimistic versioning, partial unique `dedupe_key`, `FOR UPDATE SKIP LOCKED` / `BEGIN IMMEDIATE` batch leasing, and pre-0017 upgrade paths on SQLite and PostgreSQL: `packages/adapter-store-drizzle/test/store.test.ts`.
- `/api/v1/workspaces` CRUD, `/messages`, `/attach`, `/stream`, RBAC (`viewer` read-only), `SecretRedactor`, `PgEventBusBridge` forwarding, and `coordinator.enabled` opt-out: `packages/core/test/workspace-api.test.ts`.

## Async tools, MCP role claims, lifecycle wakes & CoordinatorLoop

- In-process coordinator toolset (`spawn_worker_run`, `start_blueprint_task`, `message_worker_run`, `stop_worker_run`, `stop_blueprint_task`, `list_workspace_runs`, `get_worker_status`), decoupled `spawnableBy`, human-only gates (no `answer_gate`), `0..N` workspace repo resolution, cross-workspace isolation, secret redaction, HMAC `workspaceId`/`role` claims in `MultiAgentMcpServer`, and `runtime.yaml` `coordinator` keys: `packages/core/test/coordinator-tools.test.ts`.
- `CoordinatorLoop` on a dedicated `RunSlots` lane, 5-child debounce coalescing into 1 turn, immediate `0ms` user-message wake via `startControlPlaneServer`, `BlueprintOrchestrator` `blueprint_gate_opened`/`blueprint_task_finished` hooks, `paused` workspace skipping, `maxWakesPerHour` circuit breaker & window recovery, retry backoff (`maxAttempts = 3`), multi-replica serialization, and graceful `stop()` lease release: `packages/core/test/coordinator-loop.test.ts`.

## Coordinator turn runner (`direct` default + `sandbox` fallback)

- Multi-round OpenAI-compatible (OpenAI `max_completion_tokens`, OpenRouter/DeepSeek `max_tokens` + `usage.cost` + `/v1` baseUrl) and Anthropic Messages (`tool_use` + grouped `tool_result`) tool calling against mock HTTP servers, deterministic offline `mock` runner E2E with `CoordinatorLoop` + `CloudAgentRunEngine` + `startControlPlaneServer` (user message -> `spawn_worker_run` -> child finishes -> coalesced wake summary + `workspace_message_updated` SSE), `maxToolRounds` cap, bounded `session_summary` rolling compaction with `compacted_through_seq` watermark, `UsageLimits` repo-factory daily/unknown-price refusal & per-turn/task budget refusal, `SecretRedactor` over messages/tool calls/summaries, sanitized transient LLM error retry backoff, `coordinator.maxActiveChildrenPerWorkspace` cap, optional no-repo `SandboxCoordinatorTurnRunner` with `role: "coordinator"` HMAC MCP token over live `MultiAgentMcpServer`, and `runtime.yaml` `coordinator.executionMode` / `maxActiveChildrenPerWorkspace` validation: `packages/core/test/coordinator-runner.test.ts`.

## Task Board & Workspace Library (Phase 2 PR 2.1)

- `project_tasks` (per-workspace monotonic `DF-N` keys via `workspaces.next_task_seq`, concurrent key allocation, optimistic `VersionConflictError`, bounded filtered listing), `project_documents`, `project_document_revisions` (append-only revision history, rollback appending a new version, optimistic version/ETag checks), and pre-0018 upgrade paths on SQLite and PostgreSQL: `packages/adapter-store-drizzle/test/store.test.ts`.
- `WorkspaceLibrary` strict taxonomy normalization (`MEMORY.md`, `preferences.md`, `docs/*`, `plans/*`, `internal/*`, `media/*`), traversal/`.env*`/private-key rejection, `SecretRedactor` on text & binary writes, content-addressed `ArtifactStore` blobs (`workspaces/<wsId>/blobs/<sha256>`), `/api/v1/workspaces/:id/tasks*` & `/api/v1/workspaces/:id/documents*` REST CRUD, `If-Match`/version `409` conflicts, RBAC/CSRF, and compact `project_task_updated`/`project_document_updated` SSE + `PgEventBusBridge` forwarding: `packages/core/test/workspace-library-api.test.ts`.

## `/foreman` Workspace UI MVP

- Shared primitives promoted to `apps/web/src/components/` (`approval-list.tsx`, `composer.tsx`, `markdown.tsx`, `new-workspace-dialog.tsx`, `move-to-workspace-dialog.tsx`) and `apps/web/src/lib/use-follow-output.ts` with zero cross-feature imports and zero barrels (`bun run imports:check`).
- Static-export `/foreman?id=...` workspace chat, `0..N` repo New Workspace modal, sidebar Workspaces section with `#ff4b2b` approval count badges, live SSE messages and worker/Blueprint activity cards, docked multi-gate `ApprovalList`, inline side-by-side worker inspector drawer (Transcript + Changes tabs), Move run to workspace from `/chat?id=...`, Back to Foreman breadcrumb, dark/light mode, and sample-data preview: `apps/web/e2e/foreman.e2e.ts`.
