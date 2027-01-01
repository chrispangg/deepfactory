# Spec: Dynamic Workflows — foreman-planned workers and strategies over child Agent Runs

Status: **Implementation-ready — decisions below are binding.**
Repo: `chrispangg/deepfactory`, base `main`.
Grounding: `main` at `d38024c` (2026-01-01), after PR #43 (repo factory `implement → review → handoff`) and PR #40 (Factory Schedules). Symbols named below are authoritative if line numbers drift.
Tickets: [`docs/tickets/dynamic-workflows/`](../tickets/dynamic-workflows/README.md).

## 1. Summary

We offer single **Agent Runs** and static **Blueprint Runs**. This spec adds one new surface: a **Dynamic Workflow** — a top-level Agent Run whose `foreman` worker plans **dynamic workers** and a **strategy script** at runtime, then executes each task as a **separate child Cloud Agent Run**.

There is **no new top-level Run kind** in v1. The root run remains an Agent Run (existing sandbox, chat, budget, cancellation, snapshot, PR delivery, UI). A workflow is a capability of a standalone Agent Run whose worker role is `foreman`:

1. The foreman inspects the task/repo, then calls the MCP control tool `run_workflow({ workers, code, args?, limits? })`.
2. The server validates and confines the plan (worker specs + JavaScript strategy), persists it (`workflow_jobs`, `workflow_workers`, `workflow_steps`) and starts a durable **workflow job**.
3. A server-side **workflow executor** runs the strategy in an isolated deterministic JS runtime (QuickJS/WASM) with a narrow bridge. Every `agent()` call spawns (or adopts) a **child Agent Run** with its own sandbox, a run-scoped **dynamic worker spec**, an optional JSON output schema, and the parent's files copied at spawn (existing `spawnChildRun` semantics).
4. When a step finishes, `changes: "apply"` merges the child's changes back into the root run's workspace through the existing child-change merge path (`getChildChanges` / `applyChildChanges`). Read-only workers apply nothing. The root run remains the single PR surface.
5. The foreman polls with `wait_for_workflow(jobId, timeoutSec)` (≤110 s per call, existing MCP wait ceiling), gets the compact result and step summaries, may run further workflow jobs (e.g., research → implement → verify), then finishes the root turn and opens one PR as usual.

Blueprints stay static, gitops-authored, gated pipelines. A workflow plan is model-authored and pinned per job for audit; it can be rendered like a plan/blueprint in the UI. Promoting a good plan into factory files is a future feature (§12).

## 2. Goals and non-goals

### Goals

- Foreman creates **worker types at runtime** (personas such as implementer, reviewer, verifier, architect, researcher) without editing `factory.yaml`.
- Foreman writes **tasks and strategies** in code (LangChain dynamic-subagent / Claude workflow patterns): fan-out and synthesize, classify-and-act, adversarial verification, generate-and-filter, tournament, loop-until-done.
- Each task runs in a **separate new Cloud Agent Run** (its own sandbox, context and budget accounting), not inline in the foreman's sandbox.
- Structured, validated results (`responseSchema`) so scripts can branch/filter on real JSON.
- Durable step state: resume/replay after restart without duplicating completed work; progress UI; cancellation; audit trail of plans/workers/steps.
- Only compensate for observed risks: hard caps, budgets, isolation, confinement, no privilege escalation.

### Non-goals (v1)

- New run kind `kind: "workflow"`, dedicated `deepfactory workflow` CLI suite, saved/reusable workflow registry or factory `workflows/` definitions. (Stored jobs/plans are the substrate for promotion later.)
- Dynamic Blueprint stages or any change to `BlueprintOrchestrator` stage graphs. Blueprint stage/foreman runs do **not** receive workflow tools in v1.
- Inline subagents as the workflow task executor. Inline concurrency default/config is a separate prerequisite ticket (`00-inline-subagent-concurrency.md`).
- Recursive dynamic workers (`depth > 1`): dynamic child runs cannot spawn children or call workflow tools.
- Human gates or interactive questions inside a running workflow job. The foreman may use `AskUserQuestion` before/after a job.
- Repo-factory workflow definitions. Repo-factory root runs may use workflows only within their existing limits (e.g. 10 child runs per task/reply/retry, inherited networkPolicy/secrets); dynamic workers never gain new hosts, secrets, images or runners.

