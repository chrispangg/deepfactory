# Ticket 3 — Factory-scoped access control and human gate separation

**Depends on:** ticket 2 (canonical Factory/Task/Run routes and records). **Sequence with ticket 4** (both touch `packages/core/src/server.ts`; do this one first).
**Blocks:** ticket 5 (CLI commands and scoped usage).

## Goal

Make “scoped to the user's access, factory manager level” enforceable on the server:

- Keep global keys (`DEEPFACTORY_API_KEYS`, `runtime.yaml` `auth.apiKeys`) and global roles `admin | operator | viewer` backward-compatible.
- Add **factory-scoped keys** with roles `owner | manager | approver | viewer`, limited to a list of factory IDs.
- Enforce factory-scope authorization on every Factory/Task/Run/Library/Gate endpoint (including listings, SSE, events, diffs, followups, cancel/retry, attachments, gate responses).
- Keep the hosted default Factory Manager's internal coordinator tools on their narrower allowlist; external CLI managers get manager capabilities on tasks/runs/library but **cannot answer human gates**.
- Gate answering is a separate human/approver capability: global operator/admin or a scoped `owner`/`approver` key. `manager`/`viewer` keys get `403`, hosted coordinator tokens never answer gates.
- In auth-disabled mode behavior is unchanged (open server).

