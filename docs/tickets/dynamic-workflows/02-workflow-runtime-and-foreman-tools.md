# Ticket 02 — Workflow runtime, durable jobs/steps, and foreman MCP tools

**Depends on:** ticket 01 (dynamic workers + `responseSchema`). **Blocks:** 03.
Read [`docs/specs/dynamic-workflows.md`](../../specs/dynamic-workflows.md) §4–§7, §9 first; it is binding.

## Goal

Implement the backend single surface: a **root foreman Agent Run** calls MCP tools to submit and wait for a workflow job whose JS strategy runs on the server and dispatches each `agent()` call as a **separate child Agent Run** with dynamic worker specs. Persist jobs/workers/steps in SQLite + PostgreSQL, enforce caps/budgets/confinement, support resume/replay/cancellation, and expose job/step state and events to REST/SSE/UI.

## 1. Data model & store (migration `0032`)

Add tables in spec §5 (`workflow_jobs`, `workflow_workers`, `workflow_steps`) with:
- SQLite: `packages/adapter-store-drizzle/src/schema-sqlite.ts`; store methods in `sqlite-store.ts`.
- PostgreSQL: new `packages/adapter-store-drizzle/drizzle/0032_dynamic_workflows_pg.sql`, statically imported in `pg-client.ts` (and migration list as done for 0031); schema in `schema-pg.ts`; methods in `pg-store.ts`.
- `packages/protocol/src/ports.ts`: record/input types + `StateStore` methods (`createWorkflowJob`, `getWorkflowJob`, `listWorkflowJobsForRun`, `claimNextWorkflowJob`, `renewWorkflowJobLease`, `updateWorkflowJob`, `addWorkflowWorkers`, `listWorkflowWorkers`, `upsertWorkflowStep`, `getWorkflowStepByOrdinal`, `listWorkflowSteps`, `updateWorkflowStep` — names may follow existing store conventions).
- Indexes: `workflow_jobs(parent_run_id, created_at)`, `workflow_jobs(status, lease_expires_at)`, `workflow_workers(job_id)`, `workflow_steps(job_id, ordinal)`. Cascading cleanup/delete behavior consistent with runs (steps/workers/jobs retained with run history; no FK breaks on run delete if runs are never hard-deleted? mirror existing child-run/run relation patterns).
- SQLite + PG parity tests (store.test.ts style) covering create/get/list/claim/lease/update/unique constraints.
- Root run cancellation: when a root run is cancelled (existing `cancelRun`/stop), mark its queued/running workflow jobs `cancelled` and cancel their running child runs; test. Add `cancel_workflow` cancels one job + its child runs only.

## 2. Server config (`runtime.yaml` `workflow:` + env)

- `packages/core/src/runtime-config.ts`: `RuntimeWorkflowConfig` with spec §4.6 keys (`maxAgentsPerRun` 50, `maxPlansPerRun` 8, `maxWorkersPerPlan` 12, `maxParallel` 4, `maxStepsPerPlan` 50, `maxScriptBytes` 65536, `schemaMaxRetries` 2). Strict parsing/validation like `blueprint`/`worker`; unknown keys throw.
- `apps/cli/src/runtime.ts`: env overrides from spec §4.6 (`DEEPFACTORY_WORKFLOW_MAX_AGENTS_PER_RUN`, `_MAX_PLANS`, `_MAX_WORKERS`, `_MAX_PARALLEL`, `_MAX_STEPS`, `_MAX_SCRIPT_BYTES`, `_SCHEMA_MAX_RETRIES`); validate positive ints; expose resolved `rt.workflow`. Pass `schemaMaxRetries` into the engine path from ticket 01.
- Wire resolved config through `bootstrapRuntime` return -> `startControlPlaneServer`/CLI `serve` engine + workflow executor. CLI local `run`/`agent`/`task` engines get defaults (no workflow tools needed there unless trivial); serve is the workflow surface.

## 3. Plan validation + dynamic worker validation

Create `packages/core/src/workflow-types.ts` (or similar) with `validateWorkflowPlan(input, ctx)`:
- Input shape per spec §4.1; reject non-object/unknown top-level keys, wrong types, size caps: `workers` 1..`maxWorkersPerPlan`, `code` string 1..`maxScriptBytes`, `args` JSON-serializable ≤64 KiB, `limits.maxAgents`/`maxParallel` positive ints (clamp to server caps; reject ≤0/non-int), `workers` names unique/valid/never `foreman`.
- Validate each worker with ticket 01's `validateDynamicWorkerSpec` (roles, harnesses, model/reasoning existing rules, skills in the root run's pinned factory snapshot, forbidden keys, sizes, `systemPrompt` 1..8000, description ≤500).
- Validate `agent()` schemas compile via ticket 01 helper (schemas are inside JS code, so validate at dispatch time in the runtime; also validate returned schema size).
- Plan caps checked against root run totals: job count ≤ `maxPlansPerRun`; total workflow child runs from previous steps/jobs + this plan's projected max ≤ server `maxAgentsPerRun` (check at dispatch time too).
- Errors: throw/return `{ ok:false, problems: string[] }` with human-readable messages; MCP `run_workflow` surfaces them as a tool error and creates nothing. Tests for every rule.

