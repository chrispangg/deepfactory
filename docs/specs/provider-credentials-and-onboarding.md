# Spec: Provider credentials, Providers admin page, and first-run onboarding

Status: Implementation-ready. No open questions — decisions below are binding.
Ticket: t_dda3514d ("kill the .env for devs"). Spec card: t_605e3d70.
Grounding: reviewed against `chrispangg/deepfactory` at commit `873a9ab` (main, 2026-12-26). Every
file path, function and line reference below was checked in that tree; if line numbers drift, the
named symbols are authoritative.

---

## 0. What the code does today (facts this spec builds on)

These are the real mechanisms the feature must fit into. Anything not listed here stays as it is.

| Concern | Today | Where |
| --- | --- | --- |
| Per-repo secrets ("Settings → Repo secrets") | **Plain JSON files, one per repo**, `0600` in a `0700` folder, atomic temp+rename. **There is no encryption anywhere in the repo** — no cipher, no key, no KMS. Access control is filesystem permissions + the admin API guard. | `packages/core/src/repo-secrets.ts` (`RepoSecretStore`, `write()` L111-122), created in `apps/cli/src/runtime.ts` `createRepoSecretStore()` L372, folder default `.factory/repo-secrets` (`runtime.yaml` `repoFactories.secretsDir`; `/data/repo-secrets` in `examples/runtime.docker-compose.yaml`) |
| Secrets API | `GET/PUT/DELETE /api/v1/repo-secrets`, admin-only via `requireAdminRole(authConfig.enabled, principal)`, responses carry names only, never values | `packages/core/src/server.ts` L4423-4542; `requireAdminRole` in `packages/core/src/auth-guardrails.ts` L405 |
| Admin RBAC | `admin` / `operator` / `viewer`; `requireAdminRole` passes everyone when auth is off, 403 otherwise for non-admin; `authenticateRequest` returns 401 for missing credentials and 403 for `viewer` mutations | `packages/core/src/auth-guardrails.ts` L28, L372-412; middleware `server.ts` L1619-1626 |
| Sign-in / first-run admin key | `setUpSignIn()` makes an `sf_key_…` admin key when none exist and stores it in the `settings` table under `admin-key`; `AuthGate` posts it to `POST /api/auth/login` → `sf_session` cookie | `packages/core/src/sign-in.ts` L36-76; `apps/web/src/features/auth/components/auth-gate.tsx`; `server.ts` L1514-1612 |
| State DB | SQLite or Postgres via Drizzle. Tables include `settings` (`name` PK, `value`) with `getSetting()` / `saveSettingOnce()` — there is **no** update-setting method | `packages/protocol/src/ports.ts` L1074-1076; `packages/adapter-store-drizzle/src/schema-sqlite.ts` L397, `schema-pg.ts` L404; `sqlite-store.ts` L1850-1861, `pg-store.ts` L1472-1484 |
| Provider keys today | Only from `process.env` (and `.env.secrets` via `EnvSecretProvider`): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GITHUB_TOKEN`, `NPM_READ_TOKEN` | `packages/adapter-secrets-env/src/index.ts` (`EnvSecretProvider.resolve`); `.env.example` L72-88; `docker-compose.yml` L89-107 |
| Harness auth | `HarnessAdapter.environmentAuthKeys` names the env vars a CLI gets; `resolveEnvironmentAuth(harness, worker, env = process.env)` returns only those; each adapter's `findModelRoutes()` filters its provider table by `env[keyName]` | `packages/core/src/harness-launch.ts` L8-22; `pi-harness.ts` L23-29 (`PI_PROVIDERS`), L37-43; `custom-harnesses.ts` L94-100 (`OPENCODE_PROVIDERS`), L111-116, L442 (`GeminiCli`); `packages/adapter-harness-claude/src/index.ts` L39; `packages/adapter-harness-codex/src/index.ts` L58 |
| Server-side model calls | `ModelConnector` merges sandbox env + `authEnv` and asks the harness for routes; missing key → `ModelRouteError`, agent falls back to calling the model itself | `packages/core/src/model-access.ts` L46-97 |
| Factory `secrets:` | Worker `secrets:` names are resolved through `SecretProvider.resolve()` for the server factory, or `RepoFactories.secrets.resolve()` (per-repo, throws if not granted) for a repo's own factory | `packages/core/src/cloud-agent-runner.ts` L1881-1897; `repo-factories.ts` L78-87 |
| Existing env-name consumers | coordinator LLM auto-detect (`ANTHROPIC > OPENAI > OPENROUTER`), llm-judge defaults (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`), Git token (`GITHUB_TOKEN`, `GH_TOKEN`), CLI bootstrap LLM auto-detect, workspace redaction allowlist | `coordinator-runner.ts` L90-99, L204-224, L1034-1127, L2271; `llm-judge.ts` L159-168; `code-forge.ts` L43, L53-64; `apps/cli/src/runtime.ts` L576-610; `server.ts` L132-141, L928-957 |
| Run agent selection | `resolveRunAgent()`: request → server override (`DEEPFACTORY_HARNESS`) → worker's harness → `"claude-code"`. `apps/web/src/lib/agents.ts planAgent()` mirrors it | `harness-launch.ts` L44-62; `agents.ts` L78-109 |
| Docker boot default | `DEEPFACTORY_HARNESS` defaults to `mock` in `docker-compose.yml` L65, so a key added later has no effect without editing `.env` | `docker-compose.yml`, `.env.example` L34-42 |
| Writable volume | `/data` (named volume) is the only writable mount; `/factory` is mounted **read-only** | `docker-compose.yml` L111-114; `examples/runtime.docker-compose.yaml` |
| Web Control Plane | Next.js static export; routes are `apps/web/src/app/(control-plane)/**/page.tsx`; admin nav in `_components/settings-nav.tsx`; routes in `lib/control-plane-routes.ts`; admin page pattern = `settings/admin/secrets/page.tsx` → `features/admin/components/repo-secrets-view.tsx`; offline sample mode via `lib/sample-data.ts` | `apps/web/next.config.mjs` L22 (`output: "export"`), `AGENTS.md` (import rules, docs contract) |

**Consequence for "mirror the existing secrets storage/encryption":** there is no encryption to
mirror. Repo secrets are plaintext files protected by `0600`/`0700`. This spec mirrors the *storage
shape* (file, permissions, atomic writes, admin-only API, write-only responses) **and** adds the one
thing the ticket asks for that does not exist today: at-rest encryption, as a single standard
AEAD built from `node:crypto` (no new dependency, no custom cipher). README/security docs must not
claim repo secrets are encrypted; only provider credentials are (§4).

---

## 1. Data model and storage

### 1.1 Where it lives

* **File:** `runtime.yaml` gains an optional top-level `providers:` block:

  ```yaml
  providers:
    credentialsFile: /data/provider-credentials.json   # default: <factory>/.factory/provider-credentials.json
  ```

  Parsed by a new `parseProviders()` in `packages/core/src/runtime-config.ts` (mirror
  `parseRepoFactories()` L412; unknown keys throw `runtime.yaml has an unknown setting: 'providers.<k>'.`;
  empty value → default). `RuntimeProfileConfig.providers?: RuntimeProvidersConfig`.
* **Default path:** `join(factoryDir, ".factory", "provider-credentials.json")`, resolved relative to
  the factory dir exactly like `repoFactories.secretsDir` (`apps/cli/src/runtime.ts` L372-375).
  Docker Compose profiles (`examples/runtime.docker-compose.yaml`, `examples/runtime.dokploy-azure-aca.yaml`)
  set `providers.credentialsFile: /data/provider-credentials.json`, because `/factory` is read-only.
