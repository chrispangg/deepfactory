---
name: deepfactory-coordinator
description: Coordinate work by driving a Factory through the deepfactory CLI — discover status, break requests into Tasks, start and follow Agent/Blueprint Runs, maintain the Factory Library, review/merge PRs, and hand human gates to the user. Uses a factory-scoped manager key normally and REST only via `deepfactory api` as a fallback.
---

# DeepFactory Coordinator

Use this skill when acting as a coordinator for a Factory: you plan, create and maintain Tasks, start and track Runs, review PRs, and report; dispatched agents or the hosted Factory Manager do the implementation. Drive everything through the `deepfactory` CLI, remote-first, with a factory-scoped **manager** key normally.

Run `deepfactory docs agents` for the installed command/flag reference. Server docs are at `/llms.txt` and `/llms-full.txt`; `deepfactory api info [operation]` lists REST operations when no named command exists.

## Use the CLI From This Repo

`deepfactory` is the primary control path everywhere in this skill. The CLI source lives in `apps/cli/`; the repo builds it as a standalone single-file binary with Bun:

```bash
bun run build:web && bun run build:cli   # → dist/deepfactory (embeds CLI + web UI + this skill)
.agents/skills/deepfactory-coordinator/scripts/rebuild-cli.sh  # rebuilds into the skill's gitignored bin/
.agents/skills/deepfactory-coordinator/scripts/deepfactory --help
```

- `scripts/deepfactory` runs the skill's compiled `bin/deepfactory` when built and falls back to `bun apps/cli/src/index.ts`, so it works from any directory in the repo.
- `.githooks/pre-push` rebuilds the skill binary automatically when pushed commits touch `apps/cli/` or this skill. Enable it once per clone with `git config core.hooksPath .githooks`; skip a push with `DEEPFACTORY_SKIP_CLI_SKILL_BUILD=1`.
- Keep this file as the single source of the coordinator skill: `deepfactory setup` installs it and `build:cli` embeds it. Do not maintain a separate personal copy.

## Vocabulary

Use these terms in briefs, reports, and Library documents:

- **Factory** — the grouping object that owns repositories (`0..N`), a Factory definition, the Factory Library, Tasks, Runs, settings, and the default hosted Factory Manager chat.
- **Factory definition** — the declarative Open Factory Spec tree (`factory.yaml`, `factory/`, workers/stages/scorers). Local commands select it with `--factory-dir <path>` (or `--dir`, positional `[dir]`, `DEEPFACTORY_FACTORY_DIR`).
- **Task** — a durable board item (`DF-N` key plus id) with title, description, status, priority, tags, parent, notes, linked Runs, and PR links. Creating a Task does **not** start work.
- **Run** — an execution unit from `/api/v1/runs` with `kind: "agent" | "blueprint"`. An **Agent Run** (`run-*`) is one worker conversation/sandbox; a **Blueprint Run** (`task-*`) executes a multi-stage Blueprint.
- **Blueprint** — a multi-stage DAG definition inside a Factory definition.
- **Blueprint Run** — a Run executing a Blueprint. It links to its Task as a top-level Run; stage runs are child Runs.
- **Factory Library** — the versioned document store with taxonomy `MEMORY.md`, `preferences.md`, `docs/*`, `plans/*`, `internal/*`, `media/*`.
- **Factory Manager** — the manager capability/role, and each Factory's default hosted manager chat/wake loop. Message it with `deepfactory factory message`; use named CLI commands for direct deterministic control.

Keep legacy names only as compatibility aliases; always use the terms above in coordination output.

## Connect and Scope

Point the CLI at a server without printing keys:

```bash
deepfactory remote add local http://localhost:4310
# or use environment variables (never echo or commit them):
export DEEPFACTORY_SERVER_URL=http://localhost:4310
export DEEPFACTORY_API_TOKEN=...
```

`remote add` asks for the API key without showing it (or use `--key-stdin`; add `--allow-http` only for plain `http://` on another machine). Keys are stored outside the repo and redacted from CLI errors. Never print, log, paste, or commit a key, token, or secret.

Use a factory-scoped **manager** key for coding-agent work:

