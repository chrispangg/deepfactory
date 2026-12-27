## What this does

Removes the `.env` requirement for developers: provider API keys are managed in the Control Plane UI, with a first-run onboarding wizard for admins.

From the ticket (kanban `t_dda3514d`, integrated by `t_18070570`, `t_7e414d46`, `t_c554cfc4`, `t_c4bfb526`, `t_2ab26d95`, `t_605e3d70`):

- **Server — encrypted provider credential store + admin API** (`75cc0b5`): AES-256-GCM store (0600 file beside per-repo secrets, env keyring + rotation), 7-provider catalogue, stored-key > env resolution for harness auth, `ModelConnector`, factory `secrets:`, coordinator and the GitHub forge. Admin-only `/api/v1/providers*` (add/replace/remove, `rotate` accepts POST and PUT), `/api/v1/onboarding`, `providers` block on `/api/health`. Secrets are write-only: masked last-4 only, never returned or logged.
- **Admin Providers page** (`cb76166`): `/settings/admin/providers` — masked keys, added-by/date, tested/error/untested badge, default marker, harness unlock chips, per-provider model dropdown, write-only add/replace, confirm remove, **Test**, Run defaults card.
- **First-run onboarding wizard** (`7005bf0`, `ac2251d`): `/onboarding` — sign-in → add key + Test → default harness/model from what the key unlocks → done; **Configure later** skip + persistent no-provider banner; resumable via `PUT /api/v1/onboarding`.
- **Docs** (`5709d91`): 21 files — quickstart, environment-variables, workers-and-harnesses, new `providers.mdx`, REST API, security, runtime.yaml, compose/dokploy. `.env` keys become optional fallbacks.
- **Tests** (`04a3dd5`): acceptance coverage — 68 provider unit tests, onboarding/providers Playwright e2e, hermetic servers.
- **Spec** (`726c70e`): `docs/specs/provider-credentials-and-onboarding.md`.

## Merge notes

This branch (`feat/provider-credentials`, integrated base `d0bcaab`) was merged with current `main` (`e3a9ed9`, DeepSeek-direct PRs #2/#4) in `3e72e58`. Conflicts resolved:

- `packages/core/src/custom-harnesses.ts` — OpenCode `environmentAuthKeys` keeps **both** `OPENROUTER_API_KEY` and `DEEPSEEK_API_KEY` (union of both sides); `pi` already had both.
- `apps/cli/test/default-factory.test.ts` — kept main's test title (DeepSeek Flash LLM) and the branch's acceptance-run key literal.
- `README.md`, `workers-and-harnesses.mdx`, `quickstart.mdx`, `environment-variables.mdx`, `contributing.mdx` — took the branch's Settings → Providers wording, kept main's `DEEPFACTORY_HARNESS=auto` line in the quickstart `.env` fallback block, and the harness/provider tables now list OpenRouter + DeepSeek for both `opencode` and `pi`.

## Verification on the merged tree (before push)

- `bun install --frozen-lockfile` + `bun run typecheck`: 6/6 projects pass (`root`, `demo`, `site`, `web:typegen`, `web:app`, `web:test`).
- `bun test apps/cli/test/default-factory.test.ts`: 8 pass / 0 fail.
- Integration run (pre-merge base): full unit 1533 pass / 45 skip / 1 pre-existing parallel-load flake (`cut-off-runs.test.ts`, 12/12 alone), web build + static export with `/onboarding` and `/settings/admin/providers`, docs check clean.

CI on this PR will run the full suite.