## 3. Terms

| Term | Meaning |
| --- | --- |
| Root run | Top-level Agent Run with a factory worker whose role is `foreman`; owns sandbox, chat, budget, PR, SSE and cancellation. |
| Workflow job | One `run_workflow` call: plan revision, workers, script, args, limits, status, result/error. |
| Dynamic worker | Job-scoped worker spec (`workers[]` in the plan). Never written to factory files or snapshots; recorded on the job and on the child run it staffs. |
| Step | One `agent()` call in the script; has an ordinal, call hash, worker, prompt, schema, changes mode, and at most one child Agent Run. |
| Planner | The root run's foreman worker (existing trusted factory worker). It is the only worker that can call workflow tools. |

## 4. Plan and script contract

### 4.1 `run_workflow` input

```ts
interface WorkflowPlanInput {
  workers: DynamicWorkerSpec[];          // required, 1..maxWorkersPerPlan
  code: string;                          // required, JS async-function body, <= maxScriptBytes
  args?: unknown;                        // optional JSON value (default {}), <= 64 KiB serialized
  limits?: {
    maxAgents?: number;                  // default = worker count? see §7; clamped by server caps
    maxParallel?: number;                // clamped by server caps
  };
}
```

### 4.2 Dynamic worker spec

```ts
interface DynamicWorkerSpec {
  name: string;                          // ^[a-z][a-z0-9_-]{0,31}$; unique per job; never "foreman"
  description?: string;                  // <= 500 chars
  systemPrompt: string;                  // 1..8000 chars; becomes the worker's base prompt
  role?: "implement" | "review" | "verify" | "research"; // label/UI only; default "implement"
  harness?: string;                      // must be a configured server harness (except mock unless forced)
  model?: string;                        // validated with the same rules as run start; default = parent's model
  reasoningLevel?: string;               // same validation/allowlist as run start; default = parent's
  skills?: string[];                     // names of skills in the root run's pinned factory snapshot only; default []
  applyChanges?: boolean;                // default false: agent() results do not change root workspace unless true/overridden
}
```

**Forbidden in a dynamic worker spec (rejected at validation, never silently dropped):** `secrets`, `networkPolicy`, `mcpServers`, `hooks`, `runner`, `spawnableBy`, `requiredRepos`, or `role: "foreman"`. Unknown keys are rejected. Skills are restricted to factory skill names already present in the root run's pinned factory snapshot; a missing skill rejects the plan. A dynamic worker inherits the root run's repo/runner/networkPolicy/secret scope and budget; it cannot add any. `harness`/`model`/`reasoningLevel` validation reuses the existing run-start rules (`cloud-agent-runner.ts` model/reasoning validation, available harness map). Missing harness/model/reasoning inherit the root run's values.

Validation failures reject the `run_workflow` call with a readable list of problems; **no job or child run is created**. The foreman can repair the plan and call again (bounded by `maxPlansPerRun` accepted/attempted jobs — only accepted jobs count).

### 4.3 Script runtime contract

The script is executed as the body of an async function (`async function (globals) { ... }`), with top-level `await` and `return` allowed. The return value must be JSON-serializable (default `null`); it is stored as the job result.

Globals exposed:

| API | Semantics |
| --- | --- |
| `args` | Deep-frozen copy of the plan's `args` (default `{}`). |
| `await agent(spec)` | Dispatches one child Agent Run (see §4.4). Resolves to parsed JSON when `schema` is given, otherwise the child's final summary string. Throws on validation failure, child failure/cancellation, schema retry exhaustion, or apply conflict. |
| `await parallel(tasks)` | Acronym-free `Promise.all` helper: awaits an array of `agent()` promises (or zero-arg functions returning them), resolves results in input order, rejects on first rejection. (Native `Promise.all` also exists; scripts may use it.) |
| `await pipeline(items, fn)` | Runs `fn(item, index)` for each item with bounded concurrency (`limits.maxParallel`), preserves input order, resolves to results. Rejects on first rejection. |
| `phase(title)` | Records a phase marker (≤120 chars) on the job for progress/events grouping. |
| `log(message)` | Records a log line (clamped to 2,000 chars) on the job events; not returned in the model context except via `wait_for_workflow` step/log summary caps. |

