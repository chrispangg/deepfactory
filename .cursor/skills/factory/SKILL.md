---
name: factory
description: Submit work to a DeepFactory workspace from a local checkout, poll run status, and manage runs and project board tasks. Use when the user asks to send a task to DeepFactory, check on a run, stop a run, message a running agent, list open human gates, or inspect/update workspace board tasks and workers.
---

# DeepFactory remote skill

Use this skill from a developer checkout when work should go to a running DeepFactory Control Plane server, rather than running a local factory. It drives the server's HTTP API through one dependency-free helper script.

## When to use this skill

- The user asks to send a prompt/task to DeepFactory, dispatch a Cloud Agent Run, or run work in a DeepFactory workspace.
- The user asks what is running, how a run finished, what a run changed, whether it pushed a branch or opened a PR, or what human approvals are waiting.
- The user asks to stop a run, send a follow-up to a run, or list/create/update work on the workspace Project Task Board.
- The user asks which workers, harnesses, repositories, or Blueprint stages the server's factory defines.

Do **not** use it to answer human gates (see Safety rules) or to change server configuration, secrets, or factory files.

## Required configuration

The helper reads configuration only from the environment. It never reads a token from the repo, never prints a token, and never follows redirects with the token attached.

| Variable | Required | Meaning |
| --- | --- | --- |
| `DEEPFACTORY_SERVER_URL` | yes | Base URL of the DeepFactory Control Plane (default server port is `4310`). Example: `http://localhost:4310` or `https://factory.example.com` |
| `DEEPFACTORY_API_TOKEN` | yes | Control Plane API key, sent as `Authorization: Bearer <token>`. Use an `operator` or `admin` key for anything that mutates state; a `viewer` key is read-only. Never commit it or echo it. |
| `DEEPFACTORY_WORKSPACE_ID` | only for `tasks` without `--workspace` | Default Factory Manager workspace id for board tasks. |

```bash
export DEEPFACTORY_SERVER_URL="http://localhost:4310"
export DEEPFACTORY_API_TOKEN="<token>"
```

- Find or create a key on the server: keys come from `DEEPFACTORY_API_KEYS` (`<user>:<role>:<key>` entries) or the server's admin key (`deepfactory admin-key`). If the server has sign-in disabled, any non-empty placeholder works.
- These are the same environment variables the `deepfactory` CLI uses for remote commands (`apps/cli/src/remotes.ts`: `DEEPFACTORY_SERVER_URL`, `DEEPFACTORY_API_TOKEN`).
- The helper exits with a clear message when a required variable is missing or the URL is invalid.

Run the helper from the repository root with Bun (no install needed):

```bash
bun scripts/factory-agent.ts <subcommand> ...
```

Every subcommand accepts `--json` for machine-readable output and `--help` for its flags.

## Subcommands

### `run` — enqueue a Cloud Agent Run

`POST /api/v1/runs` (async, `202`, returns `{ run, message }`). Flags map to the API body fields; repo flags build the nested `repo` object.

```bash
# Enqueue a worker run that pushes a branch and opens a draft PR.
bun scripts/factory-agent.ts run "Fix the flaky checkout test" \
  --worker implementer --harness claude-code --model deepseek-flash \
  --title "Fix flaky checkout test" \
  --repo acme-eng/payments-api --base-branch main --auto-create-pr --pr-draft

# Preview the exact request body without sending anything (no env vars needed).
bun scripts/factory-agent.ts run --prompt "Update docs" --worker planner --dry-run
```