- **`manager`** — manage Tasks, Runs, messages, and the Library inside its factories. It cannot change Factory settings/archive/create Factories or answer human gates.
- **`owner` / `approver`** — human/trusted roles. `owner` can change factory settings and answer gates; `approver` is read-only plus gate answering while keeping authorization separate. Do not hand an `owner` key to a coding agent.
- **global `admin` / `operator`** — server-wide administration only. Do not call admin-only endpoints or commands with a manager key, and never try to bypass a `403`.

Factory selection precedence: `--factory <id|name>` > `DEEPFACTORY_FACTORY` > the sole accessible Factory. Exact IDs or case-sensitive names only. If selection is ambiguous or you are unsure, discover with:

```bash
deepfactory factory list
deepfactory factory show <id|name>
```

`--factory` is the Factory grouping selector; on local/definition commands use `--factory-dir` (alias `--dir`) for a Factory definition path.

### Agent Exit Codes and Machine Output

Use typed exit codes in coding-agent and scripted steps:

```bash
export DEEPFACTORY_EXIT_CODES=agent
# or per command: deepfactory ... --exit-codes=agent
```

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Bad input / usage / validation |
| `2` | Auth / permission (includes scope, role, and gate-role denials) |
| `3` | Not found |
| `4` | Conflict (version/state/idempotency, cancelled Task) |
| `5` | Timeout |
| `6` | Server unavailable / network |
| `7` | Rate limited |
| `8` | Needs human approval (gate, no TTY) |
| `9` | Work failed or cancelled |

- Use `--format json` (or `--json`) for programmatic steps; lists emit a JSON array (`[]` when empty), details/mutations emit an object, and successful start/create/show results include `nextCommands` when helpful.
- `--jq <expr>` filters JSON with the built-in subset (`.`, `.foo.bar`, `.[]`, `.[0]`, `|`, `select(...)`, `{id,status}`); invalid expressions fail before any request.
- Stdout is data only. Notices, progress, deprecation warnings, and errors go to stderr; JSON errors are a single object on stderr with `error`, `code`, `exitCode`, and optional `nextCommand`.
- Lists support `--limit <n>` and `--cursor <token>`. When more results exist, stderr gets `{"notice":"more_results","nextCursor":"..."}` in JSON mode or `More: ... --cursor ...` in text mode; stdout stays pure.
- `--format text` with `--jq` is rejected; `--jq` implies JSON.

## Core Workflow

### 1. Discover

```bash
deepfactory factory status --factory docs --format json
deepfactory inbox --factory docs --format json
deepfactory task list --factory docs --status queued,in_progress,needs_you,in_review
deepfactory runs list --factory docs --format json
deepfactory library list --factory docs --format json
deepfactory library get MEMORY.md --factory docs
```

`factory status` and `inbox` are one-call needs-attention views (open gates, open questions, `needs_you` Tasks, active/failed Runs, Library count). Read `/llms.txt` or `/llms-full.txt` on the server for docs, or use `deepfactory api info` for endpoints not covered by named commands.

### 2. Break the Request Into Tasks

Create one Task per independent unit of work. Prefer a self-contained brief piped with `--description-file -` (large content stays off the command line). Set `--priority`, repeatable `--tag`, and `--parent` when useful.

```bash
deepfactory task create "Fix retries" --factory docs --description-file - <<'EOF'
Reproduce the retry failure, add regression tests, and update the mapped docs.
EOF
```

Creation without `--start` creates **only** the board Task — no Run starts. State dependencies, ordering, exact paths, acceptance criteria, and how the work will be verified in the brief. For multi-ticket work, avoid parallel Tasks that edit the same files; sequence them.

### 3. Start Work Explicitly

Start at creation time with `--start`, or later with `task start`:

```bash
# Multi-stage feature work: Blueprint Run (default kind for --start/task start)
deepfactory task create "Build the retry stage" --factory docs --start --kind blueprint

# Or create the Task first, then start:
deepfactory task start DF-1 --factory docs --kind blueprint

# Scoped fix/investigation: Agent Run linked to the Task (kind inferred from --worker)
deepfactory task create "Audit retry handling" --factory docs --start --kind agent \
  --worker implementer --prompt "Audit retry handling and report findings"
```

