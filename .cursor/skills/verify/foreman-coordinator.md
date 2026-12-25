# Foreman Coordinator

## Persistence, wake inbox & REST/SSE API

- Workspaces (`0..N` `repos_json` array), `workspace_messages`, `coordinator_events`, `workspaceId` on runs/tasks, optimistic versioning, partial unique `dedupe_key`, `FOR UPDATE SKIP LOCKED` / `BEGIN IMMEDIATE` batch leasing, and pre-0017 upgrade paths on SQLite and PostgreSQL: `packages/adapter-store-drizzle/test/store.test.ts`.
- `/api/v1/workspaces` CRUD, `/messages`, `/attach`, `/stream`, RBAC (`viewer` read-only), `SecretRedactor`, `PgEventBusBridge` forwarding, and `coordinator.enabled` opt-out: `packages/core/test/workspace-api.test.ts`.

## Async tools, MCP role claims, lifecycle wakes & CoordinatorLoop

- In-process coordinator toolset (`spawn_worker_run`, `start_blueprint_task`, `message_worker_run`, `stop_worker_run`, `stop_blueprint_task`, `list_workspace_runs`, `get_worker_status`), decoupled `spawnableBy`, human-only gates (no `answer_gate`), `0..N` workspace repo resolution, cross-workspace isolation, secret redaction, HMAC `workspaceId`/`role` claims in `MultiAgentMcpServer`, and `runtime.yaml` `coordinator` keys: `packages/core/test/coordinator-tools.test.ts`.
- `CoordinatorLoop` on a dedicated `RunSlots` lane, 5-child debounce coalescing into 1 turn, immediate `0ms` user-message wake via `startControlPlaneServer`, `BlueprintOrchestrator` `blueprint_gate_opened`/`blueprint_task_finished` hooks, `paused` workspace skipping, `maxWakesPerHour` circuit breaker & window recovery, retry backoff (`maxAttempts = 3`), multi-replica serialization, and graceful `stop()` lease release: `packages/core/test/coordinator-loop.test.ts`.