Read `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, and `.cursor/skills/verify/{guardrails,factory-manager,remote-clients}.md` first. Vocabulary: Factory (was Workspace), Task (board task), Blueprint Run (Blueprint execution, `kind: "blueprint"`), Agent Run (`kind: "agent"`), Factory Library.

## Agreed permission matrix

| Capability | Global admin/operator | Global viewer | factory owner | factory manager | factory approver | factory viewer | hosted coordinator token | worker run token |
|---|---|---|---|---|---|---|---|---|
| Read factory, tasks, runs, library, events/diffs/stream | yes (all) | yes (all, read-only) | yes (scoped) | yes (scoped) | yes (scoped) | yes (scoped) | scoped factory | own run / ACL |
| Create/update/archive factory settings, repos, promote-factory-pr | yes | no | yes (scoped) | no | no | no | no | no |
| Create factory | yes (admin/operator) | no | no (factory not existing yet) | no | no | no | no | no |
| Task CRUD incl. create/update/delete + link/unlink runs & PRs | yes | read only | yes | yes (incl. delete) | read only | read only | create/update/list only (existing tool allowlist; no delete) | no |
| Start/list/show/follow/events/diff/followup/cancel/retry runs (agent or blueprint) | yes | read only | yes | yes | read only | read only | existing coordinator tools only | own run only via token rules |
| Library list/read/write/delete/revisions/rollback | yes | read only | yes | yes | read only | read only | list/read/write only (existing) | ACL read/write per existing worker rules |
| Message hosted manager (`POST /factories/:id/messages`) | yes | no | yes | yes | no | no | n/a | no |
| Answer gates (`POST /api/gates/:id/respond`) | yes | no | yes | **no** | yes | no | no | no |
| Server admin (providers, secrets, server factory files, global analytics) | admin only | no | no | no | no | no | no | no |

Notes:

- Global `viewer` remains read-only on mutations (existing middleware) and can read all factories as today.
- Scoped `viewer`/`approver` can read only allowed factories; `approver` additionally answers gates in those factories.
- Scoped `owner` is human/trusted and may answer gates (documented as an owner/human credential). A coding agent should be given `manager` scope, not `owner`, and the coordinator skill must still ask the user before approving any gate.
- Any token/principal without factories scope is global (admin/operator/viewer) — do not accidentally treat a scoped key as global.

## Key configuration and parsing

1. Extend `ControlPlaneApiKeyEntry` / `AuthenticatedPrincipal` in `packages/core/src/auth-guardrails.ts`:
   - `role`: keep `AuthRole = "admin" | "operator" | "viewer"` for global roles; add factory roles `FactoryRole = "owner" | "manager" | "approver" | "viewer"`. Use a union or separate `scope`/`factories` field; API design must keep global roles unambiguous.
   - `factories?: string[]` on the principal/key entry: `undefined` = all factories (global keys); non-empty array = only those factory IDs. A factory-scoped key must have non-empty factories and role in `owner|manager|approver|viewer`.
2. Configuration sources:
   - Env: add `DEEPFACTORY_FACTORY_KEYS` for factory-scoped entries (same comma-separated syntax as `DEEPFACTORY_API_KEYS`, role segment accepts `<role>@<factoryId>[+<factoryId>...]`, e.g. `agent:manager@ws-1234+ws-abcd:<key>`). Keep `DEEPFACTORY_API_KEYS` working exactly as today for global keys; optionally also accept the `@factoryIds` suffix there but document `DEEPFACTORY_FACTORY_KEYS` as canonical. Never log keys.
   - `runtime.yaml` / `ControlPlaneAuthConfig.apiKeys` entries accept optional `factories?: string[]` and the new roles; validate/normalize them in `runtime-config.ts` and `resolveControlPlaneAuthConfig`. Update `.env.example` and `reference/environment-variables.mdx`, `self-hosting/runtime-yaml.mdx` if keys documented.
   - Session cookies: payload must include `factories` (or equivalent scope) when signing/verifying a scoped key login, so logging in with a factory-scoped key cannot escalate to global access. `GET /api/auth/me` returns user, role, authEnabled, factories/scope (redact nothing else). Existing global session cookies without factories remain global. Add tests.
   - HMAC run-scoped tokens (`multi-agent-mcp.ts`): keep existing token format/claims working; if ticket 1 renamed claim fields, accept both legacy and new names; coordinator token remains scoped to its factory. No external manager token uses HMAC; use API keys.

## Authorization enforcement

Add one centralized helper in `packages/core/src/auth-guardrails.ts` (or sibling) and use it in `server.ts` for every route:

- `authorizeFactory(req, principal, authEnabled, factoryId, capability)` where `capability` is one of `read`, `manageFactory`, `manageTasks`, `manageRuns`, `manageLibrary`, `messageManager`, `answerGate`, `createFactory` (or a small set).
- Rules:
  - auth disabled → allow.
  - global admin/operator → allow all; global viewer → allow `read`/gate read only, deny mutations (existing middleware already denies methods; keep).
  - scoped principal → require `factories.includes(factoryId)` (missing/unknown factory: return `403` with `code: "FACTORY_SCOPE_FORBIDDEN"` or `404` to avoid leaking? Use 403 with clear error; for list endpoints filter, for direct access 403, tests pin behavior). Then check role capability matrix. `owner` = all factory capabilities incl. `answerGate`; `manager` = read + manageTasks/manageRuns/manageLibrary/messageManager (not manageFactory, not answerGate); `approver` = read + answerGate; `viewer` = read only.
- Resolve owning factory for indirect resources before authorizing:
  - Task routes: path factoryId.
  - Library routes: path factoryId.
  - Run routes (`/api/v1/runs/:id`, events/diff/files/followups/cancel/retry/score/children/spawn/mailbox, etc.): load run; check `run.factoryId` (or for Blueprint stage runs, the Blueprint run's factoryId / Task's factoryId). If a run has no factoryId, only global keys may see/control it (scoped keys cannot). Starting a run: `POST /api/v1/runs`: scoped principals must supply `factoryId` (or `taskId`/`parentRunId` with factory) inside allowed scope; if none, reject 400/403 with clear message. Child run inherits parent factory.
  - Blueprint run aliases (`/api/tasks...`, `/api/v1/blueprint...` if present): same owning Factory check via `BlueprintRunRecord.factoryId` or linked Task.
  - Gate respond (`POST /api/gates/:id/respond`): load gate → Blueprint run (or run) → factoryId; require `answerGate` capability. For Blueprint gate, factoryId from BlueprintRun.factoryId or linked Task; if no factory, only global operator/admin. Return 403 with clear message: manager keys cannot answer gates; use an approver/owner/global operator key or answer in the web app. Keep existing `answeredBy` behavior; when auth on, author comes from key as today.
  - Questions answer (`POST /api/questions/:id/answer`): same owning factory resolution; require manageRuns/manager+ (or answerGate? answering an agent's question is a run interaction; allow manager/owner/global operator, deny viewer/approver unless owner; document). Pick and test: manager+ can answer agent questions in scope; approver read-only on questions.
  - Factories list (`GET /api/v1/factories`): scoped principals see only their factories (filter before summary counts); global keys unchanged. Factory create: global operator/admin only (auth off allowed).
  - Global run/task lists and SSE (`/api/events/stream`, `/api/v1/runs`, `/api/tasks` aliases): filter to principal's factories; if query asks for out-of-scope factoryId return 403; scoped keys cannot see unaffiliated standalone runs. Factory SSE stream requires read scope. `/api/events/stream` without filters for scoped principal must only deliver messages whose factoryId is in scope (drop unscoped events).
  - `GET /api/factory`, `/api/version`, `/api/health` remain readable to any authenticated role (they expose server definition info, not other factories' data); ensure `/api/factory` does not leak other factories.
  - Existing admin-only routes (`/api/v1/providers*`, repo secrets, `/api/v1/factory/files`, onboarding PUT) stay admin-only via `requireAdminRole`; scoped roles must not pass `requireAdminRole`. Add tests.
- Error format: `{ error, code }` with stable codes (`FORBIDDEN_SCOPE`, `FORBIDDEN_ROLE`, `GATE_APPROVAL_REQUIRES_HUMAN`); keep legacy plain strings where tests depend, add codes additively. CLI in ticket 4/5 maps 403 to auth exit code/hint.

## Hosted manager and worker tokens

- Hosted default Factory Manager continues to run with coordinator-scoped HMAC token per Factory; it can use task/run/library tools as today, never `answer_gate`. Renaming `workspaceId` claims to `factoryId` must accept legacy tokens where needed; token tests cover role/scoping.
- Worker run tokens keep existing Library path ACLs (now Factory Library) and cannot call board/manager tools.
- Ensure the hosted manager's wake loop and message routes continue to respect Factory status (`archived` rejects messages) and scope; no new destructive tools added.

## Out of scope

- Key-issuance UI/CLI management commands (admins configure keys via env/runtime.yaml; CLI uses saved/env keys). Do not add per-user accounts/OAuth in this ticket.
- Team/org membership tables; factory-scoped keys are stateless auth entries (optional membership store can come later).
- CLI command additions (ticket 5) and skill (ticket 7).

## Files to read and touch

Read: `AGENTS.md`, `.cursor/skills/verify/SKILL.md`, `.cursor/skills/verify/guardrails.md`, `.cursor/skills/verify/factory-manager.md`, `.cursor/skills/verify/remote-clients.md`, `apps/web/content/docs/self-hosting/security-and-networking.mdx`, `(user-guide)/reference/environment-variables.mdx`, `self-hosting/runtime-yaml.mdx`, `(user-guide)/reference/rest-api.mdx`.

Primary code: `packages/core/src/auth-guardrails.ts`, `packages/core/src/runtime-config.ts`, `packages/core/src/server.ts`, `packages/core/src/multi-agent-mcp.ts`, `packages/core/src/coordinator-*` (only if scope names), `apps/cli/src/remotes.ts` or `servers.ts` if `/api/auth/me` handling/display needs fields, `.env.example`, `factory/runtime.yaml` comments if applicable, tests in `packages/core/test/auth-guardrails.test.ts`, server tests, coordinator/MCP tests, CLI tests for remote auth.

## Acceptance criteria

- [ ] Global keys/sessions behave exactly as before; auth-disabled server remains open.
- [ ] `DEEPFACTORY_FACTORY_KEYS` and runtime.yaml `auth.apiKeys[].factories` parse/validate scoped entries; invalid role/scope combos rejected with clear errors; keys never logged/printed.
- [ ] Login/session cookie for scoped key carries its factories and cannot be used outside scope (verified via `/api/auth/me` and scoped request tests).
- [ ] Role matrix enforced on all Factory/Task/Run/Library/Gate/message/question/list/SSE routes, including indirect run-resource resolution and out-of-scope filtering; unsupported cross-factory access denied consistently.
- [ ] Gate respond requires owner/approver/global operator/admin; manager/scoped-viewer denied with clear code; hosted coordinator never has gate tools.
- [ ] Scoped manager can perform tasks/runs/library CRUD on allowed factory (server-side; CLI commands land ticket 5) and is denied factory settings/archive/promote and server admin.
- [ ] Tests cover every role/capability cell that touches the server; legacy tests updated/passing.

## Verification and PR evidence

- Targeted: auth-guardrails unit tests, server integration tests with auth on/off and scoped keys (create/list/get/patch/delete across two factories, run start/read/cancel/followup, library, gate respond, questions, SSE filtering, session cookie), MCP/coordinator tests, CLI remote auth tests if touched.
- Source `~/.specfoundry-services.env`; run `bun install --frozen-lockfile`, `bun run typecheck`, `bun test`, `bun run build:web`, `bun run docs:check`, `bun run docs:changed`, `bun run imports:check`, and full `bun run verify` if feasible; include exact output.
- Docs updates: `self-hosting/security-and-networking.mdx` (roles, scoped keys, gate approval separation, permission matrix), `(user-guide)/reference/rest-api.mdx` (403/scope behavior, `/api/auth/me`, gate codes), `(user-guide)/reference/environment-variables.mdx` (`DEEPFACTORY_FACTORY_KEYS`), `self-hosting/runtime-yaml.mdx` (`auth.apiKeys[].factories`), `(user-guide)/cloud-runs/factory-manager.mdx` (manager vs owner vs approver), `developers/plugins/state-artifact-secrets.mdx` if token claims/state shape change. Update verify skill files guardrails, factory-manager, remote-clients.
- `git commit -s`; do not push/merge. Report exact permission-matrix test coverage and any routes whose ownership could not be resolved.