* **Not in the state DB.** Provider credentials are *not* rows in SQLite/Postgres and add **no**
  tables or migrations. The ticket's phrase "DB-stored" means "stored in DeepFactory rather than
  the environment". Reasons this is the right call, not a preference:
  1. Resolution must be **synchronous** — `resolveEnvironmentAuth(harness, worker, env)` and
     `resolveRunAgent()` are sync and called inside run launch; `StateStore` is async.
  2. `deepfactory run` (CLI, no server) must resolve stored credentials too; a file works there
     without opening a state store.
  3. It mirrors per-repo secrets, which live in files for the same reason ("the factory folder is
     read-only here", `examples/runtime.docker-compose.yaml` L24-28).
* **Key file:** `provider-credentials.key` in the same directory as `credentialsFile` (mode `0600`),
  unless `DEEPFACTORY_CREDENTIALS_KEY` is set (§4.2).
* **Onboarding state** lives in the same file under `onboarding` (§7.1) — no `StateStore` API change,
  no migration, and it survives with the credentials it describes.
* **Folder/file modes:** folder `0700` (created recursively), both files `0600`, every write is
  `writeFileSync(tmp)` + `renameSync(tmp, file)` (same pattern as `RepoSecretStore.write()`).

### 1.2 Document schema (`provider-credentials.json`)

```json
{
  "version": 1,
  "everConfigured": true,
  "providers": {
    "deepseek": {
      "provider": "deepseek",
      "ciphertext": "v1.ka1b2c3d4.<iv>.<tag>.<ct>",
      "maskLast4": "9f3c",
      "addedBy": "admin",
      "addedAt": "2026-12-26T22:10:04.512Z",
      "updatedAt": "2026-12-26T22:10:04.512Z",
      "status": "ok",
      "lastTestedAt": "2026-12-26T22:10:12.017Z",
      "lastError": null,
      "defaultModel": "deepseek-flash",
      "isDefault": true
    }
  },
  "defaults": { "harness": "pi", "provider": "deepseek", "model": "deepseek-flash" },
  "onboarding": { "status": "done", "step": "done", "updatedAt": "2026-12-26T22:11:00.000Z", "updatedBy": "admin" }
}
```

| Field | Type | Rules |
| --- | --- | --- |
| `provider` (= map key) | one of the 7 catalogue ids (§2) | invariant: `providers[k].provider === k` |
| `ciphertext` | `v1.<kid>.<iv>.<tag>.<ct>` | §4.1. Never leaves the store; never in an API response, log or error |
| `maskLast4` | string | last 4 characters of the plaintext when `plaintext.length >= 8`, else `""` (shown as `••••`). Computed on write; plaintext is not kept |
| `addedBy` | string | `principal.user` when auth is on; `"local"` when auth is off. On replace: kept (original adder), `updatedAt` changes |
| `addedAt`, `updatedAt` | ISO-8601 UTC | `updatedAt` is additive (not in the ticket's list) |
| `status` | `"untested" \| "ok" \| "error"` | new/replaced key → `"untested"`; set by `POST …/test` |
| `lastTestedAt` | ISO-8601 \| null | set by a test that ran against the **stored** key |
| `lastError` | string \| null | sanitised provider error text (§5.6); `null` unless `status === "error"` |
| `defaultModel` | string \| null | bare upstream model id from the provider catalogue (e.g. `deepseek-flash`, `gpt-5.4`, `deepseek/deepseek-v4.1-flash` for OpenRouter). Composed per harness by `modelForHarness()` (§2.4) |
| `isDefault` | boolean | `true` iff `defaults?.provider === provider`. Written only by `setDefaults()` (clears all others first); API always returns the derived value so env-only providers can be the default too |
| `defaults` | object \| null | `{ harness, provider, model }`; `harness` may be `"mock"` with `provider`/`model` null |
| `onboarding` | object | §7.1 |
| `everConfigured` | boolean | set `true` on the first successful `set()`; never cleared. Used by the onboarding rule |

### 1.3 Store API (`packages/core/src/provider-credentials.ts`)

```ts
export type CredentialStatus = "untested" | "ok" | "error";
export class ProviderCredentialError extends Error {}          // validation / key problems, safe to show

export interface ProviderCredentialStoreOptions {
  filePath: string;
  keyFilePath?: string;                 // default: dirname(filePath)/provider-credentials.key
  env?: Record<string, string | undefined>;   // default process.env
  dotenvPath?: string;                  // the profile's secrets dotenv file, if provider === "env"
  now?: () => Date;
}

export class ProviderCredentialStore {
  constructor(options: ProviderCredentialStoreOptions);
  readonly filePath: string;
  readonly keyFilePath: string;

  /** Re-reads the file when (mtimeNs, size, inode) changed; own writes update the cache directly. */
  reloadIfChanged(): void;

  list(): ProviderCredentialRecord[];            // public copy: no ciphertext
  get(provider: ProviderId): ProviderCredentialRecord | undefined;
  sourceOf(provider: ProviderId): "stored" | "env" | "none";
  resolveSecret(provider: ProviderId): string | undefined;   // decrypted plaintext or undefined
  providerEnv(): Record<string, string>;         // { DEEPSEEK_API_KEY: "…", GITHUB_TOKEN: "…" } for usable stored records
  hasModelProviderCredential(): boolean;         // any of the 5 model providers has a usable stored key or env value
  anyCredential(): boolean;                      // same, over all 7

  set(provider: ProviderId, value: string, actor: string): ProviderCredentialRecord;
  remove(provider: ProviderId): boolean;
  setStatus(provider: ProviderId, status: CredentialStatus, error?: string | null): void;
  setDefaultModel(provider: ProviderId, model: string | null): void;
  setDefaults(defaults: { harness: string; provider: ProviderId | null; model: string | null } | null): void;
  rotate(): { rotated: number; activeKid: string };

  onboarding(): OnboardingState;
  setOnboarding(patch: { status: OnboardingStatus; step?: OnboardingStep | null }, actor: string): OnboardingState;

  /** Never throws on a bad key: resolves to undefined and reports the entry as error. */
  activeKid(): string | undefined;
}

export function createProviderCredentialStore(
  profile: RuntimeProfileConfig, factoryDir: string, env: Record<string, string | undefined>,
): ProviderCredentialStore;

export function setActiveProviderCredentialStore(store: ProviderCredentialStore | undefined): void;
export function getActiveProviderCredentialStore(): ProviderCredentialStore | undefined;
```

Rules:

* `set()` trims the value; rejects with `ProviderCredentialError` (messages never echo the value):
  unknown provider; empty; `< 8` chars; `> 4096` chars; any character in `\x00-\x1f\x7f`. No format
  prefix check (providers change key formats; a wrong key is caught by Test).
* `set()` on an existing provider is a **replace**: new ciphertext, new `maskLast4`, `updatedAt`,
  `status = "untested"`, `lastTestedAt = null`, `lastError = null`, `addedBy`/`addedAt` preserved,
  `defaultModel` preserved.
* `remove()` deletes the record; if `defaults?.provider === provider` it also sets `defaults = null`;
  returns `false` when nothing was stored (callers map that to 404).
* `setDefaultModel()` on the provider that equals `defaults.provider` also updates `defaults.model`
  (and clears `defaults` if the new value is `null`).
* `onboarding` and `defaults` changes are persisted with the same atomic write.
* Any unreadable/corrupt JSON, unknown `version`, or undecryptable record: the store degrades per
  provider — `resolveSecret()` returns `undefined`, `sourceOf()` reports `"env"`/`"none"`, `list()`
  shows `status: "error"` with `lastError` "Stored credential could not be decrypted (key <kid> is not
  available)." The server does not fail to start. A corrupt *file* (not parseable at all) is moved
  aside to `<file>.corrupt-<timestamp>` on the next write and reported through the same per-provider
  failure path with `lastError` "provider-credentials.json could not be read and was set aside.".
* `reloadIfChanged()` uses `statSync(filePath, { bigint: true })` (`mtimeNs`, `size`, `ino`). This
  is how a CLI process (`deepfactory run`) or a second replica sees an API write.

### 1.4 Dotenv parity

`hasModelProviderCredential()` / `sourceOf()` must treat a key set in the profile's `.env.secrets`
the same way `EnvSecretProvider.resolve` does: `process.env[name]` first, then the dotenv file
(`key=value`, trimmed, matching single/double quotes stripped, `#` comments and blank lines ignored).
Implement `readDotenvSecrets(dotenvPath)` privately in `provider-credentials.ts` and add a parity test
against `parseDotenvFile` from `@deepagentsdk/factory-adapter-secrets-env` on the same fixture
(§11 T4).

---

## 2. Provider catalogue and resolution precedence

### 2.1 Catalogue (`packages/core/src/provider-catalogue.ts`)

One table is the single source of truth for provider ids, env var names, endpoints, built-in models
and the harness unlock matrix. Exported: `PROVIDER_CATALOGUE`, `getProvider(id)`, `PROVIDER_IDS`,
`modelForHarness()`, `harnessesUnlockedBy()`, `testProviderConnection()`, `fetchProviderModels()`,
`redactSecretFromText()`, `ProviderCatalogueError`.

| id | label | kind | env var | base | test request (cheap, authenticated) | models request |
| --- | --- | --- | --- | --- | --- | --- |
| `anthropic` | Anthropic | model-provider | `ANTHROPIC_API_KEY` | `https://api.anthropic.com` | `GET /v1/models?limit=1`, headers `x-api-key`, `anthropic-version: 2023-06-01` | `GET /v1/models?limit=1000` (same headers) |
| `openai` | OpenAI | model-provider | `OPENAI_API_KEY` | `https://api.openai.com/v1` | `GET /models`, `Authorization: Bearer` | `GET /models` |
| `google` | Google Gemini | model-provider | `GEMINI_API_KEY` | `https://generativelanguage.googleapis.com/v1beta` | `GET /models?pageSize=1`, header `x-goog-api-key` | `GET /models?pageSize=1000` (filter `supportedGenerationMethods` includes `generateContent`, strip `models/` prefix) |
| `openrouter` | OpenRouter | model-provider | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` | `GET /key` (authenticated; `/models` is public) | `GET /models` → `{ data: [{ id, name }] }` |
| `deepseek` | DeepSeek | model-provider | `DEEPSEEK_API_KEY` | `https://api.deepseek.com` | `GET /models` | `GET /models` |
| `github` | GitHub | service | `GITHUB_TOKEN` | `https://api.github.com` | `GET /user`, headers `Authorization: Bearer`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28` | none |
| `npm` | npm registry | service | `NPM_READ_TOKEN` | (no request) | none (`testable: false`) | none |

* Provider ids for the five model providers are deliberately identical to the provider prefix in
  `PI_PROVIDERS` (`pi-harness.ts` L23-29) and `OPENCODE_PROVIDERS` (`custom-harnesses.ts` L94-100), so
  `<provider>/<model>` strings the CLIs already accept are produced without a second mapping.
* `GH_TOKEN` stays env-only: `GitHubCodeForgeAdapter.tokenSecretNames` is `["GITHUB_TOKEN","GH_TOKEN"]`
  (`code-forge.ts` L43); the store supplies `GITHUB_TOKEN` only.
* Test parse: 2xx → `{ ok: true, status }`; any other status → `{ ok: false, status, error }`; network
  error/timeout → `{ ok: false, error }`. 10 s timeout (`AbortSignal.timeout(10_000)`).
* Catalogue parse errors and body-read errors are capped at 4 KiB; provider-supplied text is
  sanitised (§5.6).

### 2.2 Harness unlock matrix (what a key unlocks)

Derived from each adapter's `environmentAuthKeys` and provider routes at `873a9ab`:

| Provider | Unlocks (harnesses) |
| --- | --- |
| `anthropic` | `claude-code`, `opencode`, `pi` |
| `openai` | `codex`, `opencode`, `pi` |
| `google` | `gemini-cli`, `opencode`, `pi` |
| `openrouter` | `opencode`, `pi` |
| `deepseek` | `opencode`, `pi` |
| `github`, `npm` | none (not a model provider) |

Reverse (what a harness needs):

| Harness | Providers that unlock it |
| --- | --- |
| `claude-code` | `anthropic` (`adapter-harness-claude` L39) |
| `codex` | `openai` (`adapter-harness-codex` L58) |
| `gemini-cli` | `google` (`custom-harnesses.ts` L442) |
| `pi` | `anthropic`, `openai`, `google`, `openrouter`, `deepseek` (`pi-harness.ts` L37-43) |
| `opencode` | `anthropic`, `openai`, `google`, `deepseek` today + `openrouter` after the change below |
| `mock` | none ("practice agent") |

**Required code change so the table is true:** `OpenCodeHarnessAdapter.environmentAuthKeys`
(`custom-harnesses.ts` L111-116) lists `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
`DEEPSEEK_API_KEY` but **not** `OPENROUTER_API_KEY`, while `OPENCODE_PROVIDERS` L97 declares an
openrouter route. Add `"OPENROUTER_API_KEY"` there. (Commit `873a9ab` made the same fix for DeepSeek in
both Pi and OpenCode; this completes it.) Effect: a stored or env `OPENROUTER_API_KEY` now reaches
OpenCode. No other adapter changes.

`PROVIDER_CATALOGUE[].unlocks` is asserted against the adapters in a unit test (§11 T5), so the UI
cannot drift from the code.

### 2.3 Precedence rule

For every way a provider credential is consumed — harness auth, factory `secrets:`, server-side LLM
calls, Git tokens, redaction:

```
usable stored credential (decryptable record in provider-credentials.json)
  > environment: process.env[NAME], then the profile's dotenv (.env.secrets) via EnvSecretProvider
  > absent
```

* "A provider with neither source is simply unavailable." No synthetic key, no silent fallback to
  another provider: `findModelRoutes()` keeps throwing its existing `ModelRouteError`
  (`Pi has no API key for 'deepseek'`, `Pi has no API key the server knows`, `OpenCode has no API key
  for …`, `Gemini CLI has no GEMINI_API_KEY, so it signs in by itself`); the coordinator keeps
  throwing `ModelAnswerError` (`coordinator-runner.ts` L1124-1126 — extend its text to
  `… (set ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY or DEEPSEEK_API_KEY, add a key in
  Settings → Providers, or configure 'llm' in runtime.yaml)`); a missing factory secret keeps
  `Missing required secret(s) …`.
* **Removing a stored key re-enables env fallback immediately**: the next resolution after
  `DELETE /api/v1/providers/:id` reads `process.env`/dotenv as before. No restart, no cache of
  secrets beyond the store's own file cache.
* **Env-only behaviour is byte-for-byte unchanged when no usable stored record exists.** The overlay
  is a no-op map `{}` in that case; no existing function signature or return value changes unless a
  stored credential exists or stored defaults are set.

### 2.4 Model string composition

`defaultModel` is stored as the bare upstream id from the provider catalogue. The harness string is:

```ts
modelForHarness(provider, model, harness) =>
  harness === "pi" || harness === "opencode" ? `${provider}/${model}` : model
```

Examples: `pi` + `deepseek` + `deepseek-flash` → `deepseek/deepseek-flash` (matches
`factory/factory.yaml` workerDefaults at `873a9ab`); `pi` + `openrouter` + `deepseek/deepseek-v4.1-flash`
→ `openrouter/deepseek/deepseek-v4.1-flash`; `claude-code` + `anthropic` + `claude-sonnet-4-6` →
`claude-sonnet-4-6`; `codex` + `openai` + `gpt-5.4` → `gpt-5.4`; `gemini-cli` + `google` +
`gemini-3.8-flash` → `gemini-3.8-flash`. `mock` has no model.

### 2.5 Every call site to touch (file → function → change)

Resolution is centralised in two primitives so that all env-var-name consumers keep working
unchanged (the env var name is the join key everywhere):

**(a) `providerAuthEnv(env = process.env)`** — returns `env` merged with `activeStore.providerEnv()`
(stored wins). Pure when no store is active.

**(b) `withProviderCredentials(inner, store)`** — a `SecretProvider` decorator. On `resolve(names, scope)`:
for each requested name that equals a catalogue `envVar` with a usable stored credential, take the
stored value; pass **only the remaining names** to `inner.resolve(rest, scope)` (so the inner
provider's throw lists only genuinely missing names); merge with stored values winning. `id` stays
`inner.id` (runtime info / health output unchanged).

| # | File | Symbol / line (873a9ab) | Change |
| --- | --- | --- | --- |
| 1 | `packages/core/src/harness-launch.ts` | `resolveEnvironmentAuth` L8-22 | Default `env` becomes `providerAuthEnv()` instead of `process.env`. Signature unchanged. Explicit `env` arguments keep working (tests pass `ENV`). |
| 2 | `packages/core/src/harness-launch.ts` | `resolveRunAgent` L44-62 | Add optional 4th arg `options?: { credentials?: ProviderCredentialStore }`. Selection order: request → `forceHarnessType` → worker harness → stored `defaults.harness` (only if its provider has a credential) → `"mock"` when a credential store is in play and `!hasModelProviderCredential()` → `"claude-code"`. Model: request → inherited worker model (unchanged rule) → when the chosen harness equals stored `defaults.harness`, `modelForHarness(defaults.provider, defaults.model, harness)`. Harness `"mock"` returns no model. With no store and no defaults, output is identical to today (existing `harness-launch.test.ts` expectations L95-115 stay valid). |
| 3 | `packages/core/src/model-access.ts` | `ModelConnector.connect` L46-97 | **No code change.** Verified: it reads only `req.authEnv` (merged with sandbox env at L66) and `harness.findModelRoutes` (L67); route key lookup is `authEnv[route.keyName]` (L71). Once `resolveEnvironmentAuth` overlays stored keys, stored keys take the server-call path instead of the "agent calls its own model" warning. A regression test covers this (§11 T7). Do not add a second env read here. |
| 4 | `packages/core/src/pi-harness.ts` | `PI_PROVIDERS` L23-29, `environmentAuthKeys` L37-43 | **No code change.** `PI_PROVIDERS[].keyName` is the mapping the catalogue mirrors; the overlay supplies those exact names. Adding a provider later = one catalogue row + one `PI_PROVIDERS` row + test T5 holds them together. |
| 5 | `packages/core/src/custom-harnesses.ts` | `OpenCodeHarnessAdapter.environmentAuthKeys` L111-116 | Add `"OPENROUTER_API_KEY"` (§2.2). |
| 6 | `packages/core/src/cloud-agent-runner.ts` | `CloudAgentRunEngineOptions` L184+, `resolveRunAgent` call L597, `secretProvider.resolve` L1887-1896, `resolveEnvironmentAuth` L1897 | Add `providerCredentials?: ProviderCredentialStore` option; pass it to `resolveRunAgent` (L597) and to the default env of `resolveEnvironmentAuth` (L1897 already uses the default → gets the active store; pass `providerAuthEnv()` explicitly for clarity). The `secretProvider`/`repoFactories.secrets` branch at L1887-1896 stays: **server factory → wrapped `SecretProvider`; repo factory → per-repo secrets only** (decision §3 D4). |
| 7 | `packages/core/src/coordinator-runner.ts` | `this.env` L1822/L2239, `resolveEnvironmentAuth` L2271, `resolveRunAgent` L2257, `resolveCoordinatorLlmClient` L1034-1127 | L2271 → `resolveEnvironmentAuth(harness, foremanWorker, providerAuthEnv(this.env ?? process.env))`; L2257 passes `{ credentials: this.providerCredentials }`; `resolveCoordinatorLlmClient` returns `MockCoordinatorLlmClient` when `explicitProvider` is unset, `forceHarnessType !== "mock"`, credentials store active, and `!hasModelProviderCredential()`; otherwise unchanged (the lazy auto client already resolves keys per turn through the wrapped `SecretProvider` at L1077-1123). |
| 8 | `packages/core/src/llm-judge.ts` | `resolveApiKey` L159-168 | **No code change** — resolves through `secretProvider.resolve([apiKeySecret])`, covered by the decorator. |
| 9 | `packages/core/src/code-forge.ts` | `resolveToken` L53-64 | **No code change** — resolves `GITHUB_TOKEN`/`GH_TOKEN` through the decorated `SecretProvider`. |
| 10 | `packages/core/src/webhook-ingress.ts`, `code-forges-enterprise.ts` | `secretProvider.resolve` | **No code change** — decorated provider; only catalogue env vars are overridden, so webhook secrets are unaffected. |
| 11 | `packages/core/src/server.ts` | `COMMON_WORKSPACE_SECRET_NAMES` L132-141, `getWorkspaceRedactors` L928-957 | Add `"OPENROUTER_API_KEY"`, `"DEEPSEEK_API_KEY"`, `"NPM_READ_TOKEN"` to the allowlist so stored values resolved through the decorated `secretProvider` are redacted from workspace text. No other redaction change. |
| 12 | `packages/core/src/server.ts` | `createControlPlaneHandler` L905-912, `ControlPlaneDeps` L512-568 | Add `providerCredentials?: ProviderCredentialStore`. Routes in §5. `apiFeatures` (`BASE_API_FEATURES` L110) gains `"provider-credentials"`. `/api/health` (L1472) gains the `providers` object (§5.11). `/api/auth/me` unchanged (onboarding is its own endpoint so a non-admin never gets a 403 from a page-load probe). |
| 13 | `packages/core/src/runtime-config.ts` | `RuntimeProfileConfig` L~130, `normalizeInterpolatedProfile` L208, new `parseProviders`, `parseRuntimeYaml` L441 | Add `providers?: RuntimeProvidersConfig` and parse it (§1.1). |
| 14 | `apps/cli/src/runtime.ts` | `createSecretProvider` L312-350, `bootstrapRuntime` L478, L560, L576-610, L636-668 | Build the store from the profile (`createProviderCredentialStore`), `setActiveProviderCredentialStore(store)`, wrap the provider inside `createSecretProvider` (so `apps/cli/src/check-repo.ts` L43 and `apps/cli/src/repo-secrets.ts` L52 get it too), return it on `BootstrappedRuntime.providerCredentials`, and in the LLM auto-detect branch L576-610 read `providerAuthEnv(env)` instead of `env`. Also add the `"mock"` fallback for the LLM clients: when `!explicitProvider && !hasModelProviderCredential()` → leave `llmClient` undefined (already handled → `DeterministicBlueprintEvaluator` + `HeuristicScorerJudge` path). |
| 15 | `apps/cli/src/cli.ts` | `run` L1547, `serve` deps L2146, `createOrchestrator` L~257 | `run` already uses the default env of `resolveEnvironmentAuth` and the wrapped `secretProvider` from `rt`. `serve` passes `providerCredentials: rt.providerCredentials` in `ControlPlaneDeps`; `createOrchestrator` passes it to `CloudAgentRunEngine`. |
| 16 | `docker-compose.yml` L65, `.env.example` L34-42 | — | Default `DEEPFACTORY_HARNESS` becomes `auto` (`${DEEPFACTORY_HARNESS:-${SPECFOUNDRY_HARNESS:-auto}}`), so a key added in the UI takes effect; zero-key first boot still runs mock from the fallback in row 2. Add a `DEEPFACTORY_CREDENTIALS_KEY:` passthrough line (no default) next to `DEEPFACTORY_SESSION_SECRET:` so deployments can opt into an external key. Same passthrough in `docker-compose.dind.yml` and `deploy/dokploy/docker-compose.azure-aca.yml` if they enumerate env. |
| 17 | `examples/runtime.docker-compose.yaml`, `examples/runtime.dokploy-azure-aca.yaml` | `repoFactories:` block | Add `providers.credentialsFile: /data/provider-credentials.json`. |
| 18 | `packages/core/src/index.ts` | exports L255-290 | Export the new module surface (`ProviderCredentialStore`, `createProviderCredentialStore`, `setActiveProviderCredentialStore`, `getActiveProviderCredentialStore`, `providerAuthEnv`, `withProviderCredentials`, `PROVIDER_CATALOGUE`, `getProvider`, `modelForHarness`, `harnessesUnlockedBy`, `testProviderConnection`, `fetchProviderModels`, types). |

**Boundary, stated so nobody has to guess:** under a profile with **no `llm:` block**, the CLI picks
the evaluator/scorer LLM client from credentials at bootstrap (row 14). A key added later through the
UI is picked up immediately by harness runs, the coordinator (lazy auto client) and any client built
from the shipped `llm:` block; the no-`llm`-block evaluator client choice changes on the next restart.
This is documented in `environment-variables.mdx` and is not a bug to fix in this feature.

---

## 3. Storage decision log (bindings for the implementer)

| # | Decision | Why |
| --- | --- | --- |
| D1 | Credential store is a file on the writable data volume, not a DB table | sync resolution from CLI + server, mirrors repo secrets, no migration (§1.1) |
| D2 | Encryption = AES-256-GCM via `node:crypto`, envelope `v1.<kid>.<iv>.<tag>.<ct>`, AAD `deepfactory:provider-credential:<providerId>` | ticket asks for ciphertext at rest; no crypto exists in the repo; stdlib only, no custom construction, AAD stops ciphertext being moved between providers |
| D3 | Key auto-generated in `provider-credentials.key` (0600) when `DEEPFACTORY_CREDENTIALS_KEY` is unset | the feature's whole point is "a developer never edits `.env`". A mandatory key env var would recreate the problem for every fresh install |
| D4 | Global credentials satisfy **harness auth**, the **server factory's `secrets:`**, server-side LLM/Git tokens and redaction; a **repo's own factory** still resolves only per-repo secrets | preserves the isolation invariant documented in `repo-secrets.ts` L24-27 ("A repo's factory can't get at any others") and keeps `/settings/admin/secrets` semantics identical |
| D5 | Onboarding status, per-provider defaults and the global default live in the same JSON file | no `StateStore` API change/migration; travels with the credentials it describes; one atomic write path |
| D6 | Only the 5 model providers have `/models`, tests and harness unlocks; `github` and `npm` are `service` credentials on the same page | the ticket's env list includes both; they are needed for factory `secrets:` and Git, but they unlock no harness and have no model catalogue |
| D7 | `maskLast4` stored, no other part of the secret | the ticket's "masked value (last 4 chars)" |
| D8 | Wizard progress is a server-side record (`onboarding`), not browser storage | resumable from any browser/device, admin-only by the API guard, survives `localStorage` clears |
| D9 | No automatic harness switching when a provider is unavailable; only the zero-credential case falls back to `mock` | an explicit, explainable failure beats silently running a different agent with a different bill |

---

## 4. Encryption, key source and rotation

### 4.1 Envelope and algorithms

* Key: 32 random bytes. Cipher: AES-256-GCM, 12-byte random IV per write, 16-byte tag.
* Envelope: `v1.<kid>.<iv b64url>.<tag b64url>.<ciphertext b64url>`; `kid` = `k` + 8 hex chars
  (first 4 bytes of `sha256(key)`).
* AAD (additional authenticated data): `deepfactory:provider-credential:<providerId>`.
* `set()` generates a fresh IV every time; replacing a key never reuses an IV.

### 4.2 Key source

1. `DEEPFACTORY_CREDENTIALS_KEY` if set: comma-separated `<kid>:<base64 32 bytes>`, **first entry is
   the active key**, the rest are decryption-only. Any entry that is not exactly 32 bytes → bootstrap
   throws `DEEPFACTORY_CREDENTIALS_KEY must be comma-separated <kid>:<base64 of 32 bytes>.` (no secret
   material printed). When set, the key file is neither read nor written.
2. Otherwise `provider-credentials.key` (0600, same folder): `{ "active": "k…", "keys": { "k…": "<base64>" } }`.
   Created with `randomBytes(32)` on the first `set()` / `rotate()` when it does not exist. The file is
   re-read when its `(mtimeNs, size, ino)` changes, so editing it rotates without a restart for the
   file carrier (env changes still need a restart, as everywhere else in DeepFactory).

### 4.3 Failure modes (must all be implemented, all tested)

| Situation | Behaviour |
| --- | --- |
| Record's `kid` not in the keyring | `resolveSecret` → undefined; record shown as `status: "error"`, `lastError: "Stored credential could not be decrypted (key <kid> is not available)."`; `sourceOf` falls through to env/none |
| Tag mismatch / tampered ciphertext | same as above, message `… (authentication failed).` |
| `DEEPFACTORY_CREDENTIALS_KEY` malformed | bootstrap fails fast with the message in §4.2 (never prints the value) |
| Key file unreadable when a write is attempted | `ProviderCredentialError("The credential key file … could not be read or created.")` → API 500, never echoes key material |
| No key needed yet (no stored records, no writes) | no key file created; a read of a non-existent store is `{ providers: {} }` and creates nothing |

### 4.4 Rotation story (documented in `security-and-networking.mdx` + `environment-variables.mdx`)

1. Generate a new 32-byte key: `openssl rand -base64 32`.
2. Put it **first** in `DEEPFACTORY_CREDENTIALS_KEY` (env carrier) — or add it as `active` in
   `provider-credentials.key` (file carrier) — keeping the old entry after it. Restart if env changed.
3. `POST /api/v1/providers/rotate` (admin) re-encrypts every stored record whose `kid` is not the
   active one and returns `{ ok: true, rotated, activeKid }`. Individual `set()` calls also re-encrypt
   with the active key, so `rotate` only speeds this up. No re-encrypt of secrets ever happens during
   a read.
4. Once `rotate` reports `rotated: 0` (or the old key is no longer used by any record), remove the old
   entry from the env/key file. Restart again if env changed.
5. Losing the key rewrites nothing: records become undecryptable (`status: "error"`) and providers
   fall back to env. Recovery = re-enter the keys in the UI. Document this sentence verbatim.

---

## 5. HTTP API contract

All routes are handled inside `createControlPlaneHandler` in `packages/core/src/server.ts`, in a new
`// === Provider credentials API (/api/v1/providers, admin-only) ===` block placed directly after the
repo-secrets block (ends L4542), before the platform API dispatch (L4544). The global `authenticateRequest`
middleware (L1619-1626) already runs for every `/api/*` request, so 401s and viewer-mutation 403s
happen before these blocks.

### 5.1 Guard and common rules

* Every `/api/v1/providers*` route calls `requireAdminRole(authConfig.enabled, principal)` — the same
  guard as `/api/v1/repo-secrets` (L4425). Non-admin → `403 {"error":"Forbidden: role '<role>' does not have admin access."}`.
  No credentials → `401` from the middleware. Auth disabled → allowed for everyone (existing behaviour
  of all admin routes; not special-cased).
* Responses use `jsonResponse()` (no-store). `Content-Type: application/json`.
* **Secrets are write-only:**
  * `value` is accepted only in a JSON request body. It is never accepted in a path or query string.
  * No response object, error message, or log line contains the value, its ciphertext, the key, the
    IV/tag, or any substring longer than the last 4 characters.
  * Row serialisation goes through one function `toProviderRow(provider, store, env)` that copies
    only whitelisted public fields — never the record object itself.
  * Edge handles at most 16 KiB of request body on these routes: `Content-Length` above 8192 → `413
    {"error":"Request body is too large."}`; JSON parse errors → `400 {"error":"Invalid JSON body."}`.
  * Audit logging: at most one `console.info` line per mutating call shaped
    `[providers] <action> provider=<id> actor=<user> outcome=<stored|removed|ok|error>`, and one
    `console.warn` on a failed test with the HTTP status. Never the body.
* Method not allowed on a known path → `405 {"error":"Method <M> not allowed."}`.
* Unknown provider id → `404 {"error":"Unknown provider '<id>'."}` (before any other validation).

### 5.2 `GET /api/v1/providers`

200:

```json
{
  "providers": [
    {
      "id": "deepseek",
      "label": "DeepSeek",
      "kind": "model-provider",
      "envVar": "DEEPSEEK_API_KEY",
      "source": "stored",
      "masked": "••••9f3c",
      "status": "ok",
      "lastTestedAt": "2026-12-26T22:10:12.017Z",
      "lastError": null,
      "addedBy": "admin",
      "addedAt": "2026-12-26T22:10:04.512Z",
      "defaultModel": "deepseek-flash",
      "isDefault": true,
      "unlocks": ["opencode", "pi"],
      "testable": true,
      "hasModelCatalogue": true
    }
  ],
  "defaults": {
    "harness": "pi",
    "provider": "deepseek",
    "model": "deepseek-flash",
    "modelString": "deepseek/deepseek-flash"
  },
  "harnesses": [
    { "id": "claude-code", "name": "Claude Code", "providers": ["anthropic"], "available": false },
    { "id": "codex", "name": "Codex", "providers": ["openai"], "available": false },
    { "id": "gemini-cli", "name": "Gemini CLI", "providers": ["google"], "available": false },
    { "id": "opencode", "name": "OpenCode", "providers": ["anthropic", "openai", "google", "openrouter", "deepseek"], "available": true },
    { "id": "pi", "name": "Pi", "providers": ["anthropic", "openai", "google", "openrouter", "deepseek"], "available": true },
    { "id": "mock", "name": "Practice agent", "providers": [], "available": true }
  ]
}
```

* Always all 7 providers, in catalogue order: `anthropic, openai, google, openrouter, deepseek,
  github, npm`, then any configured provider not in the catalogue (none today).
* `source`: `"stored"` when a usable stored record exists; else `"env"` when the env var (or dotenv)
  is non-empty; else `"none"`.
* `masked`, `status`, `lastTestedAt`, `lastError`, `addedBy`, `addedAt` are `null` when
  `source !== "stored"`. `masked` is `"••••" + maskLast4`, or `"••••"` when `maskLast4` is `""`.
* `defaultModel`, `isDefault` are returned for every row regardless of source.
* `unlocks` per §2.2. `testable` = catalogue test request exists (false for `npm`). `hasModelCatalogue`
  = catalogue models request exists (true for the 5 model providers).
* `defaults`: `null` or the record plus derived `modelString` (`null` when `harness === "mock"`).
* `harnesses`: the registered harness ids with display names from the same table the web
  `AGENTS_NAMES` map uses (`claude-code` "Claude Code", `codex` "Codex", `opencode` "OpenCode",
  `gemini-cli` "Gemini CLI", `pi` "Pi", `mock` "Practice agent"); `available` = at least one of its
  `providers` has `source !== "none"` (always true for `mock`). Custom harnesses from
  `runtime.yaml` `harnesses.custom` are **not** listed (out of scope, §10).

### 5.3 `PUT /api/v1/providers/:id` — create or replace

Request: `{"value": "dsk-..."}` (`value` required, string). 200: `{"provider": <the row from 5.2>}`.

* Validation (`ProviderCredentialError.message` verbatim, value never echoed): `400`.
  * missing `value` / not a string → `Field 'value' is required and must be a string.`
  * empty after trim → `The API key can't be empty.`
  * `< 8` chars → `The API key is too short.`
  * `> 4096` chars → `The API key is too long.`
  * control characters → `The API key contains characters that aren't allowed.`
* Success resets status to `untested` (§1.3), sets `everConfigured = true`, persists atomically.
* Store write failure (unwritable folder/key problem) → `500 {"error":"Couldn't save the credential: <ProviderCredentialError message>"}`.
* 201 is never used; `PUT` is an idempotent upsert.

### 5.4 `PATCH /api/v1/providers/:id` — default model for this provider

Request: `{"defaultModel": "deepseek-flash"}` or `{"defaultModel": null}`. 200: `{"provider": <row>}`.

* `defaultModel` must be `null` or a string matching `^[A-Za-z0-9][A-Za-z0-9._:/~@-]{0,199}$`; else
  `400 {"error":"Field 'defaultModel' must be null or a model id (letters, digits, . _ : / ~ @ -, up to 200 characters)."}`.
* A model that is not in the provider's catalogue is **accepted** (catalogues go stale; the UI only
  offers listed models). Allowed when `source === "none"` too (it is a preference).
* If this provider is `defaults.provider`, `defaults.model` is updated to match (or `defaults` is
  cleared when set to `null`).

### 5.5 `DELETE /api/v1/providers/:id`

200: `{"ok": true, "provider": <row>}` — the row reflects the state after removal (usually
`source: "env"` or `"none"`). 404 when no usable stored record exists:

```json
{ "error": "No stored credential for '<id>'. <ENV_VAR> is set in the environment." }
{ "error": "No stored credential for '<id>'." }
```

(The 404 text mentions the env var name only, never its value.) Removal cascades per §1.3: if the
provider was the default, `defaults` becomes `null`. Env fallback is in force on the very next
resolution.

### 5.6 `POST /api/v1/providers/:id/test`

No body. 200:

```json
{ "ok": true,  "persisted": true, "checkedAt": "2026-12-26T22:10:12.017Z", "provider": <row> }
{ "ok": false, "persisted": true, "checkedAt": "2026-12-26T22:10:12.017Z", "provider": <row>, "error": "Invalid API key (HTTP 401)" }
```

* Uses the stored key when `source === "stored"` (then persists `status`/`lastTestedAt`/`lastError`
  and returns `persisted: true`), else the env value (no persistence, `persisted: false`, row's
  `status` stays `null`).
* Neither source → `409 {"error":"'<id>' has no stored credential and <ENV_VAR> is not set."}`.
* `npm` → `400 {"error":"npm tokens have no test endpoint."}` (the UI hides the button via `testable`).
* A failed provider response is **200 with `ok:false`** — the API call succeeded. Timeout → `ok:false`,
  `error: "Timed out after 10 s contacting <host>."`.
* **Error text rules** (`sanitiseProviderError(text, secret)` in `provider-catalogue.ts`): replace every
  occurrence of the secret and its base64/base64url forms with `[REDACTED]` (`redactSecretFromText`),
  replace control characters and newlines with a single space, trim, cap at 300 chars. Prefer the
  provider's own `error.message` / `message` field when the body parses as JSON; otherwise
  `HTTP <status>` plus up to 200 chars of the body with `<...>` redacted. Never include request headers,
  the URL query, or the ciphertext.
* Status written by the store: `"ok"` / `"error"` with `lastError` = the sanitised error (or `null`).

### 5.7 `GET /api/v1/providers/:id/models[?refresh=1]`

200:

```json
{
  "provider": "deepseek",
  "source": "live",
  "fetchedAt": "2026-12-26T22:12:00.000Z",
  "models": [{ "id": "deepseek-flash", "name": "DeepSeek Flash" }]
}
```

* Model ids are **bare upstream ids** (§2.4). `name` is included when the provider returns one.
* When `source === "builtin"`: `models` is the catalogue's built-in list as `{ id }` entries and
  `fallbackReason` explains why (e.g. `"No credential is configured for 'google'."`,
  `"HTTP 401 from the provider."`, `"Timed out after 5 s."` — same sanitisation rules as §5.6).
* Live fetch uses the stored key if present else the env value, 5 s timeout, 4 KiB body cap; results
  are cached in memory per provider for 10 minutes keyed by `(provider, source-keyed-hash)` —
  `?refresh=1` bypasses the cache. A different key never reuses a previous key's cache entry (keyed by
  sha256 of the *ciphertext*, so replacing the key invalidates).
