# Ticket 01 — Dynamic workers on child Agent Runs + validated structured output

**Depends on:** none (foundation for 02/03). **Blocks:** 02, 03.
Read [`docs/specs/dynamic-workflows.md`](../../specs/dynamic-workflows.md) §4.2, §4.4, §4.5, §9 first.

## Goal

Let the workflow runtime (ticket 02) create child Agent Runs staffed by **run-scoped dynamic worker specs** and request **validated JSON output** (`responseSchema`), without adding any privilege-escalation path and without exposing these internal controls as arbitrary public API input.

## 1. Dynamic worker specs in the engine

- Add types (protocol or core, exported for workflow runtime + tests):

```ts
export interface DynamicWorkerSpec {
  name: string;                 // ^[a-z][a-z0-9_-]{0,31}$; never "foreman"
  description?: string;         // <= 500 chars
  systemPrompt: string;         // 1..8000 chars
  role?: "implement" | "review" | "verify" | "research"; // default "implement"
  harness?: string;
  model?: string;
  reasoningLevel?: string;
  skills?: string[];            // existing factory skill names only
  applyChanges?: boolean;       // default false
}
```

- Add an **internal** field to `CreateCloudRunRequest` (`packages/core/src/cloud-agent-runner.ts`): `dynamicWorker?: DynamicWorkerSpec` and `responseSchema?: Record<string, unknown>` (plus `triggerSource` override if needed). Do **not** accept these on public `POST /api/v1/runs` (server `prepareStartObject` ignores/rejects unknown public fields — add a test that public REST cannot set `dynamicWorker`/`responseSchema`). Workflow runtime calls `runEngine.spawnChildRun(...)` with these fields internally.
- Persist the pinned spec on the child run in `runs.inputs` (e.g. `inputs.dynamicWorker = { jobId?, workerName, role, description, systemPrompt, skills, applyChanges }` and `inputs.responseSchema` when present). `RunRecord.workerName` stays the dynamic worker's name (label); `inputs.dynamicWorker` is the authoritative spec for execution, audit and UI.
- Worker resolution in `cloud-agent-runner.ts` (where `findWorker(factory, initialRun.workerName)` and worker prompt/harness/model/runner/skills/secrets/networkPolicy are resolved):
  - If the run has `inputs.dynamicWorker`: validate the spec again at run start (name/shape; `role !== "foreman"`; skills exist in the pinned factory; harness exists in `this.harnesses`; model/reasoning pass existing run-start validation at ~L503; sizes); on failure fail the run with a clear error.
  - Effective prompt = spec.systemPrompt plus the standard run/workspace context that normal workers receive (keep existing subagent/workspace instructions/prepended repo conventions consistent with how worker prompts are staged; don't lose AGENTS.md instructions the harness stages) — implementer should inspect `cloud-agent-runner.ts` prompt staging and reuse the same path, substituting the worker prompt.
  - Effective harness = spec.harness ?? parent/root harness (resolve from initial run values — `spawnChildRun` should default harness/model/reasoning from parent when spec omits them, instead of `findWorker` lookup); effective model/reasoning = spec values ?? parent values; runner = parent's runner; skills = spec.skills staged like factory skills; args/env/auth same inherited allowed keys.
  - Effective secrets scope, networkPolicy, repoSpec, repoFactory limits, budgets, image allowlist = parent/root's existing scope (never from spec). `findNetworkPolicy` for a dynamic run uses the parent/root factory policy.
  - `spawnableBy` does not apply to dynamic workers.

## 2. No recursion / no privilege escalation

- Dynamic child runs (any run with `inputs.dynamicWorker`) must be refused these MCP tools in `packages/core/src/multi-agent-mcp.ts` (filter from tool list and reject in handler, server-side check not just prompt):
  - `spawn_child_run`, `spawn_subagent`, `run_workflow`, `wait_for_workflow`, `list_workflow_jobs`, `cancel_workflow` (workflow tools arrive in ticket 02 — add the guard hook now / reject unknown tool names consistently).
  - They may keep normal harness tools and basic MCP tools they need (e.g. `AskUserQuestion`/mailbox? Keep existing child-run capabilities except spawning/workflow tools; `get_child_changes`/`apply_child_changes` for a leaf with no children are harmless but not needed). Also enforce in `CloudAgentRunEngine.spawnChildRun`/`spawnInlineSubagent`: a run with `inputs.dynamicWorker` cannot start children/subagents (defense in depth).
- Public `POST /api/v1/runs` cannot set `dynamicWorker` or `responseSchema`; only the workflow engine path can.
- Add tests proving a dynamic child run cannot spawn children/subagents/workflows and that specs with forbidden keys (`secrets`, `networkPolicy`, `mcpServers`, `hooks`, `runner`, `spawnableBy`, `requiredRepos`) or `role: "foreman"`/unknown keys are rejected by the shared `validateDynamicWorkerSpec(spec, { factory, harnesses, parentDefaults })` helper (export it from core for ticket 02's plan validation). Skills not in factory are rejected; harness not configured is rejected; model/reasoning invalid rejected.

## 3. Structured output (`responseSchema`)

- Add the shared validation helper in core (use `ajv/dist/2020` already available via `packages/spec` dependency; add `ajv` to `packages/core/package.json` if needed, or expose a helper from `packages/spec`): compile schema, enforce size cap ≤ 16 KiB serialized, reject invalid/contradictory schemas up front with clear error.
- On run completion in `cloud-agent-runner.ts` where `outputs.summary` is finalized:
  - If `inputs.responseSchema` is absent: unchanged.
  - If present: extract final summary text, strip a single surrounding ```json / ``` fence if present, parse JSON, validate against schema.
  - On success: store parsed value at `outputs.structuredOutput`; keep `outputs.summary` as before; mark run succeeded.
  - On failure: automatically follow up the same run (reuse existing follow-up message path/resume behavior) with the validation error and "Return only JSON matching the schema", up to `workflow.schemaMaxRetries` (default 2; define the config default constant now; runtime wiring arrives in ticket 02 or add `schemaMaxRetries` default constant in core config used here). If still invalid after retries: fail the run with `errorCode: "RESPONSE_SCHEMA_INVALID"` and a safe error message (no raw secret content), persist nothing leaking.
- Prompt instruction: append the schema instruction to the child worker's prompt/message when `responseSchema` is present (state schema + "final reply must be only a JSON value; no prose/code fences").
- Expose `structuredOutput` in MCP `summarizeRunForMcp` (`packages/core/src/multi-agent-mcp.ts`) and in run detail already returned by `GET /api/v1/runs/:id` (outputs include it); tests.

## 4. Tests / docs / verification

- Core unit tests (`packages/core/test/`): `validateDynamicWorkerSpec` accept/reject matrix; dynamic child run resolution (prompt/skills/harness/model inherited vs overridden, secrets/network inherited, forbidden spec keys); no-recursion guards; response schema validation success/fenced JSON/retry-then-success/retry-exhaustion failure; public REST cannot supply internal fields.
- Keep existing child-run tests green; update `summarizeRunForMcp` expectations if any.
- Docs-with-every-feature: update `apps/web/content/docs/(user-guide)/cloud-runs/multi-agent-orchestration.mdx` (dynamic worker specs are run-scoped for workflow tasks; child runs cannot spawn; structured output) and `(user-guide)/reference/rest-api.mdx` only for externally visible fields (run `outputs.structuredOutput`, `inputs.dynamicWorker` visibility), matching `.cursor/skills/verify/child-runs.md`. Full checks per shared rules; PR body pr-skill template + diagram/image + exact output.
