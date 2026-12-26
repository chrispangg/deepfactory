# Blueprint stages and orchestrator

## Running stages

- `BlueprintOrchestrator` runs the full `triage -> spec [gate] -> implement -> handoff`, with process-restart durability across `revise` + `approved` loops, nested scopes, and non-blueprint foreman mode: `packages/core/test/orchestrator.test.ts`.
- The CLI's `run` / `gate list` / `gate respond` / `runs` / `scores` end to end: `apps/cli/test/cli.test.ts`.
- It delegates every stage directly to `CloudAgentRunEngine`, which brings git repo hydration, cross-stage `WorkspaceSnapshotBundle` v2 diff continuity, `/api/v1/runs/:id/diff`, and cooperative cancellation to Blueprint tasks: `packages/core/test/unified-orchestrator-mcp.test.ts`.

## Showing stages

- `stages` in `GET /api/tasks` and `/api/tasks/:id` (`packages/core/src/task-stages.ts`), shown as a track on each home row, and as a strip and the All stages list in the chat.
- The stage limit (`blueprint.maxSteps`) and its saved reason, visits, send-backs and nested groups: `packages/core/test/{task-stages,orchestrator}.test.ts`.
- Folding, skipped and stalled stages: `apps/web/test/{stages,requests}.test.ts`.
- The track, the list and jumping to a stage: `apps/web/e2e/{home,chat}.e2e.ts`.

Most browser tests use the 4-stage sample, so also open a Blueprint with nested groups after changing the layout.