* Never 500: any fetch/parse problem becomes `source: "builtin"` with `fallbackReason`. Only `404`
  unknown provider and `400` for `github`/`npm` (no catalogue) are errors:
  `{"error":"'npm' has no model catalogue."}`.

### 5.8 `GET`/`PUT /api/v1/providers/defaults`

`GET` → `200 {"defaults": <same as 5.2>}` (`null` when unset).

`PUT` body: `{"harness": "pi", "provider": "deepseek", "model": "deepseek-flash"}` or
`{"harness": "mock"}` (practice agent) or `{"harness": null}` (clear). 200: `{"defaults": <same>}`.

Validation (all `400`, message exact):
* `harness` not a registered harness id (`claude-code`, `codex`, `opencode`, `gemini-cli`, `pi`,
  `mock`, plus any `runtime.yaml` custom type) → `Unknown harness '<h>'.`
* `harness === "mock"` → `provider` and `model` must be absent or null (`The practice agent has no provider or model.`).
* otherwise `provider` must be a model-provider id → `Unknown provider '<p>'.`;
  `sourceOf(provider) === "none"` → `'<p>' has no credential, so <h> can't use it.`;
  provider not in `unlocks` of harness → `'<p>' doesn't unlock <h>.`;
  `model` missing/empty/over 200 chars → `Field 'model' is required.`