Prefer a **Blueprint Run** for multi-stage feature work and an **Agent Run** for scoped fixes or investigations when the Factory definition supports them; respect the Factory's dispatch defaults and worker names. `--kind` defaults to `blueprint` unless `--worker` is passed (which implies `agent`). Incompatible flags are rejected before starting.

`runs start` / `task create --start` expose `--repo <owner/name>` but not yet `baseBranch`, `workingBranch`, `autoCreatePr`, or `prDraft`. When a Run needs those repo-spec fields, use the CLI's REST fallback with an idempotency key (same CLI and auth):

```bash
deepfactory api POST /api/v1/runs --body @/tmp/run.json --idempotency-key <key> --format json
```

Always record and report the returned Task key/id, Run id/kind/status, and `nextCommands`. Include clickable UI links/IDs in reports: `<server>/chat?id=<run-id>` for a Run and `<server>/manager?id=<factory-id>` for the Factory/Tasks.

### 4. Track and Report

```bash
deepfactory task show DF-1 --factory docs --with-runs --format json
deepfactory runs list --factory docs --task DF-1 --format json
deepfactory runs follow <run-id> --exit-codes=agent
deepfactory runs show <run-id> --format json
deepfactory runs events <run-id> --after-seq 0
deepfactory runs diff <run-id>
```

Poll until the Run is terminal or waits on a gate: **3–5 minutes** between checks while the Run is early/normal, then accelerate (2 min → 1 min → 30–60 s) as elapsed time, budget usage, or final stage/handoff indicates completion. (`runs follow` is fine when blocking is safe; avoid tight busy loops.) Report status, cost, PR URL, head SHA, failures, and the next action proactively. On failure, inspect the error, events, and diff first:

- **Transient infrastructure failure:** retry once or twice. Blueprint Runs use `deepfactory runs retry <run-id>` (or `blueprint retry`). Agent Runs do not support `runs retry`; use `deepfactory runs followup <run-id> "<message>"` or start a new Agent Run linked to the Task (`deepfactory runs start --factory docs --task DF-1 --prompt "..." --kind agent --worker ...`).
- **Genuine task/configuration error:** update the Task description/brief (`deepfactory task update DF-1 --factory docs --description-file -`) and start a new attempt; do not blind-retry.
- **Uncertain outcome after a timeout/connection loss:** use the CLI's ambiguous-failure hint and `--idempotency-key <key>` (create/start commands generate a key when omitted and name it on ambiguous failures). Check current state (`task show`, `runs list`) before retrying; reuse the same key only for the same request.

### 5. Handle Gates (Human-Only)

Gates are human approvals. If `runs follow`, `inbox`, `gate list`, or `factory status` shows an open gate:

1. **Do not answer it yourself.** Never self-approve or fabricate approval. A manager key cannot answer gates (`403 GATE_APPROVAL_REQUIRES_HUMAN`).
2. Read the gate prompt and expected outputs, plus the Run diff if useful:
   ```bash
   deepfactory gate list --factory docs --status open --format json
   deepfactory runs diff <run-id>
   ```
3. Summarize the decision, options, expected output, and risk to the user, and ask them to answer in the UI (`<server>/manager?id=<factory-id>`) or with an **approver/owner** key:
   ```bash
   deepfactory gate respond <gate-id> --factory docs --answer approved --note "Looks good"
   # or: --answer revise --note "Add the regression test"
   ```
4. Only if the user explicitly authorizes a human answer through your tooling — and an approver/owner credential is available for that purpose — run `gate respond` with their answer. Never invent an answer.

In agent exit-code mode, `runs follow` with no TTY exits `8` and reports the open gate(s); treat that as "ask the user", not as a failure to retry.

### 6. Review and Merge PRs

