---
name: deepfactory-coordinator
description: Coordinate work on the DeepFactory repository by breaking requests into tickets, dispatching them to a DeepFactory deployment's Cloud Agent Runs (or Blueprint tasks when appropriate), tracking PRs and gates, reviewing/merging changes, and retesting. Use when coordinating multi-ticket development work or using a DeepFactory server as the execution backend.
---

# DeepFactory Coordinator

Use this workflow when acting as a coordinator for DeepFactory work: the coordinator plans, dispatches,
tracks, reviews, and merges; implementation is done by dispatched agents or workers.

## Connect to a DeepFactory deployment

Use whatever DeepFactory server the user points you at; nothing here assumes a specific host.

- Configuration: read `DEEPFACTORY_SERVER_URL` and `DEEPFACTORY_API_TOKEN` from the environment (the
  `deepfactory` CLI uses the same names), or ask the user for the base URL and an operator key.
- REST: send `x-api-key: <operator key>` (or `Authorization: Bearer <key>`) on every `/api` request.
  Never print, log, or commit keys.
- The operator role can create runs/tasks, read results, and answer gates. Do not call admin-only
  endpoints unless the user explicitly provides an admin key and asks for server-setting changes.
- The `deepfactory` CLI can also be used from a repo checkout: `deepfactory send "<task>"`,
  `deepfactory follow`, `deepfactory list`, `deepfactory approve`, `deepfactory revise "<note>"`.
- Open a run or task in the deployment's UI at `<base-url>/chat?id=<run-or-task-id>`.

## Break down the request

For a large or ambiguous request:
1. Produce a short ticket breakdown: goal, scope, dependencies/order, acceptance criteria, and any
   files or docs a ticket touches. Avoid tickets that edit the same files in parallel; sequence them.
2. State how each ticket will be verified and what evidence the PR should include.
3. Wait for the user's go-ahead when the split is expensive or ambiguous; when the intent is clear,
   dispatching directly is fine.

Each ticket brief must be self-contained (dispatched agents do not see the coordinator's context):
- Read `AGENTS.md` and `.cursor/skills/verify/SKILL.md` first; respect architecture and invariants.
- Scope the change tightly, list exact paths, and require tests for new behavior.
- Follow the docs-with-every-feature contract (update mapped pages under `apps/web/content/docs/`).
- Install dependencies and run the real checks (`bun install --frozen-lockfile`, targeted tests,
  `bun run typecheck`, builds/docs checks, and full `bun run verify` when feasible). Do not assume the
  sandbox is too small; keep scratch and extra tools under `/tmp`, never in the repo.
- For UI or workflow changes, capture real before/after screenshots and/or a short video/GIF with
  Playwright Chromium, commit them in the branch, and embed them in the PR body. Use clearly labelled
  mockups only if a browser genuinely cannot be installed.
- Commit to the working branch with DCO sign-off (`git commit -s`). The factory pushes branches and
  opens PRs when `autoCreatePr` is enabled; dispatched agents should not push/merge themselves.
- Include exact verification output and any known risks in the final summary (it becomes the PR body).

## Choose the execution mode

- **Cloud Agent Run** (`POST /api/v1/runs`) — default for scoped fixes, prototypes, investigations,
  and single-agent work. Body: `{prompt, title?, worker?, harness?, model?, repo?, budget?}`.
  Repo shape: `{codeForge, owner, name, baseBranch, autoCreatePr, prDraft, workingBranch}`.
  Budget caps use `maxRunCostUsd` / `maxRunTokens`. The endpoint returns `202 {run}` and runs
  asynchronously.
- **Blueprint task** (`POST /api/tasks?sync=false`) — only for multi-stage feature work where
  triage → spec (with human gate when applicable) → implement → handoff adds value. Always pass
  `?sync=false`; without it the request blocks until completion or a gate. Task budgets use
  `maxTaskCostUsd` / `maxTaskTokens`.
- **Local agents/threads** — use when no deployment is configured, the user asks for local execution,
  or infrastructure failures make cloud runs impractical. Keep parallel local work modest.

## Track, report, and handle gates

- Poll every 15–30 seconds until a run/task is terminal; don't busy-loop.
- When reporting a triggered run/task, always include its clickable UI link
  (`<base-url>/chat?id=<id>`), status, and (on completion) cost, PR URL, head SHA, and outcome.
- Transient sandbox failures can happen. Inspect the run's `errorMessage` and events; retry once or
  twice, or switch to local execution if the infrastructure keeps failing. If the failure is a genuine
  task/config error, adjust the brief and retry rather than blind retrying.
- Gates are approvals: read the gate's `prompt` and `expectedOutputs` before answering. Use
  `POST /api/gates/{gateId}/respond` with `{"answer":"approved"}` or
  `{"answer":"revise","note":"<concrete change>"}`. Never approve blindly; ask the user when unsure.
- Agent questions (`GET /api/questions?status=open&taskId=…`) are answered with
  `POST /api/questions/{id}/answer`.

## Review and merge PRs

- Review each PR's diff, tests, docs, and verification evidence; wait for CI checks to be green before
  merging. Mark draft PRs ready only when verified.
- Fix failing PRs by dispatching a scoped fix (on the PR branch or a fresh branch based on it) with the
  exact failing check/test; push fixes to the PR branch so checks rerun.
- Merge in dependency/conflict order: independent foundation PRs first; when later PRs touch the same
  files, rebase/merge the latest base branch, resolve conflicts, check semantic interactions, rerun
  checks, then merge. Prefer squash merges unless the repo specifies otherwise.
- After merging changes that affect a deployed server, wait for deployment, then retest with small
  cloud probes (or the affected workflow) and report whether the failure is gone.

## Useful REST endpoints

- Health/version/factory: `GET /api/health`, `GET /api/version`, `GET /api/factory`.
- Runs: `POST /api/v1/runs`, `GET /api/v1/runs/{id}`, `GET /api/v1/runs/{id}/events?afterSeq=0`,
  `GET /api/v1/runs/{id}/diff`, `POST /api/v1/runs/{id}/followups`, `POST /api/v1/runs/{id}/cancel`.
- Tasks: `POST /api/tasks?sync=false`, `GET /api/tasks`, `GET /api/tasks/{id}`,
  `POST /api/tasks/{id}/cancel`, `POST /api/tasks/{id}/retry`.
- Gates/questions: `GET /api/gates`, `POST /api/gates/{id}/respond`, `GET /api/questions`,
  `POST /api/questions/{id}/answer`.
- Machine-readable docs on a deployment: `/llms.txt` and `/llms-full.txt`.