* Validation never consults the live catalogue (see §5.4).

### 5.9 `POST /api/v1/providers/rotate`

200: `{"ok": true, "rotated": 3, "activeKid": "k9a8b7c6d"}`. Re-encrypts every decryptable record
whose `kid !== activeKid` with the active key; records it cannot decrypt are left untouched and counted
as not rotated (`activeKid` present so the operator can see which key is active). Store write failure → 500.

### 5.10 `GET`/`PUT /api/v1/onboarding`

See §7 for the shapes and rules. `GET` is available to **any authenticated role** (and when auth is
off) because the shell calls it on every page load; `PUT` is admin-only (`requireAdminRole`).

### 5.11 `/api/health` addition

Inside the existing 200 payload (`server.ts` L1472-1506), add a top-level `providers` object computed
live from `deps.providerCredentials` when present (absent when the dep is not wired, so existing
health fixtures stay valid):

```json
"providers": {
  "configured": 1,
  "defaults": { "harness": "pi", "provider": "deepseek", "model": "deepseek-flash", "modelString": "deepseek/deepseek-flash" }
}
```

`configured` counts providers with `source !== "none"` (stored or env). No secret, no mask, no
identity of the key. `defaults` mirrors §5.2 (`null` when unset). `apps/web/src/types/api.ts`
`HealthResponse` gains `providers?: { configured: number; defaults: ProviderDefaults | null }`.