- Inspect `deepfactory runs diff <run-id>` and the Task's `prRefs` (`deepfactory task show <key> --factory <f> --format json`). A Task can link many Runs and PRs; keep links current with `task link-run`, `task unlink-run`, `task add-pr`, and `task remove-pr`.
- **PR bodies** use the repo `pr` skill (`.agents/skills/pr/SKILL.md`): `## Summary` with a small diagram/diff/tree, `## Evidence` with **Before:** / **After:** (screenshots or exact command output), `## Merge Danger` with **Door:** and **Blast Radius:**. Keep prose brief, use domain language from `GLOSSARY.md`, and skip preambles. Require dispatched agents to format their final message this way because it becomes the PR body.
- **Images almost always:** every PR body should include at least one image. For UI/workflow changes use real before/after Playwright screenshots or a short GIF/video; for backend/schema/auth/protocol/architecture changes commit a rendered diagram or real CLI/API screenshot under `docs/prototypes/<feature>/` and embed its raw GitHub URL. Never substitute a mockup when real evidence is possible.
- Check the diff, tests, docs, and verification evidence. Never claim verification without the actual command output.
- **Poll PR checks** until all checks are green before taking the next step or merging: check every 3–5 min early and faster near completion; use PR check/log tools (`pull_request_read`, `ci_logs`, etc.). On failure, fetch the failing logs and dispatch/apply a fix with the exact failure, branch/PR base, and verification command.
- Merge in dependency/conflict order: independent foundation PRs first; when later PRs touch the same files, rebase/merge the latest base, resolve conflicts, check semantic interactions, rerun checks, then merge. Prefer squash merges unless the repo says otherwise.
- After merging changes that affect a deployed server, wait for deployment and retest the affected workflow with small probes.

### 7. Maintain the Factory Library

Use the Library for durable memory, plans, docs, internal reports, and media:

```bash
deepfactory library list --factory docs --format json
deepfactory library put MEMORY.md --factory docs --content "# Memory v1" --summary "initial"
deepfactory library get MEMORY.md --factory docs
deepfactory library history MEMORY.md --factory docs --format json
deepfactory library rollback MEMORY.md --factory docs --to 1 --summary "restore v1"
deepfactory library delete docs/obsolete.md --factory docs --yes
```

- Put/delete/rollback support optimistic concurrency with `--expected-version <n>` or `--if-match <etag>`; on `409`, re-read (`library get`/`library history`) and retry against the current version instead of overwriting.
- `--if-not-exists` returns the existing document without overwriting it.
- Never put secrets in Library documents. The server redacts text, but avoiding secrets is required. Do not echo Library content in reports when it may be sensitive.
- Use `--file -` for large text/binary content and `--out <file>` for binary/media downloads.
- Destructive `library delete` and `task delete` require `--yes` in non-TTY and always require explicit user consent first. Never delete or roll back without asking.

### 8. Coordinate With the Hosted Factory Manager

Every Factory ships with a default hosted Factory Manager chat/wake loop. Use it for coordination that should update memory/Tasks or wake the manager asynchronously:

```bash
deepfactory factory message --factory docs "Focus on the retry work first and record your plan in MEMORY.md"
deepfactory factory show --factory docs --messages
```

Use named CLI commands (`task create/start/update`, `runs ...`, `library ...`, `schedule ...`) for direct deterministic operations; use `factory message` for manager-level coordination and memory updates. `deepfactory schedule <list|show|create|update|delete|run>` manages per-Factory UTC cron jobs that start an Agent Run (`--kind agent`) or Blueprint Run (`--kind blueprint`); `schedule run` triggers one now without changing its cron. The hosted manager has the same human-gate restriction: it never answers gates.

## Safe Agent Behavior

- **Destructive actions:** get explicit user consent, then pass `--yes` where required (`task delete`, `library delete`, `schedule delete`). In a non-TTY the CLI refuses without `--yes`; piped `y` is never consent.
- **Secrets:** never print/log keys or tokens, never write them to the Library or repo files, and prefer `remote add`/`--key-stdin` or env vars. CLI errors redact known secrets; do not work around that.
- **Scope:** respect factory scope and roles. A `403` (`FORBIDDEN_SCOPE`, `FORBIDDEN_ROLE`, `GATE_APPROVAL_REQUIRES_HUMAN`) is final; don't retry with admin endpoints or try to bypass. Do not use admin/operator-only commands with a manager key.
- **Retries:** only retry reads/idempotent calls freely; for writes use `--idempotency-key` and check state first. Never blindly retry after a timeout or `409` — resolve the conflict or replay the same key/request.
- **Machine output:** use `--format json`/`--jq` for parsing, `--cursor`/`--limit` for pages, and inspect exit codes in agent mode. Keep stdout data consumption separate from stderr notices.
- **Large payloads:** use stdin/file flags (`--description-file -`, `--prompt-file -`, `--file -`, `--body @file`/`-`) instead of huge shell arguments; keep scratch files under `/tmp`, never in the repo.
- **REST fallback:** only use `deepfactory api` when no named command covers the operation. Check `deepfactory api info [operation]` first; paths must stay on the server (no redirects), mutations still need `--idempotency-key` and respect scope.