## 4. QuickJS runtime (`workflow-runtime.ts`)

- Add an isolated JS runtime dependency to `packages/core` (e.g. a maintained QuickJS/WASM binding that works under Bun; if async host-call bridge is impractical, use a dedicated Bun `Worker`/process running the interpreter with the same narrow message protocol). Requirements:
  - Execute spec §4.3 as an async function body with top-level `await`/`return`.
  - Expose globals `args`, `agent`, `parallel`, `pipeline`, `phase`, `log`; no `import`/`require`/fs/network/shell/process/timers; `Date`/`new Date()`/`Date.now()`/`Math.random` throw; `console` unavailable (use `log`).
  - Bridge calls are async host promises; only JSON-serializable values cross.
  - Enforce memory/CPU/interruption limits so an infinite loop cannot pin the server (QuickJS interrupt or worker timeout). Script may wait minutes for child runs; that is not CPU time.
  - Script syntax/runtime errors fail the job with a clear error and step/log context (clamped); no crash of server process.
- Unit tests: top-level await/return, args immutable copy, agent/parallel/pipeline ordering & concurrency bound, phase/log capture, determinism guards throw, syntax/runtime errors, size/serialization boundaries.

## 5. Workflow executor (`workflow-executor.ts`) + engine integration

- Extend `CloudAgentRunEngine.spawnChildRun` (ticket 01 internal fields) to accept `dynamicWorker` + `responseSchema`; call with `parentRunId = rootRunId`, `workerName = worker`, `prompt`, `title`, `changes` not on engine, `triggerSource: workflow:<jobId>` (workerName/inputs stored). It already copies parent files via `saveFilesForChild` and enforces repo-factory child caps/budget (`assertMayStartChild`, `usageLimits.findReachedLimit`). Budget/limit failure surfaces as a step/job failure with the existing message.
- Startup: create and start a `WorkflowExecutor` alongside `RunWorkerPool` in `apps/cli/src/cli.ts` serve (and any server bootstrap that owns worker loops); needs `stateStore`, `runEngine`, `workflowConfig`, poll interval/lease TTL from `rt.workerConfig`, and the event callback/event bus for root run events. Stop cleanly on `rt.close`/server stop. Do not run workflow tools from Blueprint runs/stages/dynamic child runs (enforced in MCP + engine).
- Job loop:
  1. Claim queued job or expired-lease running job (`leaseOwner`/`leaseExpiresAt`, heartbeat like run worker); load workers/steps.
  2. Replay script from start with step cache (spec §4.3): on `agent()` compute ordinal/call_hash; if stored step matches and completed → return saved result; if matching running and child adoptable → wait for it; otherwise create/update step (`running`, child_run_id) and spawn child via `runEngine.spawnChildRun`; wait until child terminal by polling state store (200ms–1s interval, cancellation-aware). If server restarts mid-job: lease expires, another pass claims and replays from start adopting existing child by `child_run_id`/hash; completed steps never re-spawn; different hash invalidates later cache.
  3. On child success with `changes: "apply"` (or worker `applyChanges` default and call doesn't override): serialize applies by ordinal (queue per job so an earlier ordinal's apply finishes before a later one; parallel apply steps wait for earlier ordinals) and call the same merge path as `applyChildChanges(rootRunId, childRunId, { allowConflicts: false })`. If root workspace inactive or merge returns conflicts → step fails (`WorkflowApplyError`, conflict files listed), job fails unless script catches? For v1 step failure throws into script; if script catches, later steps may continue but failed apply is surfaced; job result includes logs/step errors. Test both success and conflict.
  4. On child failure/schema exhaustion/cancellation: step failed; `agent()` throws with child's safe error; script may catch; uncaught → job failed with error summary. Store step result/usage/error; update job `result_json` (JSON script return) or `error`.
  5. Cap enforcement: `maxStepsPerPlan` rejects extra `agent()` calls (throw in script), `maxParallel` bounds concurrent child spawns (pipeline/parallel queue), `maxAgentsPerRun` counts existing root child workflow steps across jobs; job status/error clear. Budget limits refuse new children using existing usage limits; running children are not killed.
  6. Cancellation: root run cancel/stop cancels job + running child runs (use `runEngine.cancelRun` or existing cancel cascade); `cancel_workflow` tool cancels one job's children; mark terminal statuses; executor stops script (interrupt runtime or let host throws cancellation).
  7. Events: emit spec §7.3 events on the root run through the same event callback/eventBus as run events (persist to run events so SSE `/api/v1/runs/:id/stream` and events list include them; extend protocol normalized event/event kind types and redaction; keep old clients tolerant). Include job/step/child IDs + phase/log with size caps.
