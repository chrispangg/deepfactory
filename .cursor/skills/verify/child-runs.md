# Child runs and the multi-agent MCP bridge

## Starting child runs and messaging

- Child runs (`parentRunId`, `spawnableBy` enforcement including `spawnableBy: []` allowing none and Blueprint graph-derived `spawnableBy`, the durable `run_mailbox`) and `/api/v1/runs/:id/{children,mailbox}`: `packages/core/test/slices-9-10.test.ts`, `packages/core/test/spec-gaps.test.ts`. Task links keep only top-level Agent/Blueprint Run IDs in one `linkedRunIds` list; Blueprint stage runs and child runs are not separately Task-linked (`packages/core/test/task-run-unification.test.ts`).
- `deepfactory agent spawn|mailbox`: `apps/cli/test/cli.test.ts`.

## MCP bridge

- The Control Plane serves Streamable HTTP JSON-RPC 2.0 MCP at `POST /api/v1/mcp/multi-agent`, authenticated with stateless HMAC-SHA256 run-scoped bearer tokens (`createRunScopedToken` / `verifyRunScopedToken`).
- It is staged automatically into `claude-code` (`type: "http"`) and `codex` (`http_headers`) sandboxes with `spawn_child_run`, `list_child_runs`, `get_child_run`, `send_mailbox_message`, `read_mailbox`, `wait_for_children`, and the inline shared-workspace tools `spawn_subagent`, `list_subagents`, `wait_for_subagents`: `packages/core/test/unified-orchestrator-mcp.test.ts`.
- Tokens stop working when their run ends, and staged files stay out of the agent's commits, DeepFactory's own commits, snapshots and diffs: `packages/core/test/staged-config.test.ts`.

## Dynamic workers and structured output

- Run-scoped `dynamicWorker` specs on child runs are validated twice (plan/start and run start), pinned in `inputs.dynamicWorker`, inherit parent/root harness/model/reasoning/runner/secrets/networkPolicy/repo/budget without spec escalation, stage only spec skills/prompt, and bypass `spawnableBy`. Forbidden spec keys (`secrets`, `networkPolicy`, `mcpServers`, `hooks`, `runner`, `spawnableBy`, `requiredRepos`), unknown keys, `role: "foreman"`, unknown skills/harnesses and unsafe model/reasoning are rejected. Dynamic runs are leaves: `spawn_child_run`/`spawn_subagent`/workflow MCP tools are omitted and rejected, and the engine refuses child/inline-subagent starts. Public REST start endpoints reject `dynamicWorker`/`responseSchema`. `inputs.dynamicWorker` and `outputs.structuredOutput` are visible on run detail, and `summarizeRunForMcp` exposes `structuredOutput`: `packages/core/test/dynamic-workers.test.ts`.
- `responseSchema` (AJV draft 2020-12, ≤ 16 KiB) appends a JSON-only instruction, parses the final summary (single surrounding ```json/``` fence stripped), stores validated JSON at `outputs.structuredOutput` while keeping `outputs.summary`, retries the same child run via a follow-up message up to `DEFAULT_SCHEMA_MAX_RETRIES` (2), and fails with `RESPONSE_SCHEMA_INVALID` on exhaustion: `packages/core/test/dynamic-workers.test.ts`.

## Handing over changes

- A child starts with a copy of its parent's files, and `get_child_changes` / `apply_child_changes` bring its work back into the parent's one pull request.
- Two children and one PR with 1 and 4 worker slots, ignored and secret files, the size limit, conflicts, failed and cancelled children, access, replies and grandchildren: `packages/core/test/child-handoff.test.ts`.
- Ten child runs for each task, and none for child runs, when the factory comes from a repo: `packages/core/test/child-handoff.test.ts`.
- Which worker and `networkPolicy` a child gets, and that unknown workers are refused: `packages/core/test/child-worker.test.ts`.
- Merging a child's changes: deletes against edits, renames, binary files, modes, links, folders, ignored files, submodules, large files, applying twice, the chat's warning about unresolved conflicts, and a git too old to merge, on both databases: `packages/core/test/safer-merging.test.ts`. A refused merge must change nothing, and every conflict must leave both versions in the workspace.
- Child commit handoff: v3 commit bundles are fast-forwarded (same base) or cherry-picked in order (diverged parent) preserving messages and DCO, uncommitted child work applies on top, a conflicting commit aborts cleanly with no partial cherry-pick and returns conflicts, and committed `secretFiles` withhold the bundle for a non-same-task parent while same-task Blueprint restore keeps it: `packages/core/test/child-handoff.test.ts`.
- `packages/core/src/workspace-merge.ts` depends on what `git merge-tree` prints. After changing it, also run that test with the git of the sandbox image, not only your own.

## In-sandbox subagents (shared workspace)

- `spawn_subagent` runs a fresh harness process in the parent's existing sandbox/workspace (no new sandbox, no copy/apply), with a unique runtime/session dir under `/run/factory/<harness>/subagents/<id>`, no nested `deepfactory-agents` bridge, parent budget/usage accounting, cancellation cascade, concurrency/total caps, background wait/drain, API/SSE surfacing, and no secret leaks: `packages/core/test/in-sandbox-subagents.test.ts`.
- Default concurrency is 10 per parent run (`DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT`), configurable through `runtime.yaml` `inlineSubagents` and the `DEEPFACTORY_INLINE_SUBAGENT*` env vars (env wins over yaml), wired through `bootstrapRuntime` into every `CloudAgentRunEngine`/`BlueprintOrchestrator` construction. Concurrent inline subagents share ONE working tree, so the tool description, subagent prompt and docs warn parallel ones to edit disjoint files or stay read-only. Tests cover default 10, explicit hard cap (`maxConcurrentPerRun: 1`), runtime.yaml parsing/floor/unknown-key validation, env precedence and `rt.inlineSubagents`: `packages/core/test/in-sandbox-subagents.test.ts`, `apps/cli/test/inline-subagents-config.test.ts`.
- Inline subagents are not child `RunRecord`s or Blueprint stages; `spawn_child_run` and child-handoff behavior is unchanged (`packages/core/test/child-handoff.test.ts`, `packages/core/test/child-worker.test.ts`, `packages/core/test/safer-merging.test.ts`).