## Ticket Briefs for Dispatched Agents

Each Task brief must be self-contained (dispatched agents do not see your context):

- Read `AGENTS.md` and `.cursor/skills/verify/SKILL.md` first (and the relevant feature file in `.cursor/skills/verify/`); respect architecture, invariants, and the Bulletproof React import rules.
- Scope the change tightly, list exact paths, state dependencies/ordering and acceptance criteria, and require tests for new behavior.
- Follow the docs-with-every-feature contract: update the mapped Fumadocs pages under `apps/web/content/docs/` in the same change, register any new MDX file in `meta.json`, and keep `README.md`/verify feature notes aligned when behavior changes.
- Install dependencies and run real checks: `bun install --frozen-lockfile`, targeted tests, `bun run typecheck`, builds/docs checks, and full `bun run verify` when feasible. If `~/.specfoundry-services.env` exists, source it for the PostgreSQL/Docker test flags; report any skipped tests and re-run flakes standalone. Keep scratch/tools under `/tmp`, never in the repo.
- **Always include images in the PR body** — almost every PR should have at least one. For UI/workflow changes capture real before/after screenshots and/or a short video/GIF with Playwright Chromium; for backend/schema/auth/protocol/architecture changes render a concise architecture/flow/ACL diagram (or real CLI/API screenshot) with Chromium. Commit images under `docs/prototypes/<feature>/` and embed their raw GitHub URLs. Use clearly labelled mockups only if real evidence genuinely cannot be produced.
- Commit to the working branch with DCO sign-off (`git commit -s`). Dispatched agents do not push or merge; the coordinator/factory pushes branches and opens PRs when configured.
- Include exact verification commands/output, changed files, and known risks in the final summary. Format the final message as the PR body using the repo `pr` skill template (`.agents/skills/pr/SKILL.md`: Summary visual, Evidence Before/After, Merge Danger Door/Blast Radius).

## Copy-Pastable Examples

```bash
# Task without starting work; returns DF-1 (id/key)
deepfactory task create "Fix retries" --factory docs --description-file - <<'EOF'
Reproduce the retry failure, add regression tests, and update mapped docs.
EOF

# Start a Blueprint Run explicitly on that Task
deepfactory task start DF-1 --factory docs --kind blueprint

# Create and start a linked Agent Run
deepfactory task create "Audit retry handling" --factory docs --start --kind agent \
  --worker implementer --prompt "Audit retry handling and report findings"

# Track and inspect
deepfactory runs list --factory docs --task DF-1 --format json
deepfactory task show DF-1 --factory docs --with-runs --format json
deepfactory runs follow <run-id> --exit-codes=agent
deepfactory runs show <run-id> --format json
deepfactory runs diff <run-id>

# Factory Library put/get/rollback
deepfactory library put MEMORY.md --factory docs --content "# Memory v1" --summary "initial"
deepfactory library get MEMORY.md --factory docs
deepfactory library put MEMORY.md --factory docs --content "# Memory v2" --summary "update"
deepfactory library rollback MEMORY.md --factory docs --to 1 --summary "restore v1"

# Discover status / needs-attention
deepfactory factory status --factory docs --format json
deepfactory inbox --factory docs --format json

# Gates: list, summarize to the user, and let a human answer
# Ask the user: "Gate <id> needs approval: <prompt>. Expected: <expectedOutputs>. Reply in the UI or use: ..."
deepfactory gate list --factory docs --status open --format json
deepfactory gate respond <gate-id> --factory docs --answer approved --note "Looks good"

# REST fallback for an endpoint without a named command
deepfactory api GET /api/v1/factories/<id>/tasks
```

For the complete command/flag reference from the installed CLI version, run `deepfactory docs agents` (or `deepfactory docs agents --format json`).
