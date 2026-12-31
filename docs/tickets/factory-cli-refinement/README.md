# Factory + CLI Refinement — Ticket Set

Planning index for the Factory vocabulary, Task/Run model, factory-scoped access, and agent-first CLI work. Created from the coordination design review; **do not implement from this README alone** — each ticket is self-contained and restates the context it needs.

## Agreed defaults (2026)

1. **Factory** is the grouping object (formerly Workspace): `0..N` repos, goal/instructions, Library, Task board, and a default hosted Factory Manager chat.
2. **Factory definition** is the Open Factory Spec bundle (`factory.yaml` + `factory/`). A “server definition” or “repo definition” is where that definition comes from. **Sandbox workspace / checkout** remains the word for a run's git working tree and snapshots.
3. **Task** is a board work item (`DF-N` keys retained) that links to `0..N` top-level Runs and `0..N` PRs. Creating a Task does **not** start anything by default; an explicit start option may trigger a Run on creation.
4. **Blueprint** is only the reusable multi-stage definition in `factory.yaml`. Executing one is a **Blueprint Run** (`kind: "blueprint"`); an agent execution is an **Agent Run** (`kind: "agent"`). Both are unified externally as **Run**; Blueprint stage runs are children of their Blueprint Run, not separately linked to the Task.
5. **Factory Manager** is a role/capability with two front-ends: the hosted default manager chat in the web app and an external human/coding agent using the CLI with manager-level credentials scoped to that Factory. No first-class named manager agent record is added in this set.
6. **Gate answering is separate from manager capability**: a manager credential can drive tasks, runs, and the Library, but cannot answer human approval gates. Gate answers require a human/approver credential (`owner`/`approver`/global operator-admin). The coordinator skill must ask the user before approving a gate.
7. **Factory-scoped auth**: keep existing global keys and add factory-scoped keys with roles `owner`, `manager`, `approver`, `viewer` (`worker` remains the existing run-scoped HMAC token). Global `admin`/`operator` keys remain superuser-compatible; global `viewer` stays read-only. `manager` can CRUD tasks (including delete), runs (start/list/show/follow/followup/cancel/retry), and Library documents (including delete/revisions/rollback), plus message the hosted manager. `owner` adds Factory settings/repos/archive/promote and gate answers; `approver` can read and answer gates only; `viewer` is read-only. Hosted coordinator tokens keep their narrower tool allowlist.
8. **Compatibility**: keep existing IDs stable (`ws-*`, `ptask-*`, `task-*`, `run-*`, `DF-N`); new canonical names/routes/flags with legacy aliases and deprecation warnings/headers for at least a 3-month window (or next major). Legacy `deepfactory task cancel|retry` keeps working with a deprecation shim; `deepfactory task` becomes Task CRUD and Blueprint run lifecycle moves to `deepfactory blueprint` / unified `deepfactory runs`. Keep budget config keys/flags (`maxTaskTokens`, `maxTaskCostUsd`, `--max-task-tokens`, `--max-task-cost-usd`) and benchmark-task vocabulary unchanged.

## Tickets and dispatch order

| # | File | Goal | Depends on | Parallel with |
|---|---|---|---|---|
| 1 | [01-vocabulary-and-compatibility.md](./01-vocabulary-and-compatibility.md) | Factory / Task / Blueprint Run vocabulary, storage migration, canonical routes + legacy aliases | — | — |
| 2 | [02-decouple-task-and-blueprint-runs.md](./02-decouple-task-and-blueprint-runs.md) | Unified Run model, Task↔Run↔PR links, optional start on create, manager tool updates | 1 | 4 (if CLI-only until it touches server idempotency — see ticket) |
| 3 | [03-factory-scoped-access.md](./03-factory-scoped-access.md) | Factory-scoped keys/roles, route authorization, gate-answer separation | 2 | 6 |
| 4 | [04-agent-first-cli-foundation.md](./04-agent-first-cli-foundation.md) | Typed exit codes, JSON/jq, cursors, idempotency, destructive `--yes`, did-you-mean, deprecations, `api` escape hatch | 1–3 (sequence after 3 to avoid `server.ts` conflicts) | 6 |
| 5 | [05-factory-cli-commands.md](./05-factory-cli-commands.md) | `factory`, `task`, `runs`/`blueprint`, `library`, `inbox`/`status` commands against a server | 2, 3, 4 | 6 |
| 6 | [06-web-factory-ui-and-task-runs.md](./06-web-factory-ui-and-task-runs.md) | Rename Workspaces→Factories in UI, show Task-linked agent/Blueprint runs and PRs | 1, 2 | 3, 4, 5 |
| 7 | [07-coordinator-skill-and-agent-setup.md](./07-coordinator-skill-and-agent-setup.md) | Update the coordinator skill to the CLI-first workflow; `deepfactory setup` + `deepfactory docs agents` | 4, 5 | 6 |

`T1` must merge first. After `T2` and `T3`/`T4` sequencing, `T6` can proceed in parallel with the server/CLI lane, and `T7` can proceed in parallel with `T6` once `T5` lands. Tickets 1–5 all update the docs pages mapped to their changed surfaces and the matching `.cursor/skills/verify/*.md` feature files.

## Shared ticket constraints

Every dispatched ticket brief below repeats the rules that apply to every implementation run:

- Read `AGENTS.md` and `.cursor/skills/verify/SKILL.md` first, plus the feature files listed in the ticket.
- Follow the docs-with-every-feature contract; update mapped MDX pages under `apps/web/content/docs/` in the same branch. Run `(cd apps/web && npx @fumadocs/cli@latest agent)` and `bun run docs:check`.
- Install with `bun install --frozen-lockfile`; source `~/.specfoundry-services.env` before tests so PostgreSQL/Docker tests run; keep scratch files under `/tmp`, never in the repo.
- Commit to the working branch with DCO sign-off (`git commit -s`). Do **not** push or merge; the factory opens the PR when configured.
- Finish with exact verification output and known risks in the final summary (it becomes the PR body). For UI/workflow changes, capture real before/after Playwright Chromium screenshots, commit them in the branch, and embed them in the PR body.
- Update the matching `.cursor/skills/verify/*.md` feature file(s) when shipping a feature (verify skill step 6).
