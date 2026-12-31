# Ticket 4 — Agent-first CLI foundation (machine interface)

**Depends on:** tickets 1–3 (canonical routes, unified Run/Task model, scoped auth). **Sequence after ticket 3** because this ticket also adds server-side idempotency/cursor support in `packages/core/src/server.ts`.
**Blocks:** tickets 5 and 7.

## Goal

Implement the LangChain “building a CLI for coding agents” foundation so coding agents can drive `deepfactory` predictably and safely, while keeping existing human workflows and script compatibility:

1. Typed failure exit codes (opt-in agent mode) + errors that name the next command.
2. Safe retries: server-backed idempotency keys, `--if-not-exists` where natural, destructive `--yes` confirmation (never prompt a non-TTY into a y/n), keys never printed.
3. Predictable interface: one JSON contract (`--format json`/`--json`), `--jq`, cursor pagination, stderr notices, lean defaults, deprecation warnings, did-you-mean.
4. Common jobs in one call (foundation helpers; concrete high-level commands land in ticket 5).
5. Coverage escape hatch: `deepfactory api <METHOD> <path>` plus `deepfactory api info <operation>`.

Read `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, and `.cursor/skills/verify/{spec-and-cli,remote-clients,cloud-agent-runs,guardrails}.md` first.

## Current state to build on

- `apps/cli/src/cli.ts` parses flags manually (`parseFlags`, `VALUE_FLAGS`) and has most errors returning `1` or `CliError` default `2`; work commands (`send/follow/approve/revise/reply/stop/list/open` in `work.ts`) use exit `0/1/2/3/130/143` and `--json` shapes documented in `reference/cli.mdx`.
- `server-api.ts` maps 401/5xx/not found minimally; `CliError` has only `exitCode`.
- Existing CLI flag `--factory <path>` / `--dir <path>` selects the Open Factory Spec directory (`resolveCliFactoryDir`). Ticket 1 reserved Factory the domain object; resolve this collision here.
- Local-only vs remote commands: `SERVER_COMMANDS = ["agent","task"]`, work commands remote-capable; `runs`/`gate`/`scores`/`run`/`trigger`/`benchmark`/`doctor`/`serve` are local-only. This ticket adds shared remote plumbing; ticket 5 moves factory/task/run/library commands to it.

## 1. Typed errors, exit codes, next-step messages

- Extend `CliError` with typed failure kinds/codes: `bad_input`, `auth`, `not_found`, `conflict`, `timeout`, `unavailable`, `rate_limited`, `approval_required`, `work_failed`, `unexpected`. Add helpers to classify HTTP responses (`400/422` → bad_input, `401/403` → auth, `404` → not_found, `409` → conflict, `429` → rate_limited, timeout → timeout, network/5xx → unavailable) and map fetch/abort timeout errors.
- Exit code modes:
  - **Legacy default** keeps current documented codes for all existing commands (`0/1/2/3/130/143`; work approved/revise etc. unchanged) so current scripts do not break.
  - **Agent mode** opt-in via `--exit-codes=agent` flag and `DEEPFACTORY_EXIT_CODES=agent` env var (flag wins):
    - `0` success
    - `1` bad input / usage / validation
    - `2` auth / permission
    - `3` not found
    - `4` conflict (including optimistic version conflicts)
    - `5` timeout
    - `6` server unavailable / connection failure / 5xx
    - `7` rate limited
    - `8` needs human approval (work commands that would block on a gate with no TTY)
    - `9` work failed or cancelled (terminal run/Blueprint outcome failure)
  - Update work-command exit logic (`work.ts`, `send.ts`, `follow.ts`, `answer.ts`, `find-work.ts`) and all command branches to use the centralized mapper rather than raw returns. Existing `test` coverage for legacy codes must stay green; add tests for agent mode on representative commands including approval (8) and failed run (9).
- Error text ends with a concrete next command/action where known:
  - not found factory/task/run → `deepfactory factory list`, `deepfactory task list --factory <f>`, `deepfactory runs list --factory <f>` (or the current command list equivalents);
  - auth → `deepfactory remote login <name>` or mention `DEEPFACTORY_SERVER_URL`/`DEEPFACTORY_API_TOKEN`;
  - forbidden scope/role → say which role/scope is required (e.g. gate approval needs owner/approver);
  - conflict → show current ID/version and the exact update/force command;
  - rate limit/timeout/unavailable → say whether to wait/retry and how long if known.
- In `--format json` mode, keep stdout pure data; errors go to stderr as text (and optionally a JSON error object `{error, code, exitCode, nextCommand?}` on stderr with `--format json`? Pick one documented shape and test it; do not mix with stdout).
- “Did you mean” suggestions for unknown top-level commands and unknown flags using edit-distance (include aliases in suggestions where relevant). Unknown flag errors in work commands must remain strict enough not to open unwanted PRs; keep that safety.

## 2. Predictable interface

- Output:
  - Add global `--format text|json` (`--json` kept as alias for `--format json`). Default text.
  - Canonical machine contract for new/migrated commands: stdout is a single JSON value; lists output a JSON array (`[]` when empty); detail/mutation commands output an object; progress/logs/notices go to stderr. Existing work-command `--json` shapes documented in `reference/cli.mdx` stay compatible (add fields only; do not change existing top-level keys) unless a deprecation note is documented; new commands follow the array/object rule.
  - `--jq <expr>` on every command that emits JSON: implement a pure-TS jq-compatible subset (or bundle a dependency compatible with the single-file Bun build and license collection) supporting common agent filters: `.`, `.foo`, `.foo.bar`, `.[0]`, `.[]`, pipe `|`, `select(.field == "x" / !=)`, array/object construction basics (`{id, status}`). Validate/compile the expression **before** issuing the HTTP request when the command is a read; invalid expressions exit `1` (agent mode) without contacting the server. Document exact supported syntax in CLI reference; tests cover examples `.id`, `.items[].id`, `.items[] | select(.status == "queued") | .taskKey`, `{id, status}`. Do not require a system `jq` binary.
  - Cursor pagination: add `cursor` query support to list endpoints for factories, board tasks, runs (agent/blueprint/all), and Library documents (also blueprint run list alias) with stable ordering (`created_at DESC, id DESC` or equivalent deterministic), returning `nextCursor?: string` in the response body when more rows exist. CLI list commands accept `--limit <n>`, `--cursor <token>`, and when JSON stdout is truncated emit a JSON notice on stderr: `{"notice":"more_results","nextCursor":"..."}` (text mode prints a hint `More: <command> --cursor <token>`). Empty list in JSON is `[]`. Ticket 5 commands use this; ticket 4 adds server support + shared CLI helpers and tests using existing run/factory list routes.
  - Lean defaults: list commands return summaries, not full transcripts/blobs; detail commands fetch full data (`--full` where useful). Document summary fields per command in ticket 5.
- Deprecations:
  - Central warning helper writes to stderr; in JSON mode emits a JSON object on stderr `{"deprecated":"<flag/command>","replacement":"<...>","removeIn":"<version/window>"}` so stdout stays pure data.
  - Renamed/aliased commands and flags keep working for at least 3 months (or next major), with warning. Add aliases needed by ticket 1/2 renames (e.g. legacy API paths already aliases server-side; CLI legacy `task cancel|retry` shim lands ticket 5; `--factory` directory flag deprecation here).
- Flag collision resolution (`--factory`):
  - Add canonical **`--factory-dir <path>`** for the Open Factory Spec definition directory; keep `--dir <path>` as a supported alias; wire through `resolveCliFactoryDir`/runtime bootstrap and every local command that accepted `--factory <path>`.
  - Reserve **`--factory <id|name>`** (and env `DEEPFACTORY_FACTORY`) for the Factory grouping object to be used by ticket 5 commands.
  - Backward compatibility: on local/runtime commands, if legacy `--factory <value>` is passed and value resolves to an existing directory/file path (or looks like a path: contains `/`, `\`, starts with `.`/`~`, or exists), treat it as `--factory-dir` with a deprecation warning. Otherwise print a clear error explaining `--factory-dir` for definition directories vs `--factory` for factories. Never silently pick the wrong one. Update all existing CLI tests/docs using `--factory <path>` to `--factory-dir` while keeping one backward-compat test.

## 3. Retry safety

- Server idempotency (`packages/core/src/server.ts` + store migration `002x_idempotency_keys_*.sql`):
  - Support `Idempotency-Key` header on mutating API requests (`POST`, and `PUT`/`PATCH`/`DELETE` where helpful) under `/api/v1/*` and `/api/*`; store key hash + principal identity + request method/path + request body hash + response status/body + createdAt/expiry (24h) in SQLite + PostgreSQL (`StateStore` methods). Same key + same request → replay stored response (same status/body) without repeating side effects; same key + different request → `409` with `code: "IDEMPOTENCY_KEY_CONFLICT"`; expired keys purged lazily or on write; keys scoped per principal so different users/keys cannot collide. Do not store raw request bodies beyond what is needed (hash + response); avoid secrets in stored error bodies (redaction already applies).
  - Apply middleware/handling to factory/task/run/library create/update routes that ticket 2/5 expose (including task create with `start`, `POST /api/v1/runs`, factory create, library PUT, task/run start). Keep `GET`/`HEAD` unaffected.
- CLI flags:
  - `--idempotency-key <key>` on mutating create/start commands (ticket 5 wires new commands; ticket 4 adds shared plumbing + applies to existing remote create commands like `agent run`/`task` where relevant), sent as `Idempotency-Key`; automatically generate one when `--detach`? Do not auto-generate silently for commands where retry behavior is documented? Best: always generate a key per invocation if not supplied and print it in JSON? Hmm agents retry a command with a new process, so a generated key wouldn't help unless they pass it. Document supplying `--idempotency-key` (or env `DEEPFACTORY_IDEMPOTENCY_KEY`) for retry-safe writes; the CLI retries transient network errors only when a key is present? Keep simple: send provided key/env; on network-uncertain errors print `It may have started. Re-run with: <command> --idempotency-key <key>`? If no key supplied, generate and include in the ambiguous-error message with the key to reuse; that helps agents. Implement that pattern for creates: generate a key if absent, use it for the request, and on ambiguous failure include it in the next-command hint. On success, do not print the key in text output unless `--json` metadata? Put `idempotencyKey` in JSON? That could pollute shapes; avoid stdout changes for existing commands; only in error hint. Tests cover replay/conflict.
  - `--if-not-exists`:
    - For factory create (ticket 5 command) via server support: body/query `ifNotExists: true`; if an exact factory name already exists, return that factory with `existing: true` (200/201 documented) instead of creating a duplicate; if multiple matches, return `409` asking to disambiguate by ID. Document case-sensitive exact match.
    - For Library document PUT: `--if-not-exists` sends `expectedVersion: 0`; if document exists, return the existing document (200 with `existing: true`) rather than failing? To match blog “returns existing resource instead of failing”; implement server option/route behavior deterministic: if `ifNotExists` and exists return existing metadata/content without overwrite (do not clobber). For tasks/runs, use `--idempotency-key` (no natural unique key) — document.
- Destructive safety:
  - Add shared confirmation helper: destructive commands (ticket 5 task delete, library delete, library rollback if destructive? rollback appends but confirm when interactive; remote remove? preserve existing) must require `--yes` when stdin is not a TTY; when interactive, prompt; when non-interactive and no `--yes`, refuse non-zero with message: “Refusing to <action> without --yes. Ask the user before re-running with --yes.” Never read piped `y` as consent unless explicit `--yes`. Tests with non-TTY input.
  - Keys: ensure `remote`/errors/verbose logs never print API keys or tokens; `--token` on command line remains discouraged (existing `remote add` warning; consider warning on other commands if token flag used, but do not break scripts). Config file permissions remain 0600; tests inspect error messages for key non-leakage.

## 4. Coverage escape hatch

- `deepfactory api <METHOD> <path> [--body <json|@file|->] [--query k=v]... [--header k=v]... [--remote|--server|--token] [--format text|json] [--jq]`:
  - Uses the same server resolution/auth as work commands (`resolveServer`/`chooseServer`), preserves method/path/body, prints JSON (pretty text default? define: stdout JSON by default for api command; `--format text` can pretty-print JSON), supports `--jq`, sends `Idempotency-Key` if passed, refuses redirects (existing `requestServer`), and never logs the key.
  - `deepfactory api info [operation]` prints a machine-readable catalog (`--format json` supported) of REST operations: method, path, auth scope, body/query schema summary, and next command hints. Keep a curated catalog (new file `apps/cli/src/api-catalog.ts` or shared) covering all `/api/v1` operations: factories, tasks, runs/blueprint runs, library, gates, questions, remote/agent/blueprint actions, auth/me, version/health. Include a test that every catalog method/path has a matching server route or is documented as alias/example. Unknown operation → did-you-mean list.
- Ensure `deepfactory --help` lists the canonical command groups compactly and `--help` works per command; avoid dumping everything (agents use `api info`/`docs agents` in ticket 7). Ticket 5 updates help for new commands.

## Out of scope

- New factory/task/runs/library top-level commands (ticket 5); skill installer/`docs agents` (ticket 7); auth role implementation (ticket 3).

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, `.cursor/skills/verify/{spec-and-cli,remote-clients,cloud-agent-runs,guardrails}.md`, `apps/web/content/docs/(user-guide)/reference/cli.mdx`, `docs/specs/*` if relevant.

Primary code: `apps/cli/src/{cli,cli-error,server-api,server-request,work,send,follow,answer,find-work,remotes,servers,names}.ts` + new helper modules (output/format/jq/errors/idempotency/api-command), `packages/adapter-store-drizzle/src/{sqlite-store,pg-store,schema-*}.ts`, `packages/adapter-store-drizzle/drizzle/00xx_idempotency_*.sql`, `packages/protocol/src/ports.ts` (idempotency store methods), `packages/core/src/server.ts` (idempotency middleware, cursor list support, if-not-exists), tests in `apps/cli/test`, `packages/core/test`, `packages/adapter-store-drizzle/test`.

## Acceptance criteria

- [ ] Agent exit-code mode maps all failure classes including approval=8 and work-failed=9; legacy default unchanged; tests cover HTTP status mapping, timeout/network, work approvals, stdout/stderr separation.
- [ ] `--format json`/`--json` contract, empty-list `[]`, `--jq` subset with pre-request validation, cursor pagination (`nextCursor`, `--cursor`, stderr notice), lean default, and deprecation warnings work and are documented; stdout remains pure JSON on success.
- [ ] `--factory-dir` canonical, `--dir` alias, legacy path-style `--factory <path>` warns and works; `--factory` reserved for domain object (ticket 5).
- [ ] Idempotency keys stored/replayed/conflicted server-side for relevant mutating routes across SQLite + PostgreSQL, scoped by principal, 24h expiry; CLI create path handles ambiguous failure with reusable key; tests prove no duplicate creation on retry.
- [ ] `--if-not-exists` works for factory create and library create semantics; destructive helper refuses non-TTY without `--yes` and never treats piped input as consent.
- [ ] `deepfactory api` generic calls and `deepfactory api info` catalog work against a server; unknown command/flags get did-you-mean; errors end with next commands.
- [ ] Keys never appear in stdout/stderr/logs; existing tests and scripts remain compatible.

## Verification and PR evidence

- Targeted tests: CLI unit/contract tests (parser, exit codes legacy+agent, JSON/jq, cursors, deprecation warnings, api escape hatch, destructive refusal, key redaction, legacy flag shim), server idempotency/cursor/if-not-exists tests (SQLite + PG), existing work-command tests.
- Source `~/.specfoundry-services.env`; run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run build:cli`, `(cd apps/web && npx @fumadocs/cli@latest agent)`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and full `bun run verify` if feasible. Include exact output and binary smoke test (`dist/deepfactory --help`, `--exit-codes=agent` examples).
- Docs updates: `(user-guide)/reference/cli.mdx` (exit codes + agent mode, JSON/shape/`--jq` subset, pagination, idempotency, `--if-not-exists`, `--yes`, `--factory-dir` vs `--factory`, deprecations, `api`/`api info`, did-you-mean), `(user-guide)/quickstart.mdx`, `(user-guide)/foundry-config/validation-and-inspection.mdx` (flag changes), `(user-guide)/reference/rest-api.mdx` (idempotency header, 409 code, cursor/nextCursor), `(user-guide)/reference/environment-variables.mdx` (`DEEPFACTORY_EXIT_CODES`, `DEEPFACTORY_IDEMPOTENCY_KEY` if added), `README.md` if CLI positioning changes. Update verify skill files spec-and-cli, remote-clients, cloud-agent-runs, guardrails.
- `git commit -s`; do not push/merge. Report exact tests/output, exit-code compatibility notes, jq subset limitations, and any server route not covered by idempotency/cursor.
