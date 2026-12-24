# Child runs and the multi-agent MCP bridge

## Starting child runs and messaging

- Child runs (`parentRunId`, `spawnableBy` enforcement, the durable `run_mailbox`) and `/api/v1/runs/:id/{children,mailbox}`: `packages/core/test/slices-9-10.test.ts`.
- `specfoundry agent spawn|mailbox`: `apps/cli/test/cli.test.ts`.

## MCP bridge

- The Control Plane serves Streamable HTTP JSON-RPC 2.0 MCP at `POST /api/v1/mcp/multi-agent`, authenticated with stateless HMAC-SHA256 run-scoped bearer tokens (`createRunScopedToken` / `verifyRunScopedToken`).
- It is staged automatically into `claude-code` (`type: "http"`) and `codex` (`http_headers`) sandboxes with `spawn_child_run`, `list_child_runs`, `get_child_run`, `send_mailbox_message`, `read_mailbox`, and `wait_for_children`: `packages/core/test/unified-orchestrator-mcp.test.ts`.
- Tokens stop working when their run ends, and staged files stay out of the agent's commits, SpecFoundry's own commits, snapshots and diffs: `packages/core/test/staged-config.test.ts`.

## Handing over changes

- A child starts with a copy of its parent's files, and `get_child_changes` / `apply_child_changes` bring its work back into the parent's one pull request.
- Two children and one PR with 1 and 4 worker slots, ignored and secret files, the size limit, conflicts, failed and cancelled children, access, replies and grandchildren: `packages/core/test/child-handoff.test.ts`.
- Ten child runs for each task, and none for child runs, when the factory comes from a repo: `packages/core/test/child-handoff.test.ts`.
- Which worker and `networkPolicy` a child gets, and that unknown workers are refused: `packages/core/test/child-worker.test.ts`.
