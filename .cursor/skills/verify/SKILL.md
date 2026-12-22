---
name: verify
description: Verify SpecFoundry builds, types, tests, protocol conformance, sandbox egress proxy, harness adapters, and Open Factory Spec v0.2.0 CLI commands. Use after completing a slice, after modifying packages/ or apps/, or before committing and pushing.
---

# Verify SpecFoundry

Run the full verification loop from the repository root (`bun` on `PATH`) and confirm every check goes green.

## Steps

1. **Run the unified verification script:**
   ```bash
   bun run verify
   ```
   Completion criterion: exit code `0` with:
   - zero TypeScript errors across backend (`tsconfig.json`) and Web UI (`apps/web/tsconfig.json`)
   - zero failing `bun test` cases across all workspaces (`packages/spec`, `packages/protocol`, `packages/adapter-secrets-env`, `packages/adapter-harness-*`, `packages/adapter-sandbox-docker`, `packages/adapter-store-drizzle`, `packages/adapter-azure`, `packages/core`, `apps/cli`)
   - `apps/web` Vite production bundle succeeds (`bun run build:web`)
   - `examples/sample-factory` reporting `Valid Open Factory Spec v0.2.0`
   - `run:sample:mock` emitting `[session]`, `[assistant]`, and `[done:succeeded]`

2. **Spot-check CLI inspection output:**
   ```bash
   bun run inspect:sample
   ```
   Completion criterion: prints resolved workers (`foreman`, `task-worker`, `implementer`), runner hashes, Blueprint stages with `schema_signoff`, and the `Implementation Code Quality` scorer with exit code `0`.

3. **Confirm git hygiene:**
   ```bash
   git status --short
   ```
   Completion criterion: every modified or untracked file belongs to the current task, with no `.env.secrets`, SQLite files, or scratch fixtures left behind.

## Slice Verification Registry

Update this list and the root `verify` script in `package.json` whenever a new slice lands:

- **Slice 1 (active):** `typecheck`, `packages/spec` v0.2.0 schema + semantic tests, `packages/protocol` conformance tests, `apps/cli` validate/inspect/doctor tests.
- **Slice 2 (active):** `adapter-secrets-env`, `adapter-harness-{claude,codex,mock}` conformance tests, `adapter-sandbox-docker` (`EgressProxy` `networkPolicy: {}` 403 check, `RepoMirrorCache` git mirror check, `LocalSandboxProvider` & `DockerSandboxProvider` conformance tests), and `run:sample:mock` end-to-end CLI smoke check.
- **Slice 3 (active):** `adapter-store-drizzle` (`LocalFsArtifactStore` conformance + path-traversal tests, `SqliteStateStore` persistence + lease tests, Postgres Drizzle DDL migration), `packages/core` (`BlueprintOrchestrator` full `triage -> spec [gate] -> implement -> handoff` with process-restart durability across `revise` + `approved` loops, nested scopes, non-blueprint foreman mode, `ScorerEngine`), and CLI `run` / `gate list` / `gate respond` / `runs` / `scores` E2E test.
- **Slice 4 (active):** `packages/core` Control Plane HTTP + SSE API + `Sec-Fetch-Site` guard tests, `specfoundry serve` command, `apps/web` typecheck + production Vite build (`React + Tailwind + shadcn/ui + @xyflow/react`), and headless browser E2E verification across Blueprint DAG, Stage Inspector, Gate Inbox, and Score Explorer on desktop & mobile.
- **Slice 5 (active):** `webhook_deliveries` SQLite & Postgres idempotency table, custom webhook auth (`token`, `url-token`, `signature`: `github`/`sentry`/`linear`/`stripe`/`hmac-sha256`), GitHub event normalization, AND-combined trigger filter evaluation, 5-field UTC `CronScheduler` deduplication, `POST /webhooks/github` & `POST /webhooks/:name` ingress routes, and CLI `trigger` test.
- **Slice 6 (active — v1 complete):** `PgStateStore` (`FOR UPDATE SKIP LOCKED` multi-replica leases + `pg_notify` + `ON CONFLICT` webhook deduplication), `packages/adapter-azure` (`AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, `ManagedIdentityTokenProvider`) passing all protocol conformance suites, `runtime.yaml` loader (`examples/runtime.local.yaml`, `examples/runtime.azure-aca.yaml`), `deploy/azure-aca/main.bicep`, `specfoundry runners build --dry-run`, and unmodified `examples/sample-factory` E2E run on the Azure profile.
- **Slices 7 & 8 (active — Cloud Agent Runs):** `0003_cloud_agent_runs_pg.sql` + SQLite `run_messages` & nullable `task_id` migrations, `SandboxProvider.execStream` `AbortSignal` cancellation (`local`, `docker`, `azure-aca-sessions`), `CloudAgentRunEngine` + `RunWorkerPool` (`FOR UPDATE SKIP LOCKED` / SQLite leases), `WorkspaceSnapshotBundle` v2 git diff + untracked file + harness session snapshots, `GitHubCodeForgeAdapter` opt-in PR delivery (`autoCreatePr`), `/api/v1/runs` HTTP & SSE API (`POST/GET`, `stream`, `diff`, `followups`, `cancel`, `interrupt`), `specfoundry agent <run|list|logs|diff|followup|cancel>` CLI, and **Cloud Runs** Web UI tab (`LaunchAgentDialog`, live conversation stream, unified `Diff` viewer, follow-up composer).
- **Slices 9 & 10 (active — Live LLM Judges, Multi-Agent & Benchmarks):** `0004_slices_9_10_pg.sql` + SQLite migrations (nullable `scores.task_id`, `run_mailbox`, `benchmark_runs`, `benchmark_trials`), `AnthropicMessagesClient` & `OpenAIChatClient`, `LlmBlueprintEvaluator` & `LlmScorerJudge` (with deterministic/heuristic fallbacks), on-demand standalone run scoring (`POST /api/v1/runs/:id/score` & `specfoundry agent score`), multi-agent child run spawning (`parentRunId` + `spawnableBy` enforcement + durable `run_mailbox` + `/api/v1/runs/:id/{children,mailbox}` + `specfoundry agent spawn|mailbox`), and `BenchmarkEngine` matrix execution (`/api/v1/benchmarks`, `specfoundry benchmark list|run`, and Web UI **Benchmarks** comparison matrix tab).
- **Unified Orchestrator & In-Sandbox Multi-Agent MCP Bridge (active):** `BlueprintOrchestrator` delegates every stage execution directly to `CloudAgentRunEngine` (bringing git repo hydration, cross-stage `WorkspaceSnapshotBundle` v2 diff continuity, `/api/v1/runs/:id/diff`, and cooperative cancellation to Blueprint tasks); Control Plane serves Streamable HTTP JSON-RPC 2.0 MCP at `POST /api/v1/mcp/multi-agent` authenticated via stateless HMAC-SHA256 run-scoped bearer tokens (`createRunScopedToken` / `verifyRunScopedToken`), automatically staged into `claude-code` (`type: "http"`) and `codex` (`http_headers`) sandboxes with `spawn_child_run`, `list_child_runs`, `get_child_run`, `send_mailbox_message`, `read_mailbox`, and `wait_for_children`.
