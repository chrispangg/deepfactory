# Cloud Agent Runs

- `CloudAgentRunEngine` + `RunWorkerPool` (`FOR UPDATE SKIP LOCKED` / SQLite leases), `WorkspaceSnapshotBundle` v2 git diff + untracked file + harness session snapshots, `GitHubCodeForgeAdapter` opt-in PR delivery (`autoCreatePr`), and the `/api/v1/runs` HTTP & SSE API (`POST/GET`, `stream`, `diff`, `followups`, `cancel`, `interrupt`): `packages/core/test/cloud-agent.test.ts`, which doesn't call `interrupt`.
- `SandboxProvider.execStream` `AbortSignal` cancellation in the `local`, `docker` and `azure-aca-sessions` sandboxes.
- `0003_cloud_agent_runs_pg.sql` + SQLite `run_messages` and nullable `task_id` migrations: `packages/adapter-store-drizzle/test/store.test.ts`.
- `deepfactory agent <run|list|logs|diff|followup|cancel>`: `apps/cli/test/cli.test.ts`, which doesn't run `diff`.
- Failed-run recovery: setup errors end the run as `failed`, and a reply restores the last turn's work or fails with an error: `packages/core/test/run-recovery.test.ts`.
- Conversation restore: replies resume the session in a new sandbox or say they couldn't, and snapshots hold no logins, secrets, or host files: `packages/core/test/session-restore.test.ts`. To run its link checks against real Docker, set `DEEPFACTORY_TEST_DOCKER_IMAGE` to an image with `sh` and `git`.
- Workspace hydration rejects a non-empty workspace with `WORKSPACE_NOT_EMPTY`, clears partial clone files before main-branch, mirror, and moved-repository retries, and keeps the first clone failure: `packages/core/test/workspace-hydrate.test.ts`.
- Pre-activity Pi model connection failures emit `MODEL_CONNECTION_RETRY` and retry the turn once; connection failures after agent activity do not retry: `packages/core/test/pi-harness.test.ts`.
