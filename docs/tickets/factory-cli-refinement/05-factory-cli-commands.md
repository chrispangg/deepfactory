# Ticket 5 — Factory CLI commands: factory, task, runs/blueprint, library, gates, inbox

**Depends on:** tickets 2 (Task/Run links + optional start), 3 (factory-scoped auth), 4 (agent-first CLI foundation: exit codes, JSON/jq, cursor helpers, idempotency, `--yes`, `--factory` reservation, `api` escape hatch).
**Blocks:** ticket 7 (skill). Can run parallel with ticket 6 (web UI).

## Goal

Expose the Factory Manager-level workflow through the `deepfactory` CLI, remote-first and scoped to the caller's key:

- Manage Factories (create/list/show/update/archive, repos, default hosted manager message, one-call status).
- CRUD Tasks (default creation does **not** start a run; explicit `--start` or `task start` optionally starts an Agent Run or Blueprint Run and links it; link/unlink runs and PRs).
- Manage Runs of both kinds (`kind: "agent" | "blueprint"`) uniformly: list, show, start, follow, events, diff, followup, cancel, retry.
- CRUD the Factory Library: list, get (incl. history versions), put (text/binary, optimistic concurrency, if-not-exists), delete (`--yes`), history, rollback.
- Remote gate list/respond (human/approver capability), and one-call `factory status` / `inbox` jobs.
- Preserve existing command aliases with deprecation warnings (ticket 4's warning helper) and keep stdout/stderr/exit-code contracts from ticket 4.

Read `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, and `.cursor/skills/verify/{spec-and-cli,remote-clients,factory-manager,guardrails,cloud-agent-runs,blueprint-approvals}.md` first. Vocabulary: **Factory**, **Task** (`DF-N`), **Run** (`kind: "agent" | "blueprint"`), **Blueprint** (definition), **Blueprint Run** (old “Blueprint task”), **Factory Library**, **Factory Manager**.

## Shared command behavior

- All factory-scoped commands are **remote-first**: resolve server via `--remote`, `--server`/`--token`, `DEEPFACTORY_SERVER_URL`/`DEEPFACTORY_API_TOKEN`, or the existing default remote resolution (`chooseServer`). No direct database access for these commands.
- Factory resolution order: `--factory <id|name>` flag, `DEEPFACTORY_FACTORY` env, then if the caller can access exactly one factory, use it; otherwise exit with a clear error listing accessible factory IDs and the next command `deepfactory factory list`. Exact name match only; ambiguity lists matching IDs and asks for an ID. Never silently pick between multiple.
- Every command supports `--format text|json` (`--json` alias), `--jq`, `--remote`, `--server`, `--token`, `--env-file`, `--exit-codes=agent` (global), and where relevant `--limit`, `--cursor`, `--idempotency-key`, `--yes`.
- Canonical JSON output (from ticket 4): lists → JSON array (`[]` empty); details/mutations → object; `nextCommands` array on mutations/starts/show summaries where helpful; stdout pure JSON; progress/notices/deprecations on stderr. Text output ends with concrete next commands where the next step is obvious.
- Read-only keys (`viewer`/`approver`) can run read commands; mutations get the ticket 3 403 error and CLI prints a clear hint about the required role/scope. Never print keys.
- Writes that create resources send `Idempotency-Key` (flag/env or generated with reusable key on ambiguous failure, per ticket 4). Destructive delete uses the ticket 4 `--yes` helper; task/Library deletes must refuse non-TTY without `--yes`.

## Command surface

### `deepfactory factory ...`

- `factory list [--status active,paused,archived] [--limit n] [--cursor token] [--json]`
  - Lists accessible factories (server already filters by scope). Text shows id, name, status, repo count, active runs/tasks counts.
- `factory show [<id|name>] [--messages] [--after-seq n] [--limit n] [--json]`
  - Default lean: factory fields, repos, status, counts; `--messages` includes recent hosted-manager messages. `--json` returns the factory detail object (document shape).
- `factory create --name <name> [--goal <text>|--goal-file <file>] [--instructions <text>|--instructions-file <file>] [--repo <spec>]... [--definition-mode auto|repo|server] [--definition-name <name>] [--if-not-exists] [--idempotency-key <key>] [--json]`
  - `--repo` repeatable: accept `owner/name`, `<forge>:owner/name` (`github`/`gitlab`/`azure-devops`), or a URL/local path (mapped to `RunRepoSpec`). Global operator/admin or auth-off only (server enforces factory creation scope).
  - `--if-not-exists`: exact-name match returns existing factory with `existing: true` instead of creating duplicate (ticket 4 server support).
  - Prints factory id and next command (`deepfactory factory show <id>` / `task create --factory <id>`).
- `factory update [<id|name>] [--name ...] [--goal ...] [--instructions ...] [--definition-mode ...] [--definition-name ...] [--status active|paused|archived] [--add-repo <spec>]... [--remove-repo <spec>]... [--expected-version n] [--json]`
  - Fetches current factory, applies add/remove repos locally preserving order, PATCHes with `expectedVersion` if supplied (and uses current version when adding/removing repos to avoid clobber); on 409, show current version and exact retry command with `--expected-version`.
  - Archive is `--status archived` (no hard delete). Requires owner/global operator/admin.
- `factory message [<id|name>] "<text>" [--json]`
  - Sends a message to the hosted default Factory Manager via `POST /api/v1/factories/:id/messages`; prints message seq/id and that the manager wakes; JSON returns the server result. Not for direct task/run control (use task/runs commands).
- `factory status [<id|name>] [--json]`
  - **One-call common job**: fetch factory detail (and open gates/questions/runs/tasks as needed) and summarize: task counts by status, `needs_you` tasks, active runs/Blueprint runs, open gates (with prompts/next commands), open questions, recent failures, Library count if available (or state unavailable), and concrete `nextCommands` (e.g., `deepfactory inbox --factory <id>`, `deepfactory task list --factory <id> --status needs_you`, `deepfactory runs follow <id>`). Text human-readable; JSON structured.

### `deepfactory task ...`

Task CRUD on `/api/v1/factories/:factoryId/tasks` (IDs or `DF-N` keys accepted; server resolves both).

- `task list [--factory] [--status queued,in_progress,needs_you,in_review,done,cancelled] [--priority low,medium,high,urgent] [--parent <id|DF-N>] [--tag <tag>] [--limit n] [--cursor token] [--json]`
  - Lean summary rows (`id`, `taskKey`, `title`, `status`, `priority`, `parentTaskId?`, `linkedRunIds`, `prRefs`, `updatedAt`). JSON array. Text table with taskKey first.
- `task show <id|DF-N> [--factory] [--with-runs] [--json]`
  - Shows task fields, links, PRs; `--with-runs` fetches `GET .../tasks/:task/runs` and includes run summaries with `kind` (`agent`/`blueprint`). JSON object `{ task, runs? }`; text prints linked runs and PRs plus next commands (`runs show <id>`, `task start`).
- `task create "<title>" [--factory] [--description <text>|--description-file <file|->] [--priority ...] [--status ...] [--parent <id|DF-N>] [--tag <tag>]... [--notes ...] [--run-id <id>]... [--pr-url <url>]... [--pr-json <json>]... [--start] [--kind agent|blueprint] [--worker <name>] [--harness <name>] [--model <name>] [--reasoning-level <level>] [--runner <name>] [--start-stage <stage>] [--repo <spec>] [--prompt <text>|--prompt-file <file|->] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--idempotency-key <key>] [--json]`
  - **No `--start`: post only `title/description/...`; never creates a Run or triggers a Blueprint.** 
  - With `--start`: POST task with `start: { kind, ... }` (server atomic create+link). `--kind` defaults to `blueprint` unless `--worker` is supplied (then agent); reject incompatible flags (e.g. `--start-stage` with agent, `--start` with no prompt is fine: prompt defaults server-side to title+description). `--start` returns immediately (non-blocking); print task + run id/kind/status and `nextCommands` (`runs follow <run-id>`). 
  - Without `--start`, `--kind/--worker/...` are rejected with a clear error suggesting `--start` or `task start` (so agents don't assume a run started).
  - `--description-file`/`--prompt-file` accept `-` for stdin and large bodies; never echo huge text.
- `task update <id|DF-N> [--factory] [--title ...] [--description ...|--description-file ...] [--priority ...] [--status ...] [--parent <id|DF-N>|--no-parent] [--tag ...]... [--clear-tags] [--notes ...|--clear-notes] [--expected-version n] [--json]`
  - Uses PATCH; on conflict show current version and retry with `--expected-version`.
- `task delete <id|DF-N> [--factory] [--expected-version n] [--yes] [--json]`
  - Destructive helper; deletes Task record only (runs/history remain); prints what remains and how to list.
- `task start <id|DF-N> [--factory] [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--start-stage ...] [--prompt ...|--prompt-file ...] [--repo <spec>] [--max-run-tokens n] [--max-run-cost-usd n] [--max-task-tokens n] [--max-task-cost-usd n] [--idempotency-key <key>] [--json]`
  - Starts and links a top-level Run via `POST /api/v1/factories/:id/tasks/:task/runs`; same kind inference rules as create `--start`; non-blocking; prints run id/kind and `runs follow` next command. Refuses cancelled tasks with explicit message.
- `task link-run <id|DF-N> <run-id> [--factory] [--expected-version n] [--json]`
  `task unlink-run <id|DF-N> <run-id> [--factory] [--expected-version n] [--json]`
  `task add-pr <id|DF-N> <url> [--factory] [--number n] [--repo owner/name] [--title text] [--state open|draft|merged|closed] [--expected-version n] [--json]`
  `task remove-pr <id|DF-N> <url> [--factory] [--expected-version n] [--json]`
  - Fetch Task, apply link/PR ref change, PATCH with expectedVersion (retry on explicit version), dedupe PRs by URL; report resulting links. `task runs <id|DF-N> [--factory] [--json]` lists linked top-level runs (thin wrapper around `--with-runs`).

### `deepfactory runs ...` (unified Agent + Blueprint runs)

Canonical unified run management on `/api/v1/runs` and run kind resolution. **Existing `deepfactory runs` (local persisted inspection) keeps working with a deprecation warning** when invoked with no subcommand or local runtime flags (`--dir`, `--factory-dir`, `--runtime`, `--db`, `--local`); add explicit `--local` for local mode and print a deprecation notice suggesting `deepfactory runs list` for remote factory runs. New subcommands are remote-first.

- `runs list [--factory] [--task <id|DF-N>] [--kind agent|blueprint|all] [--status ...] [--limit n] [--cursor token] [--json]`
  - Default `--kind all` when `--factory` or `--task` is given, otherwise `all` too but document; lean array entries with `id`, `kind`, `status`, `title?`/prompt snippet, `factoryId?`, `taskId?`, `workerName?`, `stageName?`, `prUrl?`, timestamps. For `--task`, use linked runs endpoint.
- `runs start [--factory] [--task <id|DF-N>] --prompt <text>|--prompt-file <file|-> [--kind agent|blueprint] [--worker ...] [--harness ...] [--model ...] [--start-stage ...] [--repo <spec>] [--title ...] [--max-run-tokens/-cost] [--max-task-tokens/-cost] [--idempotency-key <key>] [--json]`
  - Starts a top-level run (`POST /api/v1/runs` canonical, async by default). If `--task` given, links through Task start semantics (or use `task start`); `--kind` defaults `agent`; `--prompt` required (or defaults from task if `--task`? For `runs start`, require prompt unless task has description; document). Prints run id/kind and `runs follow` next command.
- `runs show <run-id> [--json]`
  - Resolves kind via `GET /api/v1/runs/:id`; lean text summary including kind, status, task/factory links, worker/stage, PR/error, next commands; JSON returns canonical detail object. `--events` flag to include recent events? Keep `runs events` separate.
- `runs follow <run-id> [--wait] [--json]`
  - Follows either kind using SSE/chat machinery for agent runs and Blueprint run SSE/events for blueprint runs; on open gates prints gate info without answering; in agent exit-code mode exits `8` when blocked on approval without TTY (legacy mode preserves documented approval exit behavior). JSON output shape follows existing follow outcome contract with `kind` added; include `url` and PR/gate info.
- `runs events <run-id> [--after-seq n] [--json]`
- `runs diff <run-id> [--json]` (Blueprint: resolve authoritative stage run/diff or return clear message listing stage run IDs; document behavior).
- `runs followup <run-id> "<message>" [--interrupt] [--json]` (Blueprint: target active stage run when unambiguous; 409 with guidance otherwise).
- `runs cancel <run-id> [--json]` (agent cancel or Blueprint cancel; idempotent; reports status).
- `runs retry <run-id> [--max-task-tokens n] [--max-task-cost-usd n] [--no-follow?] [--json]` (Blueprint runs; agent runs get clear unsupported message and next command to start a new run/reply).
- `runs score <run-id> [--scorer <slug>] [--json]` (existing agent scoring; also Blueprint run scoring if supported by API, else clear message).
- Keep `agent spawn`/`agent mailbox` under existing `deepfactory agent` namespace (documented); overlapping existing `agent run|list|logs|diff|followup|cancel|score` become deprecated aliases to `runs start|list|show|diff|followup|cancel|score` with deprecation warnings on stderr; keep working for compatibility.
- `blueprint list|show|follow|cancel|retry` (thin wrappers around `runs ...` filtered/resolved to Blueprint runs; `blueprint retry` maps to Blueprint retry) — migration path for old `deepfactory task cancel|retry`.
- Legacy shim: `deepfactory task cancel <task-id>` and `deepfactory task retry <task-id>` keep their old Blueprint behavior if the subcommand is `cancel`/`retry`, print a deprecation warning pointing to `deepfactory runs cancel|retry <id>` (or `deepfactory blueprint ...`), and never shadow Task CRUD subcommands. Existing `task` command previously took `--server/--token/--dir`; preserve legacy flag behavior through warning path.

### `deepfactory library ...` (Factory Library)

- `library list [--factory] [--prefix <path>] [--limit n] [--cursor token] [--json]`
- `library get <path> [--factory] [--version n] [--raw] [--out <file>] [--json]`
  - Default prints document content to stdout (text/markdown/code) or writes raw bytes with `--out` for media/binary; `--json` returns `{ document, content, encoding }` (or `{ document, savedTo }` for `--out`; doc exact). Path must pass server taxonomy; errors name allowed paths.
- `library put <path> [--factory] (--file <file|->|--content <text>) [--content-type <mime>] [--summary <text>] [--expected-version n | --if-match <etag> | --if-not-exists] [--idempotency-key <key>] [--json]`
  - Text files sent UTF-8; binary/media files base64-encoded; `--if-not-exists` returns existing document without overwriting (ticket 4 server behavior); response prints version/etag and next command; never echoes secrets (server redacts).
- `library delete <path> [--factory] [--expected-version n | --if-match <etag>] [--yes] [--json]` — destructive helper; deletes document (revisions cascade per server).
- `library history <path> [--factory] [--limit n] [--json]` — resolve document by path/id then `GET .../documents/:docId/revisions`.
- `library rollback <path> --to <version> [--factory] [--summary <text>] [--expected-version n | --if-match <etag>] [--yes? no: appends a new revision; document confirmation only when interactive?] [--json]` — resolve doc id then POST rollback; prints new version and next command.

### `deepfactory gate ...` (remote gates + legacy local) and `inbox`

- Extend `deepfactory gate list [--factory] [--status open] [--task <id>] [--run <id>] [--json]` and `deepfactory gate respond [<gate-id>] --answer <value> [--note <text>] [--json]` to work remotely:
  - Remote mode when `--factory`, `--remote`, `--server`, `--token`, or `DEEPFACTORY_SERVER_URL` is present (and `--local` not given); local mode preserves existing behavior/flags for local runtime (`--dir/--factory-dir/--runtime/--db/--local`). Document precedence. If server gate endpoints lack factory/task/run filters, add scoped filters to `GET /api/gates` (server auth from ticket 3; update REST docs/tests).
  - `gate respond` requires owner/approver/global operator/admin key (ticket 3); manager keys receive a clear 403 explanation; never auto-approve. `--answer` values pass through as today (`approved`, `revise` with `--note`, custom gate options). JSON returns server response; text prints next follow command.
  - Existing `deepfactory approve`/`revise` work commands remain for repo work; not replaced by `gate` (document difference).
- `deepfactory inbox [--factory] [--json]`
  - **One-call common job**: gather needs-attention items across accessible factory/factories: open gates (gate id, stage, prompt summary, next command), open questions, tasks in `needs_you`, failed/stalled runs, and optionally active counts; sorted needs-you first. JSON array/object documented; text prints item kind/id/status and next command. Reuses `/api/v1/factories`, `/api/v1/factories/:id/tasks`, `/api/v1/runs`, gates/questions endpoints; if one endpoint fails, report partial with notice? Keep deterministic: fail on auth/server errors, tolerate missing optional feature with notice.

## Out of scope

- Changing `deepfactory send`/`follow`/`approve`/`revise`/`list` work-command behavior (they remain repo-work UX; document how factory commands complement them). Do not add Task creation to `send` here.
- Factory delete (archive instead), membership/key-issuance commands, server-admin commands.
- Skill install/docs agents (ticket 7); UI (ticket 6).

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, feature files listed above, `apps/cli/src/{cli,work,send,find-work,server-api,remotes,runtime}.ts`, `apps/web/content/docs/(user-guide)/reference/{cli,rest-api}.mdx`, `(user-guide)/quickstart.mdx`, `(user-guide)/cloud-runs/factory-manager.mdx`.

Primary code: `apps/cli/src/{cli.ts}` + new modules for factory/task/runs/blueprint/library/gate/inbox commands + `apps/cli/src/server-api.ts`/new shared client helpers, `packages/core/src/server.ts` only if gate filters or small endpoint gaps required (e.g., `GET /api/gates?factoryId=&taskId=&runId=&status=`), tests in `apps/cli/test`, core server tests, docs pages mapped below, verify feature files.

## Acceptance criteria

- [ ] `factory` list/show/create/update/archive/message/status work remote-first against a server, honor scoped key visibility, `--if-not-exists` and `--idempotency-key`, and print next commands.
- [ ] `task create` without `--start` creates only a Task (no run/Blueprint started, verified against server records/events); with `--start` atomically creates Task + linked Run of requested kind; `task start` links a run to an existing Task; Task show/list includes linked runs (agent/blueprint kinds) and PRs; link/unlink run, add/remove PR work.
- [ ] `runs list/show/start/follow/events/diff/followup/cancel/retry/score` work for their documented kinds; Blueprint and Agent run IDs resolve consistently; legacy `agent ...` and `task cancel|retry` shims work with deprecation warnings; local `deepfactory runs` remains available with warning.
- [ ] `library` list/get/put/delete/history/rollback work with text + binary files, expected version/etag, if-not-exists, `--yes` delete refusal, and no secret echo.
- [ ] Remote `gate list` filters and `gate respond` enforce approver/owner capability; manager key gets clear 403; local gate mode still works; `inbox` and `factory status` summarize needs-you items with next commands.
- [ ] Every command follows ticket 4 JSON/jq/cursor/exit-code/deprecation rules; keys never printed; tests cover text and JSON outputs, scoped auth, destructive safeguards, and legacy aliases.
- [ ] Existing CLI/work tests pass; docs updated and checked.

## Verification and PR evidence

- Integration tests with a live in-process server (auth on/off and factory-scoped keys) covering all command groups, no-trigger default + `--start`, multiple linked runs/PRs, Library CRUD incl. binary and optimistic concurrency, gate permission separation, legacy aliases, JSON shapes/empty lists, exit codes in agent mode, destructive refusal without TTY. Include CLI binary smoke test (`bun run build:cli`, `dist/deepfactory --help`, representative commands against local server with mock harness).
- Source `~/.specfoundry-services.env`; run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:cli`, `(cd apps/web && npx @fumadocs/cli@latest agent)`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and full `bun run verify` if feasible. Include exact output.
- Docs updates: `(user-guide)/reference/cli.mdx` (complete new command reference, examples, exit/codes notes, legacy aliases/deprecations, factory/task/run/library/gate/inbox), `(user-guide)/quickstart.mdx` (Factory CLI workflow), `(user-guide)/foundry-config/validation-and-inspection.mdx` if CLI flags changed, `(user-guide)/cloud-runs/factory-manager.mdx` (CLI as manager, task defaults), `(user-guide)/reference/rest-api.mdx` if gate filters/routes added, `README.md` if quickstart/highlights mention CLI, `(user-guide)/index.mdx`. Update verify skill files spec-and-cli, remote-clients, factory-manager, guardrails, cloud-agent-runs, blueprint-approvals.
- `git commit -s`; do not push/merge. Final summary must list every command/flag added or changed, deprecations, test output, and any legacy behavior caveats.