**Disabled / unavailable:** `import()`, `require`, `process`, `fetch`, filesystem, network, shell, timers, `Date`/`new Date()`/`Date.now()`, `Math.random` (throw on access/call so replay is deterministic). `console` is not available; use `log()`. Only the bridge APIs cross the runtime boundary.

**Determinism and step cache:** each `agent()` gets a zero-based `ordinal` in invocation order (deterministic even under parallel calls because calls are registered when the promise is created). The step's `call_hash` = SHA-256 of `{ ordinal, worker, prompt, title, schema, changes }`. On resume/replay, a step with the same `ordinal` and `call_hash` in a completed state returns its saved result without spawning a child; a step with the same hash still running/adoptable attaches to its child run; a different hash starts a new child run and invalidates later ordinals' cache (replayed from that point). Plan/script changes are a new job (new plan revision), never a mutation of an existing job.

### 4.4 `agent()` call

```ts
await agent({
  worker: "reviewer",        // required; must name a worker in this job
  prompt: "Review ...",      // required, 1..32000 chars
  title?: "Review auth.ts",  // optional <= 120 chars        (stored on child run title)
  nodeId?: "review-auth",    // optional; must name a node in plan graph when present
  schema?: { ... },          // optional JSON Schema (AJV draft 2020-12, size <= 16 KiB serialized)
  changes?: "apply" | "none",// optional; defaults to workers[worker].applyChanges ?? false
  timeoutSec?: number,       // optional advisory timeout for this step (1..3600); child run limits still apply
});
```

- Live steps map deterministically to plan graph nodes (exact `nodeId`, then worker + title, then first unused node of that worker / loop-or-revise node; unmatched steps are appended, never hidden). Graph metadata is display-only and never changes script execution semantics or privileges.
- Creates a **child Agent Run** with `parentRunId = rootRun.id`, `workerName = worker`, `inputs.dynamicWorker = { jobId, workerName, role, description, systemPrompt, skills, applyChanges }` (the pinned spec snapshot), `inputs.responseSchema = schema` when present, model/harness/reasoning from worker spec (defaults from root), repoSpec = copy of root's repo with `workingBranch` unset and `autoCreatePr: false` (existing `spawnChildRun` behavior), triggerSource `workflow:<jobId>` (may be stored under existing `triggerSource` text; `parentRunId` still set).
- Child runs cannot push or open PRs. They inherit root files via existing `saveFilesForChild` snapshot.
- `changes: "apply"`: after the child succeeds, the runtime calls the same merge path as `applyChildChanges` (`CloudAgentRunEngine.applyChildChanges(rootRunId, childRunId, { allowConflicts: false })`) into the root workspace. If the root workspace isn't active (should only happen if the root run stopped), the job fails and children are cancelled. Apply is ordered by step `ordinal`: parallel apply steps wait for earlier ordinals' applies so merges are deterministic. Conflicts fail the step (with file list); never force-resolve. Read-only steps never touch the root workspace.
- The child run's progress counts toward the root run's existing child-run usage/budget accounting (`UsageLimits.findReachedLimit(parent)`); a reached limit refuses new steps with a clear `TASK_LIMIT_REACHED`/budget error and fails the job.
- Child runs created by workflow do **not** receive spawning capabilities: `spawn_child_run`, `spawn_subagent`, `run_workflow`, `wait_for_workflow`, `list_workflow_jobs`, `cancel_workflow` are refused/filtered for runs whose `inputs.dynamicWorker` is set. Depth is always 1.

### 4.5 Structured output (`responseSchema`)