### 5.12 Route table (match order matters)

| Method | Path | Guard | Success |
| --- | --- | --- | --- |
| GET | `/api/v1/providers` | admin | 200 list |
| PUT | `/api/v1/providers/rotate` | admin | 200 (§5.9) — literal, matched **before** `:id` |
| GET, PUT | `/api/v1/providers/defaults` | admin | 200 — literal, matched **before** `:id` |
| PUT | `/api/v1/providers/:id` | admin | 200 row |
| PATCH | `/api/v1/providers/:id` | admin | 200 row |
| DELETE | `/api/v1/providers/:id` | admin | 200 row |
| POST | `/api/v1/providers/:id/test` | admin | 200 result |
| GET | `/api/v1/providers/:id/models` | admin | 200 catalogue |
| GET | `/api/v1/onboarding` | any (auth when on) | 200 status |
| PUT | `/api/v1/onboarding` | admin | 200 status |

---

## 6. UI contract

### 6.1 Route and files

**Chosen route: `/settings/admin/providers`.** (Not `/api-keys`: the page manages provider accounts,
model defaults and service tokens, not only keys; it matches the ticket's first suggestion and the
"Settings → Providers" wording the docs will use.)

New files (respect the `shared → features → app` import rules in `AGENTS.md`):

| File | Role |
| --- | --- |
| `apps/web/src/types/api.ts` | Add `ProviderId`, `ProviderSource`, `ProviderRow`, `ProviderDefaults`, `HarnessOption`, `ProvidersListResponse`, `ProviderTestResponse`, `ProviderModelsResponse`, `OnboardingStatus`, `OnboardingUpdateRequest`; extend `HealthResponse.providers?` |
| `apps/web/src/lib/api-client.ts` | Add to `api`: `listProviders()`, `setProviderKey(id, value)`, `setProviderDefaultModel(id, defaultModel)`, `removeProviderKey(id)`, `testProvider(id)`, `getProviderModels(id, refresh?)`, `getProviderDefaults()`, `setProviderDefaults(body)`, `getOnboarding()`, `putOnboarding(body)` — plain `requestJson` wrappers like the repo-secrets entries at L392-410 |
| `apps/web/src/app/(control-plane)/settings/admin/providers/page.tsx` | Client page (mirror `settings/admin/secrets/page.tsx`): reads `isSampleMode`, `authState`, `snapshotRevision`, `setBanner`, `refreshOnboarding`, `providerDefaults` from `useControlPlane()`, computes `isAdmin = isSampleMode \|\| !authState?.authEnabled \|\| authState.role === "admin"`, renders `ProvidersView` |
| `apps/web/src/features/admin/components/providers-view.tsx` | The page: provider table, add/replace/remove flows, test button, model picker, default harness+model selector, harness-unlock chips, loading/empty/error states, non-admin "Admin access required" card (copy pattern from `repo-secrets-view.tsx` L86-104) |
| `apps/web/src/features/admin/components/provider-key-dialog.tsx` | Write-only key form shared by the providers page and the wizard: `type="password"` input, `autoComplete="off"`, `name="provider-key"`, field cleared on close/save, never prefilled |
| `apps/web/src/features/admin/components/provider-onboarding-wizard.tsx` | The wizard (§7) |
| `apps/web/src/app/(control-plane)/onboarding/page.tsx` | Client page hosting the wizard; full-screen route (see §7.3) |
| `apps/web/src/lib/control-plane-routes.ts` | `ADMIN_ROUTES.providers = "/settings/admin/providers"`, `export const ONBOARDING_ROUTE = "/onboarding"` |
| `apps/web/src/app/(control-plane)/_components/settings-nav.tsx` | New item `{ href: ADMIN_ROUTES.providers, label: "Providers", icon: KeySquare, adminOnly: true }` directly above "Repo secrets" in the Admin section |
| `apps/web/src/app/provider.tsx` | Add to context: `onboarding: OnboardingStatus \| null`, `refreshOnboarding: () => Promise<void>`, `providerDefaults: ProviderDefaults \| null` (from health) |
| `apps/web/src/app/(control-plane)/_components/control-plane-shell.tsx` | Redirect + banner (§7.3, §7.5) |
| `apps/web/src/lib/agents.ts` | `planAgent()` learns `runtime.providers?.defaults` (from health) so the run preview shows the stored default harness+model; keep it in lockstep with `resolveRunAgent` (§2.5 row 2) |
| `apps/web/src/lib/sample-data.ts` | `SAMPLE_PROVIDERS: ProvidersListResponse`, `SAMPLE_ONBOARDING: OnboardingStatus` (`required: false, showBanner: false, status: "done"`), used in offline/sample and demo mode so the page and nav render without a backend |

`apps/web/src/features/admin/` may not import from `apps/web/src/features/auth/` — the wizard imports
`AuthGate` only indirectly (the shell renders it). No cross-feature imports.

### 6.2 Providers page: row contents

One row per provider, in catalogue order, grouped by `kind` with the heading "Repository & registry
tokens" before the two service rows.

| Column | Content |
| --- | --- |
| Provider | `label` + a muted `envVar` under it (so the reader sees the fallback name) |
| Key | `source === "stored"`: `<code>••••9f3c</code>`; `"env"`: badge `From environment` (no mask, no value); `"none"`: muted `Not configured` |
| Status | badge: `Tested OK` (ok), `Error` (error, with `lastError` inline in the cell and full text in `title`), `Not tested` (untested), `—` (env/none). `lastTestedAt` relative + ISO in `title` |
| Added | `addedBy` + `addedAt` (local date); `—` when not stored |
| Default model | provider `defaultModel` (or `—`), with the composed string in `title` (`modelForHarness` echo) |
| Unlocks | chips for each harness in `unlocks` using the display names; chips for harnesses that would be unlocked but the provider has no usable key are muted with a `title="Add a key to unlock"`; `—` for service rows |
| Actions | `Add key` / `Replace key` (opens `ProviderKeyDialog`), `Test` (disabled when `testable === false` or `source === "none"`, spinner while running), `Remove` (confirm dialog), model `<select>` (when `hasModelCatalogue`) |

