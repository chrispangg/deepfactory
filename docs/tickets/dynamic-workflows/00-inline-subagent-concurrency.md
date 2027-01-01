# Ticket 00 — Inline subagent concurrency: default 10 + runtime.yaml/env config

**Separate, independent small PR — dispatch first (P0).**
**Depends on:** none. **Blocks:** nothing directly; unblocks parallel inline subagent workflows later.

## Problem

Inline subagents (`spawn_subagent` MCP tool, `packages/core/src/in-sandbox-subagents.ts`) are capped at **one concurrent inline subagent per parent run** by `DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT = 1`, and the cap can only be changed programmatically through `CloudAgentRunEngineOptions.inlineSubagents` — there is no `runtime.yaml`, environment-variable, or CLI/server wiring. Agents that try to fan out with multiple `spawn_subagent(..., wait: false)` calls get `Run '<id>' already has 1 in-sandbox subagent running (limit: 1)...`.

The user wants inline parallel work to be possible **by default with a max of 10 concurrent inline subagents**, and the limit configurable by operators.

## What to change

1. **Default = 10**
   - `packages/core/src/in-sandbox-subagents.ts`: `DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT = 10`. Keep `DEFAULT_INLINE_SUBAGENT_MAX_PER_RUN = 24`, `timeoutMs = 10 * 60_000`, `maxSummaryChars = 4_000`.
   - Keep `resolveInlineSubagentsConfig` semantics; update error text only if needed (it already prints the resolved limit).
   - Note in code/docs that concurrent inline subagents share one working tree: parallel ones must edit disjoint files or be read-only; default concurrency is now 10 so the tool description/docs warning matters.

2. **Config surface**
   - `packages/core/src/runtime-config.ts`: add `RuntimeInlineSubagentsConfig` (`enabled?: boolean; maxConcurrentPerRun?: number; maxPerRun?: number; timeoutMs?: number; maxSummaryChars?: number`) and `RuntimeProfileConfig.inlineSubagents?: RuntimeInlineSubagentsConfig`. Parse strictly like `worker`/`blueprint`: unknown keys throw `runtime.yaml has an unknown setting: 'inlineSubagents.<key>'.`; positive integer validation with clear messages; `enabled` boolean.
   - `apps/cli/src/runtime.ts`: env overrides following existing patterns (clear errors on invalid values):
     - `DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT` (default 10)
     - `DEEPFACTORY_INLINE_SUBAGENT_MAX_PER_RUN` (default 24)
     - `DEEPFACTORY_INLINE_SUBAGENT_TIMEOUT_MS` (default 600000)
     - `DEEPFACTORY_INLINE_SUBAGENT_MAX_SUMMARY_CHARS` (default 4000)
     - `DEEPFACTORY_INLINE_SUBAGENTS_ENABLED` (`false` disables; default true)
     Resolve env over `runtime.yaml`; expose the resolved `InlineSubagentsConfig` on `bootstrapRuntime`'s return (e.g. `rt.inlineSubagents`).
   - Wire the resolved config into **every** `CloudAgentRunEngine` construction that serves runs:
     - `apps/cli/src/cli.ts` `serve` engine (around the `new CloudAgentRunEngine({...})` at ~L2675) and local `run` / `agent` / `blueprint` / `task` engine constructors that use the runtime profile (search `new CloudAgentRunEngine(` in `apps/cli/src/cli.ts`; default-constant engines already get 10, but pass the resolved config where `rt`/profile is available).
     - `packages/core/src/orchestrator.ts` `OrchestratorOptions` + `BlueprintOrchestrator` constructor: accept optional `inlineSubagents` and pass to the `new CloudAgentRunEngine` it constructs when `options.runEngine` is absent; `apps/cli/src/cli.ts` serves passes `rt.inlineSubagents` there too (the shared engine already gets it, but tests/embedders may construct orchestrator alone).
     - `packages/core/src/runtime-config.ts`/`apps/cli/src/runtime.ts` docs mirror existing `quota`/`runtime.yaml` docs.
   - `.env.example` and `examples/runtime.docker-compose.yaml` (optional commented block) may mention defaults; keep minimal.

3. **Tests**
   - `packages/core/test/in-sandbox-subagents.test.ts` (or existing inline subagent tests): default resolver returns 10; config overrides parse; env overrides win; invalid runtime/env values throw clear errors.
   - Engine concurrency test: with default config, start multiple inline subagents with `wait: false` (e.g. 3–4 with a fake/mock harness that waits on a gate/barrier) and assert they are concurrently `running` and complete; with `maxConcurrentPerRun: 1` (explicit) the second spawn is still refused with the existing clear message. Update any tests that assert the old default of 1 or the old error text.
   - Server/config test: `DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT=3` reaches the engine config (runtime/server health/tests as appropriate).

4. **Docs / verify files (docs-with-every-feature)**
   - `apps/web/content/docs/(user-guide)/cloud-runs/multi-agent-orchestration.mdx`: update concurrency bullet (default **10**, shared working tree warning, configurable via runtime.yaml/env; no longer programmatic-only), lifecycle/limits section.
   - `apps/web/content/docs/self-hosting/runtime-yaml.mdx`: add `inlineSubagents` block with keys/defaults.
   - `apps/web/content/docs/(user-guide)/reference/environment-variables.mdx`: add the 5 env vars + defaults.
   - `apps/web/content/docs/(user-guide)/cloud-runs/launching-runs.mdx` / `.cursor/skills/verify/child-runs.md` if they mention the old limit. Use `rg "maxConcurrentPerRun|one inline subagent|limit: 1"` across docs/verify files.
   - Run `bun run docs:check` and `bun run docs:changed`; `bun run imports:check` (web untouched unless docs only); full verification per shared rules.
   - PR body with pr-skill template + screenshot/diagram (e.g. concurrency before/after diagram or CLI/API evidence image) and exact test output.