- `--auto-create-pr` maps to `repo.autoCreatePr` (the API's open-PR switch; omitted means the server default `false`).
- `--pr-draft` maps to `repo.prDraft`; `--base-branch` -> `repo.baseBranch`; `--working-branch` -> `repo.workingBranch`; `--commit` -> `repo.commit`.
- Use `--repo <owner/name>` (defaults `codeForge=github`; override with `--code-forge`) or `--clone-url <url|path>`.
- `--dry-run` prints the body and never sends. A real dispatch may spend model tokens/money — confirm with the user first (Safety rule 2).
- The HTTP API has no `projectTaskId`, `taskKey`, or `deliverablePaths` field on `POST /api/v1/runs`. Do not invent one; see [Not supported over HTTP](#not-supported-over-http).

### `list` — recent runs, Blueprint tasks, or open human gates

```bash
bun scripts/factory-agent.ts list runs --status running,queued --limit 20
bun scripts/factory-agent.ts list tasks --limit 20
bun scripts/factory-agent.ts list gates            # open human gates only
bun scripts/factory-agent.ts list gates --all      # include answered/expired
```

- `list runs` -> `GET /api/v1/runs`; flags `--status` (CSV), `--harness`, `--limit`, `--repo`, `--parent-run-id`, `--standalone`.
- `list tasks` -> `GET /api/tasks`; flags `--limit`, `--repo`. Shows each Blueprint task's active stage and open-gate count.
- `list gates` -> `GET /api/gates`; `--all` adds `?all=true`. **Only surface these gates — a human must answer them.**

### `status` — one run's status, outcome, diff, and open gates

```bash
bun scripts/factory-agent.ts status run-abcd1234
bun scripts/factory-agent.ts status run-abcd1234 --diff --json
```

Reads `GET /api/v1/runs/:id`, `GET /api/v1/runs/:id/diff`, and `GET /api/gates` (filtered to the run or its task). Prints:

- `status`, `title`, `workerName`, `harnessType`, `model`, `taskId`, `workspaceId`, `parentRunId`
- summary (`run.outputs.summary`) and `errorCode`/`errorMessage`
- `gitOutcome`: `branchName`, `pushed`, `prUrl`/`prNumber`, `filesChanged`/`insertions`/`deletions`, `baseSha`/`headSha`
- diff stats from `/diff` (add `--diff` for the unified diff text)
- open human gates and open agent questions, if any

A null `prUrl` with `pushed: true` is normal when the server did not open a PR; it is not a failed run. Report what the server returned.

### `stop` — cancel a run (or Blueprint task)

```bash
bun scripts/factory-agent.ts stop run-abcd1234
bun scripts/factory-agent.ts stop run-abcd1234 --interrupt
bun scripts/factory-agent.ts stop task-12345678
```

- `run-*` -> `POST /api/v1/runs/:id/cancel` (or `/interrupt` with `--interrupt`).
- `task-*` -> `POST /api/tasks/:id/cancel` (stops the task and all its runs).
- Confirm with the user before stopping someone else's work.

### `message` — send a follow-up to a run

```bash
bun scripts/factory-agent.ts message run-abcd1234 "Please add a regression test for the timeout path"
```

`POST /api/v1/runs/:id/followups` with `{ content, author? }`. The server derives the author from the token when sign-in is on. A `409` means the run is paused on a human gate: surface the gate to the human; never answer it.

### `tasks` — workspace Project Task Board

Requires a workspace id: pass `--workspace <id>` or set `DEEPFACTORY_WORKSPACE_ID`. Discover ids with `workspaces`.

```bash
# List board tasks (optionally filter by status CSV, tag, parent, limit).
bun scripts/factory-agent.ts tasks list --workspace ws-529b8047 --status queued,in_progress

# Get one task by id or taskKey (e.g. DF-1).
bun scripts/factory-agent.ts tasks get DF-1 --workspace ws-529b8047

# Create a board task.
bun scripts/factory-agent.ts tasks create --workspace ws-529b8047 \
  --title "Add factory skill" --priority high --status queued --tags agent,skill

# Update a board task (uses optimistic concurrency with --expected-version when given).
bun scripts/factory-agent.ts tasks update DF-1 --workspace ws-529b8047 \
  --status in_progress --expected-version 1

# Delete a board task.
bun scripts/factory-agent.ts tasks delete DF-1 --workspace ws-529b8047
```

Endpoints: `GET`/`POST /api/v1/workspaces/:id/tasks`, `GET`/`PATCH`/`DELETE /api/v1/workspaces/:id/tasks/:taskId`. `:taskId` accepts the task `id` or its `taskKey` (`DF-1`). Status values: `queued`, `in_progress`, `needs_you`, `in_review`, `done`, `cancelled`. Priority values: `low`, `medium`, `high`, `urgent`. `--tags` and `--linked-run-ids` take CSV values; `--description ""` / `--notes ""` clear a field on update.

### `workers` — server factory definition

```bash
bun scripts/factory-agent.ts workers
bun scripts/factory-agent.ts workers --json
```

Reads `GET /api/factory` and prints the factory name, foreman, repositories, workers (role, runner, execution model/harness, skills), runners, and Blueprint stages. Use worker names from here for `--worker`.

### `workspaces` — list workspaces

```bash
bun scripts/factory-agent.ts workspaces
bun scripts/factory-agent.ts workspaces --status active --limit 50
```

Reads `GET /api/v1/workspaces` and prints each workspace id, status, name, active runs, active tasks, and open-gate count. Use the id for `tasks --workspace` or `DEEPFACTORY_WORKSPACE_ID`.

## Error handling

- **Missing/invalid config** — exit code `1` with an actionable message naming the variable. Fix the environment; never bypass by hardcoding a token.
- **HTTP `401`** — the server did not accept the token. Ask the user to check `DEEPFACTORY_API_TOKEN`; do not retry with a guessed key.
- **HTTP `403`** — the token's role cannot do this (`viewer` is read-only; some routes need `admin`). Report the server's message; ask for an operator/admin key if a mutation is required.
- **HTTP `404`** — wrong run/task/workspace id or endpoint. Re-check with `list`, `workspaces`, or `tasks list`.
- **HTTP `409`** — state conflict (for example a run paused on a gate, or a task `expectedVersion` mismatch). Report it and re-read current state; do not loop blindly.
- **HTTP `5xx` / network failure** — the server had a problem or could not be reached. Tell the user the base URL and the message; do not assume a mutation succeeded.
- **Usage errors** — exit code `2` with the correct flag names. Run the subcommand with `--help`.
- Never print, log, echo, or commit `DEEPFACTORY_API_TOKEN`. The helper only ever sends it in the `Authorization` header.
- The helper always uses `redirect: "manual"` and refuses `3xx` responses so the token is never forwarded to another origin.

## Safety rules

1. **Human approval gates can only be answered by a human — surface them, never try to answer or bypass them.** `list gates` and `status` show open gates (`gateName`, `prompt`, `expectedOutputs`). Report them to the user and point them at the DeepFactory UI `/api/gates/:id/respond` flow. Do not call the gate-respond endpoint, and do not try to work around a paused task.
2. **Confirm with the user before dispatching a run that costs money, and prefer read-only status calls otherwise.** A `run` (or follow-up that resumes an agent) spends model tokens and may open a PR. Show the user what you intend to send (`--dry-run` is free), get an explicit yes, and keep polling/listing read-only unless asked to mutate.
3. **Do not dispatch two runs against the same deliverable path at once.** Before enqueuing work, check `list runs` (and the workspace board with `tasks list`) for an active run on the same task/deliverable. Do not start a duplicate; wait, report the existing run, or ask the user.

Additional guardrails:

- Never run `git push` or call GitHub from inside this skill; the server handles branch push and PR delivery.
- Do not touch factory files, server secrets, provider keys, or unrelated repos.
- Do not create new endpoints or undocumented payload fields when an operation is missing below.

## Not supported over HTTP

These exist only inside a workspace coordinator run (MCP tools) and have **no client-callable HTTP field** today:

- **Linking a new run to a workspace/project task at creation** — `POST /api/v1/runs` does not accept `workspaceId`, `projectTaskId`, or `taskKey`. The coordinator's `spawn_worker_run` tool does (`packages/core/src/coordinator-tools.ts`). HTTP workaround: dispatch the run, then link it with `POST /api/v1/workspaces/:id/attach { runId }` and `PATCH /api/v1/workspaces/:id/tasks/:taskId { linkedRunIds: [...] }` (the helper's `tasks update --linked-run-ids`).
- **`deliverablePaths` / `allowedWritePaths` on creation** — only `spawn_worker_run` / `start_blueprint_task` accept `deliverablePaths`. There is no `POST /api/v1/runs` field for it.
- **Starting a Blueprint task** — `POST /api/tasks` exists (`list tasks`/`status` read tasks), but this skill only submits standalone worker runs. Ask the user if a Blueprint task is needed.
- **Answering gates / AskUserQuestion records** — the HTTP endpoints exist (`POST /api/gates/:id/respond`, `POST /api/questions/:id/answer`), but this skill deliberately does not expose or use them (Safety rule 1).

See `plans/factory-skill-spec.md` in the Workspace Library for the full endpoint table with `file:line` citations.

## Local agent invocation

- **Claude Code:** auto-discovers `.claude/skills/factory/SKILL.md`; `.cursor/skills/factory/SKILL.md` is the canonical copy.
- **Codex / pi:** read the pointer under `Skills` in `AGENTS.md` and follow this file.
- **Any agent:** run `bun scripts/factory-agent.ts <subcommand>` from the repo root; export the env vars in the shell that runs it.