- The engine passes the schema to the worker prompt as an appended instruction: "Finish your final reply with only a JSON value matching this JSON Schema; no prose or code fences unless unavoidable." Prefer a clear final JSON object.
- On run completion, the engine extracts the final summary text and parses JSON (strip a single surrounding ```json fence if present), then validates with AJV (package `packages/spec` already depends on `ajv`; reuse `ajv/dist/2020`).
- On parse/validation failure, automatically follow up the same child run (existing followup/resume path) with the validation error and "return only JSON", up to `workflow.schemaMaxRetries` (default 2, server config). If still invalid, the child run fails with `errorCode = "RESPONSE_SCHEMA_INVALID"` and a safe error summary; the step fails (script may catch).
- On success, store the parsed value at `run.outputs.structuredOutput`, and include `structuredOutput` in MCP summaries/step results. Raw summary remains in `run.outputs.summary`.
- A schema that AJV cannot compile rejects the plan up front.

### 4.6 Server limits (`runtime.yaml` `workflow:` block)

New optional `RuntimeProfileConfig.workflow` parsed strictly like `blueprint`/`worker` (unknown keys throw; invalid values throw on start). Environment overrides follow existing naming style (`DEEPFACTORY_WORKFLOW_<KEY>`).

```yaml
workflow:
  maxAgentsPerRun: 50          # all workflow child runs per root run (default 50; env DEEPFACTORY_WORKFLOW_MAX_AGENTS_PER_RUN)
  maxPlansPerRun: 8            # accepted run_workflow jobs per root run (default 8; env DEEPFACTORY_WORKFLOW_MAX_PLANS)
  maxWorkersPerPlan: 12        # workers per job (default 12; env DEEPFACTORY_WORKFLOW_MAX_WORKERS)
  maxParallel: 4               # concurrent child runs per job (default 4; env DEEPFACTORY_WORKFLOW_MAX_PARALLEL)
  maxStepsPerPlan: 50          # agent() calls per job (default 50; env DEEPFACTORY_WORKFLOW_MAX_STEPS)
  maxScriptBytes: 65536        # script size (65536)
  schemaMaxRetries: 2          # structured-output retries (2)
```

Per-plan `limits.maxAgents`/`limits.maxParallel` are clamped to `maxStepsPerPlan`/`maxParallel` (and count against `maxAgentsPerRun`). Worker concurrency remains governed by `worker.concurrency`; child runs queue like any other run. Repo-factory limits (10 children per task/reply/retry) still apply and can make a workflow fail earlier with the existing clear error.

## 5. Persistence

New tables in **SQLite and PostgreSQL**, migration `packages/adapter-store-drizzle/drizzle/0032_dynamic_workflows_pg.sql` plus `0033_workflow_plan_graph_pg.sql` (adds nullable `workflow_jobs.graph_json` and `workflow_steps.node_id`), both statically imported in `pg-client.ts`, mirrored in `schema-sqlite.ts`/`sqlite-store.ts`/`pg-store.ts` (same pattern as 0026/0029/0031). Add `StateStore` methods in `packages/protocol/src/ports.ts` and both stores.

```text
workflow_jobs
  id                 text primary key          -- wfj_<8>
  parent_run_id      text not null             -- root Agent Run id
  factory_id         text                      -- root run's factoryId when set
  plan_revision      integer not null          -- 1-based job number on this root run
  status             text not null             -- queued | running | completed | failed | cancelled
  script             text not null
  args_json          text not null default '{}'
  limits_json        text not null default '{}'
  graph_json         text                      -- optional validated display-only plan graph metadata
  result_json        text                      -- JSON script return on completion
  error              text
  lease_owner        text
  lease_expires_at   text
  created_at, started_at, finished_at, updated_at text

workflow_workers
  id                 text primary key          -- wfw_<8>
  job_id             text not null
  parent_run_id      text not null
  name               text not null
  spec_json          text not null             -- validated DynamicWorkerSpec
  created_at         text not null
  unique(job_id, name)

workflow_steps
  id                 text primary key          -- wfs_<8>
  job_id             text not null
  parent_run_id      text not null
  ordinal            integer not null
  call_hash          text not null
  worker_name        text not null
  title              text
  node_id            text                      -- optional plan graph node mapping
  prompt             text not null
  schema_json        text
  changes            text not null             -- apply | none
  child_run_id       text
  status             text not null             -- pending | running | succeeded | failed | cancelled
  result_json        text                      -- serialized resolved value (structured or string)
  error              text
  usage_json         text
  created_at, started_at, finished_at text
  unique(job_id, ordinal)
```

Store methods (names indicative, match existing style): `createWorkflowJob`, `getWorkflowJob`, `listWorkflowJobsForRun`, `claimNextWorkflowJob`, `renewWorkflowJobLease`, `updateWorkflowJob`, `addWorkflowWorkers`, `listWorkflowWorkers`, `upsertWorkflowStep`, `getWorkflowStepByOrdinal`, `listWorkflowSteps`, `updateWorkflowStep`. Child run dynamic worker spec + response schema live in `runs.inputs` (existing JSON column) — no `runs` schema change. All new JSON goes through the existing redactor before persistence/stream where existing run paths redact (scripts/worker prompts are model output, not secrets; still run through `SecretRedactor`).

## 6. Execution engine

New `packages/core/src/workflow-*.ts` modules:

- `workflow-types.ts` — plan/worker/step/validation types and limits.
- `workflow-runtime.ts` — QuickJS/WASM isolated execution (use a maintained QuickJS WASM binding compatible with Bun; add as dependency to `packages/core`; no host fs/network/process). Provide async host bridge for `agent`, `parallel`, `pipeline`, `phase`, `log`; interrupt/memory limits; JSON-serializable boundaries only; deterministic globals (no Date/random). If the chosen binding cannot host async calls cleanly, run the interpreter in a dedicated Bun `Worker` process with the same message bridge — decision belongs to the implementer; the contract above is binding.
- `workflow-lifecycle.ts` — the single policy for how a workflow step or cancelled job ends: `settleWorkflowStep` persists a terminal step and emits exactly one `workflow_step_completed`; `cancelWorkflowSteps` cancels every pending/running step (including steps that never got a child run) and cascades to active child runs (`cancelChildRunIfActive`); `finalizeCancelledWorkflowJob` flips the job, cancels its steps/children and emits one `workflow_job_completed`. `WorkflowExecutor`, `cancelWorkflowJob` and `CloudAgentRunEngine.cancelWorkflowJobsForRoot` only decide *why* a step/job ends (architecture diagram: `docs/prototypes/workflow-lifecycle/lifecycle-policy.svg`).
- `workflow-executor.ts` — durable job runner started by the server runtime alongside `RunWorkerPool` (and CLI local commands that start runs? serve is required for workflows; CLI `run`/`agent` may start workflows if engine is present — see ticket). Responsibilities:
  - Claim queued jobs (or expired-lease running jobs) with `lease_owner` + `lease_expires_at`, heartbeat while active (lease like runs/Blueprint tasks).
  - Create workers/steps from the validated plan; call `runEngine.spawnChildRun(rootRunId, { prompt, title, worker: workerName, workerSpec, responseSchema, triggerSource }, { ... })` (extend engine signature in ticket 01). Wait for child completion by polling `stateStore.getRun`/events; the runtime process holds the JS context for the job while waiting.
  - Persist steps status/result; apply changes via `runEngine.getChildChanges`/`applyChildChanges` for `changes: "apply"`, serialized by ordinal.
  - Handle cancellation: when the root run's `cancelRequestedAt` is set / root cancelled, cancel child runs and mark job `cancelled`; expose `cancel_workflow` tool to cancel a single job (its running children are cancelled).
  - Restart recovery: on server start/lease recovery, replay the script from the beginning against persisted completed steps (matching ordinal+call_hash) and adopt existing child runs via step.child_run_id; never spawn a duplicate child for a matching completed or running step. If a step's child run failed/cancelled, replay that step's saved failure or re-raise; scripts can catch and retry with a new call? Retrying the same ordinal/hash while child failed: v1 returns the failed outcome (throws); a new script/job is needed for retry. Completed steps never re-run.
  - Emit events (§7.3) via existing event bus/stream for the root run.
- Wire into runtime: `RuntimeProfileConfig.workflow`; `bootstrapRuntime` returns resolved workflow config; `startControlPlaneServer`/CLI `serve` starts executor when run engine exists; CLI local commands that construct engines inherit defaults; `BlueprintOrchestrator` not affected (no workflow tools for Blueprint runs).

Wait/blocking semantics: `wait_for_workflow` is an MCP tool call that polls the state store (like `wait_for_children`) up to min(110 s, timeoutSec). The root foreman run's worker slot must be lent while waiting using the same mechanism as `wait_for_children` (see `runsHere`/`executeRun` handling in `multi-agent-mcp.ts`), so child runs can start even at `worker.concurrency` 1–2. `run_workflow` returns immediately after validation/persist/enqueue; the executor does the waiting work.

## 7. MCP tools, REST, events, UI

### 7.1 MCP tools (`packages/core/src/multi-agent-mcp.ts`)

Only available to a **root standalone Agent Run** whose resolved worker has `role === "foreman"`; not to Blueprint foreman/stage runs, not to child runs, not to dynamic workers (enforced server-side by caller run checks, not just tool listing).

| Tool | Contract |
| --- | --- |
| `run_workflow` | `{ workers, code, args?, limits? }`. Validates/confines plan, enforces caps, persists job/workers, starts executor. Returns `{ jobId, status, planRevision, groups? }`. Validation failure throws a readable JSON-RPC tool error listing problems (no job created). |
| `wait_for_workflow` | `{ jobId, timeoutSec? (1..110) }`. Waits up to timeout for job terminal; returns `{ jobId, status, completed, timedOut, result?, error?, steps: [{ ordinal, worker, title, status, childRunId, result?, error? }], usage? }` with prompt/result sizes clamped. |
| `list_workflow_jobs` | `{}`. Lists this root run's jobs with status, planRevision, workers names, timestamps, result/error summary. |
| `cancel_workflow` | `{ jobId }`. Cancels job and its running child runs; root run continues. |

Tool descriptions include the script API summary and a short patterns reminder. Tools are not exposed to coordinator-role tokens or child runs.

### 7.2 REST

- `GET /api/v1/runs/:id` (Agent Run response) includes `workflowJobs`: array of `{ id, planRevision, status, workers: [...specs], steps: [...], result?, error?, createdAt, startedAt, finishedAt, usage? }` (omit/`[]` when none). The existing `/api/v1/runs/:id/subagents`/children endpoints continue to show steps as ordinary child runs (`parentRunId`).
- No new mutation endpoints required; starts happen via foreman tool call. Add docs to `rest-api.mdx` for the run-detail field and event kinds.

### 7.3 Events / SSE

Define and persist new run event kinds on the root run (extend protocol `NormalizedEvent`/run event union + client types + redaction + `events` persistence + SSE broadcast):

- `workflow_job_started` `{ jobId, planRevision, workers }`
- `workflow_phase` `{ jobId, title, atOrdinal? }`
- `workflow_log` `{ jobId, message }`
- `workflow_step_started` `{ jobId, stepId, ordinal, worker, title, childRunId }`
- `workflow_step_completed` `{ jobId, stepId, ordinal, worker, status, childRunId, error? }` (include usage/cost summary if cheap)
- `workflow_job_completed` `{ jobId, status, error? }`

All go through `SecretRedactor`. Unknown/old clients ignore new kinds.

### 7.4 UI

In the run chat page (`apps/web/src/features/chat/`), render workflow jobs for an Agent Run:

- A `Workflow` panel/card in the run view (near Details/Factory panel; follow Bulletproof React import rules — shared types in `src/types`, generic graph primitives in shared `src/components/plan-graph.tsx`/`src/lib/plan-graph-layout.ts`, feature UI under `src/features/chat`, no cross-feature imports; no barrels; static-export-safe).
- **DAG + transcripts:** render a Blueprint-style React Flow plan graph (metadata or live fallback from phases/steps/timing; phases/parallel lanes, node status borders/icons, planned/used/loop/revise edges, legend; accessible buttons; desktop + phone). A workflow sessions strip lists the standalone foreman conversation first with user-facing label **Default** (internal worker/role stays `foreman`), then each step's child run; selecting a DAG node, session tab or step card lazily loads `GET /api/v1/runs/:childRunId` + `/events` and renders the child transcript read-only with the same `TurnList` grammar/components as Blueprint sessions (markdown, tool calls/results, errors, structured final result, inline subagents) plus a link to open the full child run. Root foreman transcript stays the default view; active children refresh on workflow events/reloads.
- Per job: plan revision/status, **Workers** list (name, role, model/harness, system prompt view), phases/logs, and **step cards** (ordinal, worker, title, status, child run link, prompt excerpt, result summary or structured result preview, error). Live-update from SSE events / job refresh.
- Show `childRunId` links to `/chat?id=<childRunId>`; show workflow result/error and total cost/usage if available.
- Offline sample mode data optional but if added use `sample-data.ts`; e2e/browser test with a fake workflow job (or mocked SSE) to prove rendering and child link; real UI screenshots for PR.

## 8. Foreman guidance and factory files

- Update `factory/workers/foreman/worker.md` (post-PR #43 repo factory) with concise instructions: when to use `run_workflow` vs a simple run, how to define read-only workers (`applyChanges: false`) vs implementers (`applyChanges: true`), parallel read-only fan-out vs serialized applies, and a pointer to the `workflow-planning` skill.
- Add `factory/skills/workflow-planning/SKILL.md` with 4 compact templates + rules: fan-out → synthesize, classify-and-act, adversarial verification, loop-until-finish/fix; caps and no recursion.
- Hosted `org-default` definition is synced from repo `factory/` files by the coordinator after merge (existing process), so the hosted factory gets the same guidance.
- Docs mapping (per `AGENTS.md`): `multi-agent-mcp.ts` → `(user-guide)/cloud-runs/multi-agent-orchestration.mdx`, `(user-guide)/reference/rest-api.mdx`; `runtime-config.ts`/`apps/cli/src/runtime.ts`/`.env.example` → `self-hosting/runtime-yaml.mdx`, `(user-guide)/reference/environment-variables.mdx`; `cloud-agent-runner.ts`/sandbox/workspace files → concept/cloud-runs docs; `apps/web/src` → `(user-guide)/foundry-config/studio-and-analytics.mdx`, `developers/extending-control-plane.mdx`, `(user-guide)/index.mdx`; CLI changes → `(user-guide)/reference/cli.mdx`, `(user-guide)/quickstart.mdx`, `foundry-config/validation-and-inspection.mdx`; update `.cursor/skills/verify/*.md` matching files and `README.md` if highlights change.

## 9. Security and confinement

- **Untrusted plan/script:** QuickJS/WASM with no host capabilities except the bridge; bridge only dispatches child runs/logs/phases; no direct fs/shell/network/imports/process/env; no timers; no Date/random. Script/args/worker sizes capped; AJV schema compile check.
- **Untrusted worker prompts:** run-scoped specs cannot elevate privileges: no secrets, networkPolicy, MCP, hooks, runner, spawnableBy, or foreman role; skills limited to existing factory snapshot skills; harness/model/reasoning validated against server rules; inherit root repo/network/secrets/budget; child runs cannot push/PR, spawn children or run workflows. No recursion.
- **Caps/budgets:** per-job caps (workers/steps/script/args/schema), per-root-run caps (agents/plans), server `workflow` config, existing root/child budget accounting, worker concurrency, cancellation. A reached budget refuses new child runs; existing running children finish as today.
- **Repo factories:** existing limits remain (child-run cap 10, host/image/secret confinement, inherited networkPolicy). Dynamic worker specs cannot add any. Root must be a trusted worker with role `foreman` from the pinned factory snapshot; dynamic workers can never act as planner.
- **Audit/redaction:** plans, workers, script, args, steps and results persist under the root run and pass through existing secret redaction on storage/streaming; UI/API expose metadata to members with run read access.

## 10. Acceptance and tests

Required automated coverage (detailed per ticket):

- Unit: worker spec validation/confinement; plan limits/caps/args/size/AJV; script runtime determinism (Date/random/imports rejected), `agent/parallel/pipeline/phase/log`, error propagation, step cache/replay; structured output parsing/validation/retry.
- Integration (fake/mock harness + local sandbox or engine seams): fan-out review with adversarial verification spawning separate child runs; loop-until-check-passes with a bounded retry; parallel apply ordering/conflict; budget refusal; child-run no-recursion/no-spawn tools; cancellation cascades; restart/resume adopts completed steps without duplicate children; repo-factory child cap.
- API/UI: `GET /api/v1/runs/:id` includes `workflowJobs`; SSE events stream; UI renders workers/phases/steps and links child runs; e2e with sample/fixture.
- Dogfood after merge + hosted org-default sync: run a real dynamic workflow from the hosted factory's foreman worker on DeepFactory (e.g., fan-out review of changed files with adversarial verify, or loop-until-verify-passes) and confirm one PR, step child runs, costs, and UI evidence; sync Factory Library `MEMORY.md`.
