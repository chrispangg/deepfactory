# Ticket 7 — Update the coordinator skill to the CLI-first workflow; agent setup + docs

**Depends on:** tickets 4 (CLI foundation) and 5 (factory/task/runs/library commands). Can run parallel with ticket 6 once ticket 5 is merged.
**Blocks:** final end-to-end release check for this feature set.

## Goal

Wrap the new factory CLI with the coordinator skill and agent setup:

1. Rewrite `.agents/skills/deepfactory-coordinator/SKILL.md` so a coding agent knows how to use the `deepfactory` CLI to drive a Factory end-to-end at manager-level scope.
2. Add `deepfactory setup` to install/update that skill into detected coding-agent environments (and project/global locations), and `deepfactory docs agents` to print a reference generated from the installed CLI version so it always matches shipped commands/flags.
3. Document the agent workflow and update mapped docs/verify files.

Read `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, `.cursor/skills/verify/{spec-and-cli,remote-clients,factory-manager,guardrails}.md`, the current `.agents/skills/deepfactory-coordinator/SKILL.md`, and the LangChain post reference in ticket 4. Use the vocabulary agreed in README: **Factory**, **Factory definition**, **Task**, **Run** (`kind: "agent" | "blueprint"`), **Blueprint**, **Blueprint Run**, **Factory Library**, **Factory Manager** (role/capability + hosted default manager chat). Gate answering is a human/approver capability — the skill must never self-approve.

## 1. Coordinator skill rewrite (`.agents/skills/deepfactory-coordinator/SKILL.md`)

Make the skill CLI-first and self-contained, aligned with the shipped CLI from tickets 4–5 (read the actual command implementations/docs after those merge; do not document commands that do not exist):

- **Frontmatter/description:** update to say it coordinates work by driving a Factory through the `deepfactory` CLI (tasks, runs, library, PRs, gates) and uses REST only as fallback via `deepfactory api`; mention factory-scoped manager credentials.
- **Connect and scope:**
  - Configure server/key via `deepfactory remote add` (or `DEEPFACTORY_SERVER_URL` / `DEEPFACTORY_API_TOKEN`), never print/log keys.
  - Explain credential roles: a coding agent should normally use a factory-scoped **manager** key (`owner`/`approver` are human/trusted; manager cannot answer gates; global admin/operator only for server settings).
  - Select factory with `--factory <id|name>` or `DEEPFACTORY_FACTORY`; when ambiguous, discover with `deepfactory factory list` and `factory show`.
  - Recommend `DEEPFACTORY_EXIT_CODES=agent` (or `--exit-codes=agent`) for typed failures and document the exit-code table (0 success, 1 bad input, 2 auth, 3 not found, 4 conflict, 5 timeout, 6 unavailable, 7 rate limited, 8 needs human approval, 9 work failed/cancelled). Document `--format json` + `--jq`, `--cursor`/`--limit`, stdout data vs stderr notices, and choosing machine-readable output for programmatic steps.
- **Terminology:** use Factory (grouping/repos/Library/Tasks/default manager), Factory definition (`factory.yaml`/`factory/`), Task (board item; creation does not start work), Run (agent or Blueprint), Blueprint Run (execution), Blueprint (definition), PR links on Tasks. Never call a Blueprint execution a “Blueprint task”; never call a Factory a “workspace”.
- **Core workflow (step-by-step commands):**
  1. **Understand/discover:** `deepfactory factory status --factory <f>`, `deepfactory inbox --factory <f>`, `deepfactory task list`, `deepfactory library list/get`, `deepfactory runs list`. Read docs via `/llms.txt` or `/llms-full.txt` when needed; use `deepfactory api info` for endpoints not covered by named commands.
  2. **Break down the request into Tasks:** `deepfactory task create "<title>" --description-file -` (pipe a self-contained brief) with priority/tags/parent; default creates **no run**. For multi-ticket work, create one Task per independent ticket; avoid parallel tickets touching the same files. State dependencies/order and acceptance criteria.
  3. **Start work explicitly:** either `deepfactory task create ... --start --kind blueprint` / `--kind agent --worker ...` for creation-time dispatch, or `deepfactory task start <id|key> --kind ...` later. Record the returned Task key/id, Run id/kind, status, and `nextCommands`; always include the clickable UI link/ID in reports. Prefer a Blueprint run for multi-stage feature work and an agent run for scoped fixes/investigations when the factory definition supports them; respect factory `defaultDispatch`/workers.
  4. **Track/report:** `deepfactory runs follow <run-id>` (or `show/events/diff`), `deepfactory task show <key> --with-runs`, `deepfactory runs list --task <key>`. Poll/report status, cost, PR URL, failures. Transient failures: inspect error/diff/events, retry once or twice with `runs retry` (Blueprint) or a new linked agent run; if genuine config/task error, adjust task/description and retry; avoid blind retries. Use `--idempotency-key` on create/start retries when the outcome is uncertain (CLI error hint provides one).
  5. **Handle gates (human-only):** when `runs follow`/`inbox`/`factory status` shows an open gate, **do not answer it yourself**. Read the gate's prompt/expectedOutputs, summarize the decision/risk to the user, and ask them to approve/revise (they can use `deepfactory gate respond <gate-id> --answer approved|"revise" --note "..."` with an approver/owner key, or the UI). If the user explicitly authorizes a human answer through your tooling, only then use `gate respond` with an approver/owner key; never fabricate approval. Document exit code 8 (agent mode) at gates.
  6. **Review/merge PRs:** inspect `runs diff <run-id>` and Task `prRefs`; ensure CI checks are green (project-specific verify rules below), fix failing checks by starting/linking additional runs or followups, and merge in dependency order. A Task can link many Runs and PRs; keep links current via `task link-run/unlink-run/add-pr/remove-pr`. Never claim verification without commands/output.
  7. **Maintain the Factory Library:** use `deepfactory library list/get/put/delete/history/rollback` for durable memory, plans, docs, internal reports; use `--expected-version`/`--if-match` on updates and handle 409 by re-reading; never put secrets in Library documents (server redacts text, but avoid); destructive `library delete`/`task delete` require `--yes` and the skill must ask the user before destructive actions (non-TTY refuses without `--yes`).
  8. **Coordinate with the default hosted manager:** use `deepfactory factory message --factory <f> "..."` when you want the hosted Factory Manager chat/wake loop to handle something or update memory/tasks; for direct deterministic operations use CLI commands. Mention that each factory ships with this default manager.
- **Safe agent behavior section:** destructive commands require explicit user consent + `--yes`; never print keys; don't use admin-only endpoints/commands with a manager key; retry only idempotent/read calls or writes with `--idempotency-key`; use `--jq`/JSON; use `deepfactory api` only when a named command is missing and `api info` for schema; prefer stdin `--description-file -`/`--file -` for large content; respect scoped access and never try to bypass 403.
- **Ticket brief requirements for dispatched agents (keep/update existing valuable parts):** read AGENTS.md and `.cursor/skills/verify/SKILL.md`; self-contained brief; exact paths; tests; docs-with-every-feature; real checks including `bun install --frozen-lockfile`, `bun run verify` when feasible, services env; screenshots for UI; DCO `git commit -s`; dispatched agents do not push/merge; include verification output/known risks. Keep the existing section on reviewing/merging PRs and useful endpoint fallback (update endpoint list to canonical factory/task/run/library routes and new terms).
- **Examples:** include copy-pastable CLI examples for:
  - create a task without starting (`deepfactory task create "..."`), then start a Blueprint run (`deepfactory task start DF-1 --kind blueprint`),
  - create+start an agent run linked to a task,
  - `runs follow` / `runs show` / `runs diff`,
  - `library put`/`get`/`rollback`,
  - `inbox` / `factory status`,
  - `gate list` and how to ask the user for gate approval,
  - `deepfactory api GET /api/v1/factories/<id>/tasks`.
  Use only flags/commands actually shipped by tickets 4–5; smoke-test every example.
- Keep the skill concise enough for context (aim for a tight operational guide, not a copy of the full CLI reference; point to `deepfactory docs agents` and `/llms.txt`). The skill file is the source of truth installed by `deepfactory setup`.

## 2. `deepfactory setup` and `deepfactory docs agents`

Implement in `apps/cli/src` (single-file Bun build must embed the skill content; no repo-relative file reads at runtime — use a bundled string/module or import text so `dist/deepfactory setup` works from any directory):

- **`deepfactory docs agents`**:
  - Prints a compact reference generated from the installed CLI version (command names, flags, exit-code table in agent mode, JSON/jq/cursor conventions, canonical factory/task/runs/library examples, setup instructions). Must match the shipped version; add a test that the output contains every canonical command group and that help metadata stays in sync where practical.
  - Support `--format json`/`--format markdown|text` (choose/document; default text markdown-ish). No network/server needed. Exits 0.
- **`deepfactory setup`**:
  - Installs/updates the DeepFactory coordinator skill into detected coding-agent environments. Support at least:
    - Claude Code: project `.claude/skills/deepfactory-coordinator/SKILL.md` or global `~/.claude/skills/deepfactory-coordinator/SKILL.md`.
    - Codex: project `.codex/skills/...` or `$CODEX_HOME/skills/...` (if convention differs, implement the standard skill location and document; also mention `AGENTS.md` snippet? Avoid modifying user AGENTS.md automatically unless explicitly requested; skill install is primary).
    - Cursor: project `.cursor/skills/deepfactory-coordinator/SKILL.md` (or rules/skills convention in repo `.cursor/skills/`).
    - Pi/DeepFactory project agents: `.agents/skills/deepfactory-coordinator/SKILL.md` (matches this repo's skill location) and user-level equivalent if obvious (`~/.pi/agent/skills/` or similar — verify environment conventions; document supported targets).
  - Flags: `--agent <claude-code|cursor|codex|pi>` repeatable, `--project` / `--global` (default: project when inside a git repo? choose and document; perhaps default `--project` in repo, else `--global`), `--dry-run`, `--force`, `--json`. If detected existing skill differs, print a concise diff/hash summary and require `--force` (especially non-TTY) rather than silently overwriting user edits; if identical, say already up to date. Use atomic writes and ensure directories created; respect `HOME`/env for tests (no writes outside temp dirs in tests).
  - Detection: scan common project/global agent directories (and env markers if reliable like `CLAUDECODE`, `CURSOR_TRACE_ID`, `CODEX_HOME`, `PI_*`); when no target detected and no `--agent`, list supported targets and example command, exit 1 (bad input) or 0 with no-op? Choose non-zero clear error. Never write keys/config.
  - Runtime suggestion: when a known coding-agent environment is detected (env marker) and the coordinator skill is not installed for the current context, print a single-line suggestion on stderr to run `deepfactory setup` (stdout stays pure; do not nag if `--json`/`--format json` or `DEEPFACTORY_NO_SETUP_HINT=1`; keep minimal and test).
  - Print installed paths and next steps (`deepfactory docs agents`, `deepfactory remote add ...`, `deepfactory factory list`). JSON output structured `{ installed: [{agent, scope, path, action}], ... }`.
- Ensure `deepfactory --help` mentions `setup` and `docs agents`; update ticket 4's command catalog/help metadata as needed.
- Embedding source skill: `.agents/skills/deepfactory-coordinator/SKILL.md` should be the source used by the build (e.g., a small script/generated TS module or Bun import text with type attribute; ensure `bun run build:cli` bundles it and no runtime path assumptions). Add a test that `deepfactory setup --dry-run` / installed file content matches the repo skill (strip any generated header if added).

## 3. Docs and verification

- Update `apps/web/content/docs/(user-guide)/reference/cli.mdx` with `setup` and `docs agents` sections, supported targets, dry-run/force, and a pointer to the coordinator skill; update `(user-guide)/quickstart.mdx` with an “Use the CLI with a coding agent” section (remote add, setup, factory list, task create/start, follow, gate approval by human); update `(user-guide)/foundry-config/validation-and-inspection.mdx` if CLI command list/help changes; update `(user-guide)/cloud-runs/factory-manager.mdx` (CLI + skill as manager workflow, default managed factory, gate handoff); update `README.md` highlights/quickstart/package map if CLI setup/skill is a user-facing capability; update `developers/contributing.mdx` if workflow/skill locations change.
- Update verify skill feature files (`spec-and-cli.md`, `remote-clients.md`, `factory-manager.md`, `guardrails.md` if auth hints) and consider adding a new `.cursor/skills/verify/agent-cli.md` if the CLI agent surface grows enough to warrant its own feature note (then add it to the table in `.cursor/skills/verify/SKILL.md`; keep details out of SKILL.md if new file).
- Run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:cli`, `(cd apps/web && npx @fumadocs/cli@latest agent)`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and full `bun run verify` when feasible (source `~/.specfoundry-services.env`). Add CLI tests for setup targets/dry-run/force/no-target/detection, docs agents output, embedded skill integrity. Include exact verification output and binary smoke tests (`dist/deepfactory setup --dry-run`, `dist/deepfactory docs agents`).
- `git commit -s`; do not push/merge. Final summary includes updated skill path, setup target matrix, exact test output, and any command/docs mismatches found in tickets 4–5.

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md` and feature files above, `.agents/skills/deepfactory-coordinator/SKILL.md`, `apps/cli/src/{cli,names,included-files}.ts`, `apps/cli/scripts/build-file.ts`, `apps/cli/package.json` if bundling config needed, `apps/web/content/docs/(user-guide)/reference/cli.mdx`, `(user-guide)/quickstart.mdx`, `(user-guide)/cloud-runs/factory-manager.mdx`, `(user-guide)/foundry-config/validation-and-inspection.mdx`, `README.md`.

Primary code: `.agents/skills/deepfactory-coordinator/SKILL.md`, new `apps/cli/src/setup.ts` (+ `docs-agents.ts` or similar, embedded skill source/generated module), `apps/cli/src/cli.ts`, tests in `apps/cli/test`, docs pages above, verify skill files.
