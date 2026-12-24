---
name: verify
description: Verify SpecFoundry builds, types, tests, protocol conformance, sandbox egress proxy, harness adapters, Next.js 16 + Fumadocs docs, Bulletproof React imports, and documentation sync. Use after completing a slice, after modifying packages/ or apps/, or before committing and pushing.
---

# Verify SpecFoundry

Run the full verification loop from the repository root (`bun` `>= 1.4` and `node` `>= 22` on `PATH`) and confirm every check goes green.

## Steps

1. **Run the unified verification script:**
   ```bash
   bun run verify
   ```
   Completion criterion: exit code `0` with:
   - zero TypeScript errors across backend (`tsconfig.json`) and Web UI (`apps/web/tsconfig.json`, including `next typegen`)
   - zero failing `bun test` cases across all workspaces (`packages/spec`, `packages/protocol`, `packages/adapter-secrets-env`, `packages/adapter-harness-*`, `packages/adapter-sandbox-docker`, `packages/adapter-store-drizzle`, `packages/adapter-azure`, `packages/core`, `apps/cli`)
   - Next.js 16 static export succeeds (`bun run build:web` -> `apps/web/out`, compiling Control Plane routes, Fumadocs MDX, static `/api/search`, `/llms.txt`, and `/llms-full.txt`)
   - `bun run docs:check` passes with zero broken links/anchors and zero orphan MDX files unregistered in `meta.json`
   - `examples/sample-factory` reports `Valid Open Factory Spec v0.2.0`
   - `run:sample:mock` emits `[session]`, `[assistant]`, and `[done:succeeded]`

2. **Verify standalone Next.js build (required when touching `apps/web/next.config.mjs`, docs routing, or API routes):**
   ```bash
   NEXT_OUTPUT=standalone bun run build:web && bun run build:web
   ```
   Completion criterion: both `NEXT_OUTPUT=standalone` and the final default static export (`apps/web/out`) succeed with exit code `0`.

3. **Run the Fumadocs structural check (required when touching `apps/web/content/docs/` or Fumadocs config):**
   ```bash
   (cd apps/web && npx @fumadocs/cli@latest agent)
   ```
   Completion criterion: exit code `0` with zero project/configuration mistakes reported.

4. **Run the Bulletproof React import check (required when touching `apps/web/src/`):**
   ```bash
   node -e '
   const { readdirSync, readFileSync, statSync } = require("node:fs");
   const { join, relative } = require("node:path");
   const root = "apps/web/src";
   const files = [];
   (function walk(d) {
     for (const e of readdirSync(d)) {
       const p = join(d, e);
       if (statSync(p).isDirectory()) walk(p);
       else if (/\.(ts|tsx)$/.test(e)) files.push(p);
     }
   })(root);
   const errors = [];
   for (const f of files) {
     const rel = relative(root, f).replace(/\\/g, "/");
     if (/\/index\.tsx?$/.test(rel) || /^index\.tsx?$/.test(rel)) {
       errors.push(`barrel file forbidden: ${rel}`);
     }
     const src = readFileSync(f, "utf8");
     const imports = [...src.matchAll(/from\s+["'\'']([^"'\'']+)["'\'']/g)].map((m) => m[1]);
     if (/^(components|lib|types)\//.test(rel)) {
       for (const imp of imports) {
         if (/^@\/(features|app)\//.test(imp)) errors.push(`shared->upper import in ${rel}: ${imp}`);
       }
     }
     const feat = rel.match(/^features\/([^/]+)\//);
     if (feat) {
       for (const imp of imports) {
         if (/^@\/app\//.test(imp)) errors.push(`feature->app import in ${rel}: ${imp}`);
         const cross = imp.match(/^@\/features\/([^/]+)\//);
         if (cross && cross[1] !== feat[1]) errors.push(`cross-feature import in ${rel}: ${imp}`);
       }
     }
   }
   if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
   console.log(`Bulletproof React check passed (${files.length} files).`);
   '
   ```
   Completion criterion: exit code `0` (`shared` -> `features` -> `app`, zero cross-feature imports, zero barrel files).