- Timeout/wait semantics: executor runs jobs independently of the foreman's MCP HTTP call; `wait_for_workflow` polls state store/events. **Slot lending:** while the root foreman run is blocked in `wait_for_workflow` (like `wait_for_children`), it must lend its worker concurrency slot so child runs can start at low `worker.concurrency` (reuse/extend the `wait_for_children` mechanism in `multi-agent-mcp.ts` / `cloud-agent-runner.ts`; verify with a concurrency-1 test). `run_workflow` returns immediately after enqueue.

## 6. MCP tools + REST

- `packages/core/src/multi-agent-mcp.ts`: add tools `run_workflow`, `wait_for_workflow`, `list_workflow_jobs`, `cancel_workflow` (schemas/returns per spec §7.1). Authorization: only a **root standalone Agent Run** (no `parentRunId`, not a Blueprint stage/foreman run) whose resolved factory worker has `role === "foreman"`; reject for dynamic child runs, Blueprint runs, non-foreman workers, coordinator tokens. Tool listing (`tools/list`) should omit them for ineligible callers; handler also refuses. Tool descriptions include script API summary + pattern guidance.
- `run_workflow`: validate plan (§3), persist job (`queued`), workers, return `{ jobId, status, planRevision, workers: names, limits }`; validation errors throw readable tool error; enforce caps/no job on error. `wait_for_workflow`: poll up to min(110s, timeoutSec default 60), return spec shape with clamped step results/logs (e.g. summaries ≤4k chars, structured result as JSON if small, else truncated flag); does not create/duplicate work. `list_workflow_jobs`: jobs for caller root run (no script unless requested? exclude script/prompts from list to keep small; include status/result/error summary/workers names/timestamps). `cancel_workflow`: cancel job + children; reject non-owner job.
- `packages/core/src/server.ts`: `GET /api/v1/runs/:id` Agent Run response includes `workflowJobs` (spec §7.2; jobs with workers specs and steps; include script? Yes plan/audit: include script and worker specs for run viewers; redact via existing patterns) — only for runs that have jobs; keep response size bounded (limit steps/logs). Update admin/CLI consumers only if type requires. Also include workflow job/step info on child run detail? Not required; child run's `inputs.dynamicWorker` already audit.
- Docs: `(user-guide)/cloud-runs/multi-agent-orchestration.mdx` (new "Dynamic workflows" section: foreman `run_workflow` tool, plan/worker/step contract, separate child runs, caps, no recursion, budgets, slot lending, cancel), `(user-guide)/reference/rest-api.mdx` (run detail `workflowJobs`, SSE event kinds), `self-hosting/runtime-yaml.mdx` (workflow config block), `(user-guide)/reference/environment-variables.mdx` (env overrides), `developers/protocol-ports.mdx` if new event types cross ports; `.cursor/skills/verify/child-runs.md`, `cloud-agent-runs.md`, `webhooks-and-triggers.md` as applicable. Full docs:check/docs:changed.

## 7. Tests (minimum)

- Store parity CRUD/claim/lease (SQLite + PG if services available; otherwise report skipped).
- Plan validation rules + caps; script runtime unit tests.
- Executor with fake/mock harness + local sandbox (using existing test harness patterns in `packages/core/test/`): fan-out review → adversarial verify creates N separate child runs (parentRunId root, distinct sandboxes/records in test), steps persisted, job result returned; sequential apply changes merge into root workspace; parallel apply ordering; conflict fails; loop-until-check-passes; schema failure retries then failure; budget cap refusal; `maxStepsPerPlan`/`maxParallel`/`maxAgentsPerRun`; cancellation cancels children; resume/restart: simulate lease expiry + second executor pass, assert completed steps/children are adopted (no duplicate child runs) and job completes; dynamic child runs cannot call workflow/spawn tools; non-foreman/Blueprint/dynamic callers refused tools; wait slot-lending with concurrency 1.
- `GET /api/v1/runs/:id` includes `workflowJobs`; SSE event emission.
- Run real checks per shared rules; PR body with pr-skill template + architecture/event diagram image + screenshot/CLI output.