Per-row details:

* **Add / Replace** dialog: title `Add <label> key` / `Replace <label> key`; helper line "The key is
  stored encrypted on the server. It is never shown again after you save."; password input; Save
  button disabled while empty or in flight. On 200: dialog closes, row updates from the response,
  input state cleared, `setBanner("Saved <label> key.")`; `refreshOnboarding()`. On 400/500: the API
  error text renders under the input; the input keeps focus but is **not** echoed in the message.
  Replace existing behaviour: a note "Saving replaces the current key and resets its test status."
* **Test**: `POST …/test`; on 200 with `ok:true` → row badge `Tested OK`, `setBanner("Tested <label>.")`;
  `ok:false` → badge `Error` with `error` text inline; `409` → `setBanner(error)`; `400`/`500` → error
  banner. Button label `Testing…` while in flight; the row's error cell uses `text-status-fail`.
* **Remove**: confirmation dialog ("Remove the stored <label> key? This can't be undone. <ENV_VAR> in
  the environment, if set, will be used instead."); 200 → row falls back to `source` from the
  response; `setBanner("Removed <label> key.")`; `refreshOnboarding()`.
* **Model picker**: options from `GET …/:id/models` (fetch on row expand/first render, 10-minute
  server cache); select value = `defaultModel` (an `<option value="">Not set</option>` first). A
  `Refresh models` button calls `getProviderModels(id, true)`. On change → `PATCH …/:id`. Catalogue
  `source === "builtin"` shows the muted caption "Built-in list — live catalogue unavailable
  (<fallbackReason>)". If `defaultModel` is set but not in the list, keep it as an option labelled
  `<id> (not in list)` so the select can display the stored value.
* **Default harness + model selector** (a card above the table, below the "Run defaults" heading):
  * Harness `<select>`: `Practice agent (no key)` (`mock`) plus every entry of `harnesses` with
    `available === true`, disabled options for unavailable ones with the reason suffix "(needs
    <providers>)".
  * When harness ≠ `mock`: provider `<select>` limited to `harnesses[id].providers` with
    `source !== "none"`; model `<select>` from that provider's catalogue (with the same built-in
    fallback and refresh as the row picker).
  * Preview line: "New runs will use <Harness name> with `deepseek/deepseek-flash`." (`defaults.modelString`)
    or "New runs will use the practice agent (no model calls)."
  * `Save defaults` → `PUT /api/v1/providers/defaults`; success → `setBanner("Saved run defaults.")`,
    `refreshOnboarding()`; 400 → error text inline.
  * Hidden entirely in sample mode (`isSampleMode`): the card shows a muted "Sample data — defaults
    are read-only here."
* **Page states**: loading skeleton rows; error card with the message and `Retry`; empty state (no
  provider with `source !== "none"`): a bordered card "No provider keys yet" with a link to
  `/onboarding` ("Start the setup wizard") that disappears once any provider has a source.
* All mutations refetch or apply the returned row; no optimistic masked values. The page never stores
  a key value in React state beyond the open dialog's input, and clears it on close/unmount.

### 6.3 Which harnesses this key unlocks

Rendered from `row.unlocks` (server-derived, §2.2) — the UI never hardcodes the matrix. The chips
carry `data-slot="unlock-chip"` and `data-harness="<id>"` so the e2e test can assert them.

### 6.4 Sample / demo mode

`isSampleMode` (no backend) renders `SAMPLE_PROVIDERS` with the same components; every mutation button
is disabled with `title="Sample data is read-only."`. `bun run build:demo` must still build.

---

## 7. Onboarding wizard contract

### 7.1 First-run detection rule (server, `GET /api/v1/onboarding`)

Definitions (all computed live from the store + env + principal):

```
authEnabled          = authConfig.enabled
canManage            = !authEnabled || principal?.role === "admin"
hasStoredCredential  = ∃ catalogue provider whose stored record decrypts (sourceOf === "stored")
hasEnvCredential     = ∃ catalogue provider with a non-empty env value (process.env[NAME] → dotenv file, §1.4)
everConfigured       = store.everConfigured
status               = store.onboarding.status   // "pending" | "in_progress" | "done" | "skipped"

required   = authEnabled && canManage && !hasStoredCredential && !hasEnvCredential
             && !everConfigured && status !== "done" && status !== "skipped"
showBanner = canManage && !hasStoredCredential && !hasEnvCredential && !required
```

Response 200 (same shape for GET and PUT):

```json
{
  "authEnabled": true,
  "required": true,
  "showBanner": false,
  "canManage": true,
  "status": "pending",
  "step": null,
  "hasStoredCredential": false,
  "hasEnvCredential": false,
  "configuredProviders": 0
}
```

* `status: "pending"` is the implicit initial state when the file does not exist; `step` is
  `null` for `pending`/`skipped`, `"add-key"`/`"choose-default"` for `in_progress`, `"done"` for `done`.
* `required` is **only** true for an admin when auth is on (never shown to operators/viewers, never
  when auth is off, never when any credential exists in DB or env — including `.env.secrets`).
* `configuredProviders` = count of providers with `source !== "none"`.
* `PUT /api/v1/onboarding` body `{ "status": "in_progress", "step": "add-key" | "choose-default" }`,
  `{ "status": "done", "step": "done" }`, `{ "status": "skipped" }`. `400`:
  `Field 'status' must be 'in_progress', 'done' or 'skipped'.`;
  `Field 'step' must be 'add-key' or 'choose-default' while in progress.`;
  `Status 'done' requires step 'done'.`. Persists `updatedAt`, `updatedBy` (same actor rule as keys).
  Never touches credentials.

### 7.2 The four steps

| Step | Screen | Wizard `step` value |
| --- | --- | --- |
| 1. Admin sign-in / create | The existing `AuthGate` (unchanged, not forked). The wizard only appears after it, so sign-in is the existing flow: on a fresh install the server printed `sf_key_…` at startup (`sign-in.ts` `newKey`). The wizard shows a small line at the top of step 2: "Signed in as <user>." | — (not persisted) |
| 2. Add a provider API key + optional test | Provider picker (the 5 model providers, with the 2 service tokens under a muted "Optional: repository & registry tokens" group), password field (`ProviderKeyDialog` body inline), `Save key` → `PUT /api/v1/providers/:id`, then `Test key` (enabled once saved) → `POST …/test` showing `Tested OK` or the sanitised error text. `Skip` / `Configure later`. | `add-key` |
| 3. Choose default model / harness | Harness select limited to harnesses unlocked by providers with `source !== "none"` (`harnesses[].available`), plus `Practice agent (no key)`; provider select limited to that harness's providers that are configured; model select from `GET …/:id/models` (built-in fallback included; if a live fetch failed the caption says so). Preview string from `modelForHarness`. `Save defaults` → `PUT /api/v1/providers/defaults`. If no key was added (the admin skipped step 2's form), only `Practice agent` is offered and the screen says "Add a key to unlock real models." `Configure later` still available. | `choose-default` |
| 4. Done | Summary: provider(s) configured with `••••last4`, selected harness + `modelString` (or practice agent), two actions: `Go to dashboard` (`/`), `Manage providers` (`/settings/admin/providers`). Wizard PUTs `{status:"done", step:"done"}` on entering this step. | `done` |

Rules for every step: never displays a saved secret; `Configure later` (the skip link, bottom-left, on
steps 2-4) PUTs `{status:"skipped"}`, navigates to `/`, and does not create any credential.

### 7.3 Route, visibility and redirect

* Route: `/onboarding` (static page). Full-screen like `chat`/`foreman`: the shell adds
  `const isOnboarding = pathname === ONBOARDING_ROUTE`, skips the top header, and renders children in
  the main area (`control-plane-shell.tsx` L~115-129 pattern for `isChat`).
* Redirect (in `ControlPlaneShell`, after `authChecked` and after onboarding status is loaded):
  when `!isSampleMode && onboarding?.required && pathname !== ONBOARDING_ROUTE && pathname !==
  ADMIN_ROUTES.providers` → `router.replace(ONBOARDING_ROUTE)`. `settings/admin/providers` is
  deliberately allowed so an admin who navigates straight there is not bounced.
* On `/onboarding` when `required === false`: an admin with `status === "done"` or a credential
  present is redirected to `/` (`router.replace(HOME_ROUTE)`); a non-admin sees the same redirect —
  the wizard never renders for a caller with `canManage === false`.
* Abandoned wizard: the admin put `{status:"in_progress", step}`; a later visit to any page hits
  `required === true` → redirect to `/onboarding` → the wizard opens on `step` (e.g. `choose-default`)
  with the earlier provider already configured (masked).
* Load ordering in `provider.tsx`: fetch `getOnboarding()` after `/api/auth/me` resolves
  (in parallel with the snapshot load; it must not block `health`). Expose `onboarding`,
  `refreshOnboarding`. Store `providerDefaults` from `health.providers?.defaults ?? null`.

### 7.4 "Configure later" → read-only / mock

* No credential anywhere → `resolveRunAgent` returns `{ harnessType: "mock" }` when a credential store
  is active and `hasModelProviderCredential()` is false (§2.5 row 2); `resolveCoordinatorLlmClient`
  returns `MockCoordinatorLlmClient` in the same condition (row 7); the CLI leaves `llmClient`
  undefined so the deterministic evaluator + heuristic scorer are used (row 14). Result: the app is
  fully browsable and a first run works with the practice agent, and nothing calls a model or spends
  money.
* Adding a key later switches harness runs to real models on the next run with **no restart** (the
  store is consulted per resolution). Removing the last key switches back to mock on the next run.
* An explicit `DEEPFACTORY_HARNESS`/runtime.yaml `defaultOverride` still wins over the mock fallback
  (it is an operator decision, e.g. `DEEPFACTORY_HARNESS=mock` stays mock).
* Because `docker-compose.yml`'s default changes to `auto` (§2.5 row 16), this fallback — not the
  compose env — is what keeps zero-key first boot working.

### 7.5 Persistent banner

* Rendered by `ControlPlaneShell` above the status banner, `role="status"`, `data-slot="no-provider-banner"`,
  when `onboarding?.showBanner === true` (admin-only by construction: `showBanner` requires
  `canManage`). Not shown in `isSampleMode` or on `/onboarding`.
* Copy: "No model provider is configured. Runs use the practice agent, and agents can't call models
  until you add a key." followed by the link `<Link href="/settings/admin/providers">Configure providers</Link>`.
* Persistent = no dismiss button; it disappears only when the server reports a credential (stored or
  env) or `required` becomes true. `refreshOnboarding()` runs after every provider mutation and after
  `handleAuthenticated`, so it clears without a page reload.

---

## 8. Built-in fallback model lists

Used when the live catalogue fetch fails, or when the provider has no credential to fetch with
(`GET /api/v1/providers/:id/models` → `source: "builtin"`). Entries are bare upstream ids; the first
is the recommended default shown preselected in the wizard. Every id below exists in
`packages/core/src/model-prices.json`, so cost accounting works out of the box.

