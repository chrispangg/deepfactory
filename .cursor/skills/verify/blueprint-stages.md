# Blueprint stages and orchestrator

## Running stages

- `BlueprintOrchestrator` runs the full `triage -> spec [gate] -> implement -> handoff`, with process-restart durability across `revise` + `approved` loops, nested scopes, and non-blueprint foreman mode: `packages/core/test/orchestrator.test.ts`.
- The CLI's `run` / `gate list` / `gate respond` / `runs` / `scores` end to end: `apps/cli/test/cli.test.ts`.
- It delegates every stage directly to `CloudAgentRunEngine`, which brings git repo hydration, cross-stage `WorkspaceSnapshotBundle` v3 commit bundle + worktree patch continuity, `/api/v1/runs/:id/diff`, and cooperative cancellation to Blueprint Runs: `packages/core/test/unified-orchestrator-mcp.test.ts`.
- Cross-stage commit handoff (DF-27): commits, authors, DCO trailers, clean status, binary blobs, commit+uncommitted mixes, the 25 MiB bundle cap (`COMMIT_BUNDLE_TOO_LARGE`), missing-prerequisite patch fallback, the `implement -> review (revise) -> implement -> review (approve) -> handoff` loop, and the final PR preserving authored commits with no generic `DeepFactory Agent` commit: `packages/core/test/blueprint-stage-commits.test.ts`.
- `GET /api/v1/runs/:id` resolves a Blueprint Run (`kind: "blueprint"`) with the same stages/runs/gates questions/usage/score data as legacy `/api/tasks/:id`; `/events`, `/stream`, `/diff`, `/files`, `/followups`, `/cancel`, `/retry`, `/scores`, and `/score` resolve either kind: `packages/core/test/task-run-unification.test.ts`.

## Showing stages

- `stages` in `GET /api/tasks` and `/api/tasks/:id` (`packages/core/src/task-stages.ts`), shown as a track on each home row, and as a strip and the All stages list in the chat.
- The stage limit (`blueprint.maxSteps`) and its saved reason, visits, send-backs and nested groups: `packages/core/test/{task-stages,orchestrator}.test.ts`.
- Folding, skipped and stalled stages: `apps/web/test/{stages,requests}.test.ts`.
- The track, the list and jumping to a stage: `apps/web/e2e/{home,chat}.e2e.ts`.

Most browser tests use the 4-stage sample, so also open a Blueprint with nested groups after changing the layout.