5. **Run the Documentation Sync Check:**
   ```bash
   git diff --name-only origin/main...HEAD
   git status --short
   ```
   Cross-check every modified code surface against the **Code-Surface to Docs-Page Mapping** in root `AGENTS.md`:
   - Confirm every changed CLI command/flag, REST/SSE/webhook/auth endpoint, `runtime.yaml` key, env var, Open Factory Spec capability, Control Plane view, Docker/deploy manifest, or protocol/adapter/plugin has matching updates in `apps/web/content/docs/` in the same PR.
   - Confirm any new or renamed MDX file is registered in its folder's `meta.json` and `README.md` stays aligned when top-level positioning, commands, or capabilities change.
   Completion criterion: every mapped docs page is up to date (or the change is strictly internal/non-user-facing with no behavioral or surface change).

6. **Spot-check CLI inspection output:**
   ```bash
   bun run inspect:sample
   ```
   Completion criterion: prints resolved workers (`foreman`, `task-worker`, `implementer`), runner hashes, Blueprint stages with `schema_signoff`, and the `Implementation Code Quality` scorer with exit code `0`.

7. **Confirm git hygiene:**
   ```bash
   git status --short
   ```
   Completion criterion: every modified or untracked file belongs to the current task, with no `.env.secrets`, SQLite files, or scratch fixtures left behind.

## Slice Verification Registry

Update this list and the root `verify` script in `package.json` whenever a new slice lands:

- **Slice 1 (active):** `typecheck`, `packages/spec` v0.2.0 schema + semantic tests, `packages/protocol` conformance tests, `apps/cli` validate/inspect/doctor tests.
- **Slice 2 (active):** `adapter-secrets-env`, `adapter-harness-{claude,codex,mock}` conformance tests, `adapter-sandbox-docker` (`EgressProxy` `networkPolicy: {}` 403 check, `RepoMirrorCache` git mirror check, `LocalSandboxProvider` & `DockerSandboxProvider` conformance tests, link escape tests in `links.test.ts`, abort tests in `stop.test.ts`), and `run:sample:mock` end-to-end CLI smoke check.
- **Slice 3 (active):** `adapter-store-drizzle` (`LocalFsArtifactStore` conformance + path-traversal tests, `SqliteStateStore` persistence + lease tests, Postgres Drizzle DDL migration), `packages/core` (`BlueprintOrchestrator` full `triage -> spec [gate] -> implement -> handoff` with process-restart durability across `revise` + `approved` loops, nested scopes, non-blueprint foreman mode, `ScorerEngine`), and CLI `run` / `gate list` / `gate respond` / `runs` / `scores` E2E test.
- **Slice 4 (active):** `packages/core` Control Plane HTTP + SSE API + `Sec-Fetch-Site` guard + Next.js static export routing tests (`packages/core/test/server.test.ts`), `specfoundry serve` command, `apps/web` Next.js 16 App Router (`apps/web/out` static export + `NEXT_OUTPUT=standalone` toggle, Bulletproof React structure, Tailwind CSS 4 + shadcn/ui + `@xyflow/react`) `next typegen` + `tsc --noEmit` + production build.
- **Slice 5 (active):** `webhook_deliveries` SQLite & Postgres idempotency table, custom webhook auth (`token`, `url-token`, `signature`: `github`/`sentry`/`linear`/`stripe`/`hmac-sha256`), GitHub event normalization, AND-combined trigger filter evaluation, 5-field UTC `CronScheduler` deduplication, `POST /webhooks/github` & `POST /webhooks/:name` ingress routes, and CLI `trigger` test.
- **Slice 6 (active — v1 complete):** `PgStateStore` (`FOR UPDATE SKIP LOCKED` multi-replica leases + `pg_notify` + `ON CONFLICT` webhook deduplication), `packages/adapter-azure` (`AcaDynamicSessionsSandboxProvider`, `AzureKeyVaultSecretProvider`, `AzureBlobArtifactStore`, `TeamsGateNotifier`, `ManagedIdentityTokenProvider`) passing all protocol conformance suites, `runtime.yaml` loader (`examples/runtime.local.yaml`, `examples/runtime.azure-aca.yaml`), `deploy/azure-aca/main.bicep`, `specfoundry runners build --dry-run`, and unmodified `examples/sample-factory` E2E run on the Azure profile.
- **Slices 7 & 8 (active — Cloud Agent Runs):** `0003_cloud_agent_runs_pg.sql` + SQLite `run_messages` & nullable `task_id` migrations, `SandboxProvider.execStream` `AbortSignal` cancellation (`local`, `docker`, `azure-aca-sessions`), `CloudAgentRunEngine` + `RunWorkerPool` (`FOR UPDATE SKIP LOCKED` / SQLite leases), `WorkspaceSnapshotBundle` v2 git diff + untracked file + harness session snapshots, failed-run recovery (`packages/core/test/run-recovery.test.ts`: setup errors end the run as `failed`, and a reply restores the last turn's work or fails with an error), conversation restore (`packages/core/test/session-restore.test.ts`: replies resume the session in a new sandbox or say they couldn't, and snapshots hold no logins, secrets, or host files; to run its link checks and `links.test.ts` against real Docker, set `SPECFOUNDRY_TEST_DOCKER_IMAGE` to an image with `sh` and `git`), `GitHubCodeForgeAdapter` opt-in PR delivery (`autoCreatePr`), `/api/v1/runs` HTTP & SSE API (`POST/GET`, `stream`, `diff`, `followups`, `cancel`, `interrupt`), `specfoundry agent <run|list|logs|diff|followup|cancel>` CLI, and **Cloud Runs** Web UI (`/runs?run=<id>`, live conversation stream, `Diff` tab with changes grouped by file (`features/changes`, `apps/web/e2e/run.e2e.ts`), follow-up composer).
- **Slices 9 & 10 (active — Live LLM Judges, Multi-Agent & Benchmarks):** `0004_slices_9_10_pg.sql` + SQLite migrations (nullable `scores.task_id`, `run_mailbox`, `benchmark_runs`, `benchmark_trials`), `AnthropicMessagesClient` & `OpenAIChatClient`, `LlmBlueprintEvaluator` & `LlmScorerJudge` (with deterministic/heuristic fallbacks), on-demand standalone run scoring (`POST /api/v1/runs/:id/score` & `specfoundry agent score`), multi-agent child run spawning (`parentRunId` + `spawnableBy` enforcement + durable `run_mailbox` + `/api/v1/runs/:id/{children,mailbox}` + `specfoundry agent spawn|mailbox`), and `BenchmarkEngine` matrix execution (`/api/v1/benchmarks`, `specfoundry benchmark list|run`, and Web UI `/settings/admin/benchmarks` comparison matrix).
- **Unified Orchestrator & In-Sandbox Multi-Agent MCP Bridge (active):** `BlueprintOrchestrator` delegates every stage execution directly to `CloudAgentRunEngine` (bringing git repo hydration, cross-stage `WorkspaceSnapshotBundle` v2 diff continuity, `/api/v1/runs/:id/diff`, and cooperative cancellation to Blueprint tasks); Control Plane serves Streamable HTTP JSON-RPC 2.0 MCP at `POST /api/v1/mcp/multi-agent` authenticated via stateless HMAC-SHA256 run-scoped bearer tokens (`createRunScopedToken` / `verifyRunScopedToken`), automatically staged into `claude-code` (`type: "http"`) and `codex` (`http_headers`) sandboxes with `spawn_child_run`, `list_child_runs`, `get_child_run`, `send_mailbox_message`, `read_mailbox`, and `wait_for_children`. Tokens stop working when their run ends, and staged files stay out of the agent's commits, SpecFoundry's own commits, snapshots and diffs (`packages/core/test/staged-config.test.ts`).
- **Child run handoff (active):** a child starts with a copy of its parent's files, and `get_child_changes` / `apply_child_changes` bring its work back into the parent's one pull request; two children and one PR with 1 and 4 worker slots, ignored and secret files, the size limit, conflicts, failed and cancelled children, access, replies and grandchildren in `packages/core/test/child-handoff.test.ts`.
- **Platform Guardrails, Enterprise Forges, Custom Harnesses & Tier 3 UI (active):** API key & `sf_session` cookie auth with RBAC (`admin`, `operator`, `viewer`), secret redaction, per-run token/USD budget caps (`packages/core/src/auth-guardrails.ts`), GitLab & Azure DevOps code forges (`code-forges-enterprise.ts`), `opencode`/`gemini-cli`/custom CLI harnesses (`custom-harnesses.ts`), interactive PR/Slack/Teams triggers (`interactive-triggers.ts`), Spend Analytics (`/settings/admin/analytics`), Factory Studio (`/settings/admin/studio`), Webhook Inspector, and snapshot files API (`platform-api.ts`).
- **Next.js 16 + Fumadocs Public Launch & Governance (active):** Next.js 16 App Router migration (`apps/web/out` default static export + `NEXT_OUTPUT=standalone` toggle, Bulletproof React architecture), Fumadocs at `/docs` (`(user-guide)`, `self-hosting`, `developers` Layout Tabs, static `/api/search`, `/llms.txt`, `/llms-full.txt`), `bun run docs:check` (`apps/web/scripts/check-docs.mjs`), `.cursor/skills/fumadocs/SKILL.md`, and root `AGENTS.md` release documentation contract.
- **Settings & Admin area (active):** top bar reduced to everyday links; `/settings` account page; Blueprint, Studio, Scores, Benchmarks and Analytics under `/settings/admin/*`; old links redirect through `resolveLegacyRoute` (`apps/web/test/control-plane-routes.test.ts`); Playwright browser smoke tests in `apps/web/e2e/` run with `bun run test:web` (needs Chromium, so separate from `verify`).
- **Chat home (active):** `/` is a prompt box with one row per request under Needs you, Working and Done, and Approve on the row (`apps/web/src/features/requests/`); replaces the run list, Kanban board, Launch Agent dialog and Approvals page, whose links redirect to `/`; grouping, opened-state and payload rules in `apps/web/test/requests.test.ts`, and starting, approving, slow and dropped approvals, viewers and sample data in `apps/web/e2e/home.e2e.ts`.
- **Chat page (active):** `/chat?id=` shows a run or a whole Blueprint task as one chat with a sidebar, message box, docked approval bar, Changes panel and Details (`apps/web/src/features/chat/`); replaces the run page, and `/runs?run=`, `/runs?runId=` and `/blueprints?task=` redirect to it; how events become a chat and how a finished Blueprint continues in `apps/web/test/chat.test.ts`, and every state, both kinds of run, asking for changes, queueing, reconnecting, scrolling, keyboard use, viewers and phone width in `apps/web/e2e/chat.e2e.ts` (live tests use `apps/web/e2e/scripted-agent.ts`).
- **Sandbox size (active):** a runner that asks for more CPUs or memory than the Docker host has gets what the host can give, and the run shows a warning (`packages/adapter-sandbox-docker/test/host-limits.test.ts`, which also checks a real daemon when `SPECFOUNDRY_TEST_DOCKER_IMAGE` is set). A sandbox's warnings show once per run and don't lower its score (`packages/core/test/run-recovery.test.ts`).
- **Blueprint stages (active):** `stages` in `GET /api/tasks` and `/api/tasks/:id` (`packages/core/src/task-stages.ts`), shown as a track on each home row, a strip and the All stages list in the chat; the stage limit (`blueprint.maxSteps`) and its saved reason; visits, send-backs and nested groups in `packages/core/test/{task-stages,orchestrator}.test.ts`, folding, skipped and stalled stages in `apps/web/test/{stages,requests}.test.ts`, and the track, list and jumping to a stage in `apps/web/e2e/{home,chat}.e2e.ts`. The browser tests use the 4-stage sample, so also open a Blueprint with nested groups after changing the layout.
- **Blueprint graph (active):** one graph for the chat (All stages → Open graph) and `/settings/admin/blueprint` (`apps/web/src/features/blueprints/components/blueprint-graph.tsx`), placed by `graph-layout.ts`, with the list of stages in its place on a phone; layout, send-backs and used links in `apps/web/test/graph-layout.test.ts`, opening it and picking a stage in `apps/web/e2e/{chat,control-plane}.e2e.ts`. After changing the layout, also look at a Blueprint with nested groups and send-backs.
- **Factory Studio editor (active):** the text fills the editor and scrolls to its last line from phone to desktop width in short and tall windows, saving from the keyboard, switching files, and reaching validation errors in a short window, in `apps/web/e2e/studio.e2e.ts`.
- **Blueprint restart recovery (active):** `apps/cli/test/restart.test.ts` starts real `serve` processes, stops or crashes them at chosen points (mid-agent, between stages, at an approval, in nested stages and send-back loops, around the pull request), and checks what the next server does; the decision table is in `packages/core/test/interrupted-run.test.ts`. After changing recovery or leases, also set `SPECFOUNDRY_TEST_POSTGRES_URL` to an empty PostgreSQL database to run the same cases plus several servers at once, and `SPECFOUNDRY_TEST_DOCKER_IMAGE` to an image with `sh`, `git` and no entrypoint to check that leftover containers are removed.
- **Blueprint approvals and conditions (active):** every gate on a stage or group, conditions on starts and group exits, and send-backs, in `apps/cli/test/approvals.test.ts` (real servers with keywords and a stand-in model, the CLI, crashes around an approval, tasks from earlier versions; set `SPECFOUNDRY_TEST_POSTGRES_URL` to run them on PostgreSQL too), how answers and conditions pick a stage in `packages/core/test/blueprint-routing.test.ts`, and the browser in `apps/web/e2e/approvals.e2e.ts` with `apps/web/e2e/approvals-factory`. Real-server tests share `apps/cli/test/blueprint-host.ts`.
- **One pull request per Blueprint (active):** opened by the task after its last stage and approvals (`openPullRequest` in `packages/core/src/orchestrator.ts` and `cloud-agent-runner.ts`); groups, approvals, loops, failed and stopped tasks, crashes around the push and the sandbox they leave behind, a clean stop during it, a forge that refuses, and pull requests an earlier version opened early, in `apps/cli/test/one-pull-request.test.ts` (set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too); how the app shows it in `apps/web/test/requests.test.ts`.
- **One line for all agents (active):** Blueprint stages, queued runs, child runs and replies share `worker.concurrency` per server (`packages/core/src/run-slots.ts`), and a task's position is saved with its next run or gate (`commitTaskStep`); limits of 1 and 2, a crash while stages wait, stopping one, and replies after a stage finished, failed or was stopped in `apps/cli/test/waiting-stages.test.ts`; order and lent places in `packages/core/test/run-slots.test.ts`; the transaction in `packages/adapter-store-drizzle/test/task-step.test.ts` (set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too).
- **Stop, retry and task limit (active):** `stopTask`, `retryTask` and `getTaskUsage` in `packages/core/src/orchestrator.ts`, `packages/core/src/task-limit.ts`, `POST /api/tasks/:id/{cancel,retry}` and `specfoundry task cancel|retry`; retrying each kind of failure without earlier stages, stopping with child runs, at an approval, against an answer and from another process, crashes around both, a worker limit of 1, and limits with child runs in `apps/cli/test/stop-and-retry.test.ts`; the transactions in `packages/adapter-store-drizzle/test/task-step.test.ts` (set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too); the chat's Stop, Continue and Try again in `apps/web/e2e/stop-and-retry.e2e.ts`.
- **Run restart recovery (active):** runs outside a Blueprint, and replies to its finished stages, carry on after their server stops (`recoverNextRun` in `packages/core/src/cloud-agent-runner.ts`); crashes at each step up to the final status, the second attempt, stopping, dead tokens, a frozen server, a clean stop, a limit of 1, and child runs in `apps/cli/test/cut-off-runs.test.ts`; the decision table in `packages/core/test/interrupted-run.test.ts`; the claims in `packages/adapter-store-drizzle/test/task-step.test.ts` (set `SPECFOUNDRY_TEST_POSTGRES_URL` for PostgreSQL too). Removing a leftover container and network needs a check on real Docker.
- **Default sandbox image (active):** `deploy/sandbox/Dockerfile` (`specfoundry-agents:1`) holds the four agent CLIs at pinned versions, and Compose builds it; matching tags, the missing-image error, and running, stopping and owning files as the `specfoundry.user` in `packages/adapter-sandbox-docker/test/sandbox-image.test.ts`; which keys and model an agent gets in `packages/core/test/harness-launch.test.ts`. After changing the image or an agent's flags, also start each agent in a real Docker sandbox: `verify` doesn't run them.