| Provider | Built-in models (recommended first) |
| --- | --- |
| `anthropic` | `claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5` |
| `openai` | `gpt-5.4`, `gpt-5.5`, `gpt-5.4-mini`, `gpt-5.3-codex` |
| `google` | `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.1-pro-preview`, `gemini-2.5-flash` |
| `openrouter` | `deepseek/deepseek-v4.1-flash`, `anthropic/claude-sonnet-4.6`, `openai/gpt-5.4` |
| `deepseek` | `deepseek-flash`, `deepseek-v4-flash`, `deepseek-v4-pro` |

`github` and `npm` have no catalogue (`GET …/models` → `400`).

The lists live in `PROVIDER_CATALOGUE[].builtinModels`. A unit test asserts each id is a key of
`model-prices.json` (§11 T4) so the two cannot drift.

---

## 9. Acceptance criteria

Each bullet is testable and maps to the test suite named in brackets (files in §11). "Stored" means
a decryptable record in `provider-credentials.json`; "env" means `process.env` or the profile's
dotenv file.

### Store and encryption
1. `ProviderCredentialStore.set()` writes a `v1.` envelope, never plaintext; the file contains no
   substring of the value longer than 4 characters, and `maskLast4` equals the value's last 4
   characters. [T1]
2. Round-trip: `resolveSecret()` returns the exact original value after a fresh store instance reads
   the same file; replacing a key keeps `addedBy`/`addedAt`, updates `updatedAt`, resets
   `status` to `untested`, clears `lastTestedAt`/`lastError`. [T1]
3. Removing a record removes the ciphertext from the file; removing the last record leaves
   `providers: {}` and the file present. [T1]
4. A record whose `kid` is not in the keyring, or whose ciphertext was tampered with, resolves to
   `undefined`, reports `status: "error"`, and leaves the rest of the store usable; startup does not
   throw. [T1]
5. `DEEPFACTORY_CREDENTIALS_KEY` with a 32-byte key overrides the key file (no key file is created);
   a malformed value throws the exact message in §4.2 and no key material appears in the error. [T1]
6. `rotate()` re-encrypts records not under the active kid; afterwards the old kid can be dropped from
   the keyring and every record still decrypts; returns the count rotated. [T1]
7. Values `< 8` chars, `> 4096` chars, empty, with control characters, or an unknown provider id are
   rejected with the §5.3 messages, and none of those messages contains the value. [T1]
8. Dotenv parity: a `DEEPSEEK_API_KEY` in the profile's `.env.secrets` (not in `process.env`) makes
   `sourceOf("deepseek") === "env"` and `hasModelProviderCredential() === true`; reading matches
   `EnvSecretProvider`'s `parseDotenvFile` on the same fixture. [T4]

### Precedence and resolution
9. With a stored key and a different env value for the same provider, `resolveEnvironmentAuth`
   returns the stored value. [T2]
10. With no stored record, `resolveEnvironmentAuth` returns exactly the same object as before for
    every harness adapter (the existing expectations in `harness-launch.test.ts` L32-82 pass
    unchanged). [T2]
11. After `remove()`, the very next `resolveEnvironmentAuth` returns the env value again. [T2]
12. A provider with neither source yields `{}` from `resolveEnvironmentAuth` and a `ModelRouteError`
    from `PiHarnessAdapter`/`OpenCodeHarnessAdapter`/`GeminiCliHarnessAdapter.findModelRoutes` naming
    the provider — never a synthetic key. [T2]
13. Pi with a stored `DEEPSEEK_API_KEY` (and no env) produces a route list containing `deepseek`;
    OpenCode with a stored `OPENROUTER_API_KEY` does too (after the `environmentAuthKeys` change);
    Claude Code ignores a stored OpenAI/DeepSeek key; Codex only accepts OpenAI. [T2]
14. `ModelConnector.connect` with `authEnv` from `resolveEnvironmentAuth` takes the server-call path
    (`endpoints` set, token substituted) for a stored key, and the "agent calls its own model"
    warning when the provider has neither source. [T7]
15. Resolver: with a credential store configured and no credentials anywhere, `resolveRunAgent({},
    undefined)` returns `{ harnessType: "mock" }`; with a stored credential it returns the stored
    `defaults.harness` and `modelForHarness(defaults.provider, defaults.model, harness)` when set;
    request/override/worker precedence is unchanged; with no credential store the function behaves
    exactly as today. [T2]
16. A worker `secrets: ["NPM_READ_TOKEN"]` on the **server** factory resolves a stored
    `NPM_READ_TOKEN`; a worker `secrets: ["SOME_OTHER_SECRET"]` still goes to the inner provider; with
    all names stored the inner provider is not called; a genuinely missing name produces the inner
    provider's error naming only that name. [T2]
17. A repo factory's `secrets:` resolution still reads per-repo secrets only (a stored global
    `NPM_READ_TOKEN` does not satisfy it). [T2]
18. Git: `GitHubCodeForgeAdapter.resolveGitAuthHeaders` uses a stored `GITHUB_TOKEN` with no env set.
    [T2]
19. Coordinator: with no credentials and no explicit `llm.provider`, `resolveCoordinatorLlmClient`
    returns the mock client; with a stored `DEEPSEEK_API_KEY` and the shipped `llm:` block
    (`provider: openai`, `apiKeySecret: DEEPSEEK_API_KEY`) it returns the OpenAI-compatible client
    and the key comes from the wrapped `SecretProvider`. [T2]

### HTTP API
20. Every route in §5.12 returns `401` with no credentials (auth on) and `403` for `viewer` and
    `operator` (auth on). [T3]
21. `GET /api/v1/providers` returns all 7 rows with the exact keys of §5.2; for a stored provider it
    returns `masked` (last 4 only), never `value`, never `ciphertext`, and the full response text
    contains no substring of the secret longer than 4 characters. [T3]
22. For an env-only provider the response has `source: "env"`, `masked: null`, `status: null`,
    `addedAt: null`. [T3]
23. `PUT /api/v1/providers/:id` with a valid key returns 200 and the masked row; repeating it
    replaces the key and resets `status` to `untested`; the response and the next `GET` contain no
    plaintext. [T3]
24. `PUT` validation returns 400 for each rule in §5.3 with the exact messages; `405` for unsupported
    methods; `404` for an unknown id; `413` for a body over 8192 bytes. [T3]
25. `PATCH /api/v1/providers/:id` sets/clears `defaultModel`, rejects invalid ids with the §5.4
    message, and keeps `defaults.model` in sync when the provider is the default. [T3]
26. `DELETE /api/v1/providers/:id` returns 200 and the post-removal row; a second delete returns 404
    with the §5.5 message (naming the env var only when it is set); deleting the default provider
    clears `defaults`. [T3]
27. `POST .../test` with a mocked provider: 200 with `ok:true, persisted:true` and `status: "ok"`;
    `ok:false` with a 401 body produces `status: "error"` and the sanitised `error` text (no key);
    timeout produces the timeout message; no credential → 409; `npm` → 400. [T3]
28. A provider that echoes the presented key in its error body (`{"error":{"message":"Incorrect API
    key provided: <value>"}}`) yields an `error`/`lastError` in which the key is replaced by
    `[REDACTED]`; the key never appears in the response or in `provider-credentials.json`. [T3]
29. `GET .../models` with a mocked provider returns `source: "live"` and bare ids; on failure returns
    `source: "builtin"` with the §8 list and a `fallbackReason`; `?refresh=1` bypasses the 10-minute
    cache; `github`/`npm` return 400. [T3]
30. `PUT /api/v1/providers/defaults` accepts `pi`+`deepseek`+`deepseek-flash` (when deepseek has a
    credential) and `mock`, rejects each invalid combination with the §5.8 message, and returns the
    `modelString`; `GET` returns the same shape. [T3]
31. `POST /api/v1/providers/rotate` returns `rotated` equal to the number of records under an old
    kid and `activeKid`; a second call returns `rotated: 0`. [T3]
32. `/api/health` includes `providers.configured` and `providers.defaults` when the store is wired
    and omits the key when it is not; no secret material. [T3]
33. `/api/version` `features` includes `"provider-credentials"`. [T3]

### Onboarding API
34. Fresh state, auth on, admin: `GET /api/v1/onboarding` → `required: true, showBanner: false,
    status: "pending", step: null, configuredProviders: 0`. [T3]
35. Same state, non-admin (operator/viewer): `required: false, showBanner: false, canManage: false`.
    [T3]
36. Auth on with any provider env var set (process.env or dotenv), zero stored keys: `required:
    false, hasEnvCredential: true`. [T3]
37. Auth off: `required: false, canManage: true`; with `everConfigured: false` and no credentials
    `showBanner: true`. [T3]
38. `PUT /api/v1/onboarding` round-trips `in_progress`+`add-key` → `in_progress`+`choose-default` →
    `done`+`done`; `skipped` clears `step`; invalid bodies give the §7.1 400 messages; a non-admin
    gets 403. [T3]
39. After `skipped`: `required: false, showBanner: true`; after a key is stored: `showBanner: false`;
    after that key is deleted: `required: false`, `showBanner: true` (never the wizard again, because
    `everConfigured` is true). [T3]
40. `hasStoredCredential` is true for a decryptable record and false when the only record cannot be
    decrypted (that case still shows `status: "error"` on the providers page). [T3]

### UI
41. `/settings/admin/providers` is reachable from the Admin nav for admins, hidden for non-admins, and
    shows the "Admin access required" card for a non-admin who types the URL. [U1]
42. Add → the row shows `••••<last4>` and `Not tested`; Test → the badge changes and, for a bad key,
    the error text is visible in the row; Set default model → the row shows the model; Remove → the
    row shows `From environment` or `Not configured` and the confirm dialog text names the env var.
    [U1]
43. The rendered DOM and every network response body after saving contain no substring of the key
    longer than 4 characters (assert on the response JSON and on `page.content()`). [U1]
44. The default harness+model selector only offers harnesses with `available === true` and providers
    that unlock the chosen harness; saving shows the preview string with the composed model. [U1]
45. Unlock chips on a `deepseek` row are exactly `OpenCode` and `Pi`; on an `anthropic` row
    `Claude Code`, `OpenCode`, `Pi`. [U1]
46. On a fresh install (auth on, no keys in env, empty store) signing in as admin lands on
    `/onboarding`; the happy path add key → test → choose default → done lands on `/`, sets
    `defaults`, and the next run resolves the real harness + stored key with no `.env` edit and no
    restart (integration: `resolveRunAgent` → `resolveEnvironmentAuth` → `findModelRoutes`; e2e: the
    wizard flow with the API stubbed). [U2 + T2]
47. `Configure later` on step 2 returns to `/` with the banner shown; the banner link goes to
    `/settings/admin/providers`; adding a key there makes the banner disappear without a reload. [U2]
48. Abandoning at step 3 (`choose-default`) and signing in again resumes at step 3 with the stored
    provider masked. [U2]
49. Neither the wizard nor the banner appears for a non-admin, when auth is off, or when any
    credential exists in store or env. [U1, U2]

### Docs / contract
50. `bun run verify` passes (typecheck, `bun test`, web/CLI/demo/site builds, `docs:check`,
    `docs:changed`, `imports:check`, sample runs). [CI]
51. `apps/web/content/docs`: quickstart, environment-variables, workers-and-harnesses, rest-api,
    security-and-networking, runtime-yaml, self-hosting/docker-compose and the new providers page all
    match the shipped routes (`/settings/admin/providers`, `/onboarding`), the precedence (stored >
    env), the compose default `auto`, and the rotation steps. [docs task]

---

## 10. Out of scope (explicit)

* Per-repo secrets: no change to `/settings/admin/secrets`, `RepoSecretStore`, `repo-secrets.ts`, or
  the repo-secrets UI/API — except reusing its visual patterns. Repo secrets are **not** migrated to
  encryption by this work.
* Any new CLI command or flag (`deepfactory providers …` does not exist in v1). `deepfactory run`
  picks up the file automatically; `deepfactory serve` hosts the API.
* Removing env-var configuration for non-credential settings (`DEEPFACTORY_SANDBOX`, budgets,
  notifiers, sandbox networking, `DEEPFACTORY_API_KEYS`, `DEEPFACTORY_SESSION_SECRET`, …).
* Changing the server-side LLM (Foreman/scorer/evaluator) provider or model from the UI. The stored
  defaults apply to run harness+model selection only; `runtime.yaml`'s `llm:` block stays authoritative
  for server-side LLM calls.
* Multi-tenant/per-user provider credentials; per-repo provider credentials; OAuth/subscription logins
  (Claude Pro/Max, ChatGPT plans, Vertex AI); Azure Key Vault / external secret managers for provider
  keys (`DEEPFACTORY_CREDENTIALS_KEY` is the only external key hook).
* Custom harnesses from `runtime.yaml` `harnesses.custom` in the unlock display or the wizard's
  harness picker; the harness list in the UI is the 6 built-ins.
* Per-provider base URLs / proxies / custom OpenAI-compatible endpoints; rate-limit or quota
  management; key expiry reminders; audit-log storage (the one-line console entries are the whole
  audit trail).
* Model list auto-refresh beyond the 10-minute server cache; pricing display per model.
* Optional 2FA / first-admin bootstrap changes: step 1 remains the existing `AuthGate` + the startup
  `sf_key_…` printed by `setupSignIn`.
* Multi-user wizard state, "don't show again" beyond `status: "done"|"skipped"`, or onboarding
  analytics.

---

## 11. Task breakdown and file-level touch points

The five sibling cards already map onto this spec. Each card's worker should treat the listed files
as the work surface and the acceptance bullets as its definition of done.

### T-A — t_18070570 Server: store, catalogue, resolver, admin API
New files:
* `packages/core/src/provider-catalogue.ts` — catalogue table, `modelForHarness`, `harnessesUnlockedBy`,
  `testProviderConnection`, `fetchProviderModels`, `redactSecretFromText`, `sanitiseProviderError`,
  `ProviderCatalogueError`.
* `packages/core/src/provider-credentials.ts` — `ProviderCredentialStore`, keyring/AES-256-GCM,
  `createProviderCredentialStore`, active-store accessors, `providerAuthEnv`,
  `withProviderCredentials` (SecretProvider decorator), `hasModelProviderCredential`.
* `packages/core/test/provider-credentials.test.ts` [T1], `provider-catalogue.test.ts` + dotenv parity
  [T4], `provider-resolution.test.ts` [T2], `provider-credentials-api.test.ts` [T3],
  `provider-harnesses.test.ts` (T5: unlock matrix vs `createHarnessesFromConfig()` adapters).
* `packages/core/test/model-access-stored-key.test.ts` [T7] (or extend `model-key.test.ts`).

Edited files:
* `packages/core/src/server.ts` — deps, routes (§5), health `providers`, `BASE_API_FEATURES`,
  `COMMON_WORKSPACE_SECRET_NAMES`.
* `packages/core/src/index.ts` — exports.
* `packages/core/src/harness-launch.ts` — `resolveEnvironmentAuth` default env, `resolveRunAgent`
  defaults + mock fallback.
* `packages/core/src/custom-harnesses.ts` — add `OPENROUTER_API_KEY` to OpenCode's
  `environmentAuthKeys`.
* `packages/core/src/cloud-agent-runner.ts`, `packages/core/src/coordinator-runner.ts` — plumb the
  store, overlay env, default/mock behavior, error-message tweak.
* `packages/core/src/runtime-config.ts` — `providers.credentialsFile`.
* `apps/cli/src/runtime.ts` — store creation, decorator inside `createSecretProvider`, LLM auto-detect
  overlay, `BootstrappedRuntime.providerCredentials`.
* `apps/cli/src/cli.ts` — pass the store into server deps and `CloudAgentRunEngine`.
* `docker-compose.yml`, `docker-compose.dind.yml`, `deploy/dokploy/docker-compose.azure-aca.yml`,
  `examples/runtime.docker-compose.yaml`, `examples/runtime.dokploy-azure-aca.yaml`, `.env.example`
  — default `DEEPFACTORY_HARNESS=auto`, `DEEPFACTORY_CREDENTIALS_KEY` passthrough, `providers.credentialsFile`.
* `packages/core/test/harness-launch.test.ts` — add stored-key cases; keep existing expectations.

### T-B — t_7e414d46 Providers page UI
* `apps/web/src/app/(control-plane)/settings/admin/providers/page.tsx` (new)
* `apps/web/src/features/admin/components/providers-view.tsx` (new)
* `apps/web/src/features/admin/components/provider-key-dialog.tsx` (new)
* `apps/web/src/lib/control-plane-routes.ts`, `apps/web/src/types/api.ts`, `apps/web/src/lib/api-client.ts`
* `apps/web/src/app/(control-plane)/_components/settings-nav.tsx`
* `apps/web/src/app/provider.tsx` (context: `providerDefaults`, `onboarding`, `refreshOnboarding`)
* `apps/web/src/lib/sample-data.ts` (`SAMPLE_PROVIDERS`)
* `apps/web/src/lib/agents.ts` (`planAgent` uses `health.providers.defaults`)
* `apps/web/e2e/providers.e2e.ts` (new) [U1]

### T-C — t_c554cfc4 Onboarding wizard + banner + mock fallback UX
* `apps/web/src/features/admin/components/provider-onboarding-wizard.tsx` (new)
* `apps/web/src/app/(control-plane)/onboarding/page.tsx` (new)
* `apps/web/src/app/(control-plane)/_components/control-plane-shell.tsx` (redirect, full-screen
  route, no-provider banner)
* `apps/web/src/app/provider.tsx` (fetch `getOnboarding()`, `refreshOnboarding` after auth and mutations)
* `apps/web/src/lib/control-plane-routes.ts` (`ONBOARDING_ROUTE`)
* `apps/web/src/lib/sample-data.ts` (`SAMPLE_ONBOARDING`)
* `apps/web/e2e/onboarding.e2e.ts` (new) [U2]
* Server-side rules it depends on (T-A): `/api/v1/onboarding`, mock fallback in `resolveRunAgent`
  and `resolveCoordinatorLlmClient`.

### T-D — t_c4bfb526 Tests
* Owner of [T1]-[T7], [U1], [U2] above and the log assertion (capture `console.*` during
  set/test/delete and assert the value is absent).
* Wire suites into existing commands: `bun test` picks up `packages/core/test/*.test.ts`;
  `bun run test:web` runs `apps/web/e2e/*.e2e.ts` — add the new e2e files; `bun run verify` unchanged.
* No network: every provider call mocked with `fetchImpl` (API tests) or `page.route` (e2e), pattern
  from `packages/core/test/fake-provider.ts` and `apps/web/e2e/scores.e2e.ts`.

### T-E — t_2ab26d95 Docs
* `apps/web/content/docs/(user-guide)/quickstart.mdx` — lead with Settings → Providers; env var as
  optional; compose `DEEPFACTORY_HARNESS` default is now `auto`.
* `apps/web/content/docs/(user-guide)/reference/environment-variables.mdx` — provider vars become
  optional fallbacks; precedence stored > env; `DEEPFACTORY_CREDENTIALS_KEY` row; `DEEPFACTORY_HARNESS`
  default row updated (`mock` no longer the Compose default); no-`llm`-block restart boundary.
* `apps/web/content/docs/(user-guide)/foundry-config/workers-and-harnesses.mdx` — credential
  resolution order and the unlock matrix (§2.2).
* `apps/web/content/docs/(user-guide)/foundry-config/providers.mdx` (new) + entry in that folder's
  `meta.json` — the providers page, onboarding, skip/banner, built-in model lists, rotation runbook.
* `apps/web/content/docs/(user-guide)/reference/rest-api.mdx` — the §5 routes, guards, status codes.
* `apps/web/content/docs/self-hosting/security-and-networking.mdx` — encryption envelope, key
  source, rotation, what is **not** encrypted (repo secrets), file paths/permissions; keep the
  existing repo-secrets section's wording truthful.
* `apps/web/content/docs/self-hosting/runtime-yaml.mdx` — `providers.credentialsFile`.
* `apps/web/content/docs/self-hosting/docker-compose.mdx` — `/data/provider-credentials.json`,
  `DEEPFACTORY_HARNESS=auto`, optional `DEEPFACTORY_CREDENTIALS_KEY`.
* `apps/web/content/docs/(user-guide)/foundry-config/studio-and-analytics.mdx` — one paragraph + the
  nav/route names (mapping for `apps/web/src/` changes).
* `README.md` quickstart env note (it currently says `DEEPFACTORY_HARNESS` defaults to `mock`).

### Suggested order
1. T-A core store + catalogue + tests [T1, T4, T5].
2. T-A resolver wiring + API + tests [T2, T3, T7] (mock fallback in `resolveRunAgent` included).
3. T-B page against the finished API, [U1].
4. T-C wizard + shell redirect/banner + mock-fallback verification, [U2].
5. T-D test consolidation and CI wiring; T-E docs in parallel from step 2 onward.

---

## 12. Risks the implementer should know

* **Global active store in tests.** `resolveEnvironmentAuth`'s default env and the mock fallback read
  the process-wide active store. Every test that sets it must reset it in `afterEach`
  (`setActiveProviderCredentialStore(undefined)`); bun test files share a process.
* **`environmentAuthKeys` is a closed allowlist.** A stored key that the chosen harness does not
  declare never reaches the sandbox — by design. The unlock matrix test is what keeps the UI honest.
* **Compose `DEEPFACTORY_HARNESS=auto`** changes first-boot behaviour for existing Compose users who
  rely on `mock` with keys present in `.env`: with keys present, runs now use the factory's harness
  instead of mock. Call this out in the docs card and in the PR description; it is the intended
  consequence of "a key added in the UI works".
* **Read-only `/factory`.** A default `.factory/…` path would be unwritable in Docker. The example
  runtime profiles must set `/data/…` or every save in Docker returns 500.
* **Redaction is allowlist-driven.** Stored values only become secret patterns once their env var name
  is in `COMMON_WORKSPACE_SECRET_NAMES` or a worker's `secrets:` list (§2.5 row 11).
