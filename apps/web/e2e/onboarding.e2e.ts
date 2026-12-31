import { randomBytes } from "node:crypto";
import { expect, expectNoSidewaysScroll, type Page, test } from "./fixtures";
import { OPEN_URL } from "./servers";

/**
 * UI smoke tests for the first-run admin onboarding wizard (spec §7, [U2]).
 *
 * The wizard only appears when auth is on, the caller is an admin, and the server has neither a
 * stored nor an environment credential. `bun run test:web`'s shared servers always set
 * `NPM_READ_TOKEN` for the sample factory, so every credential/onboarding response here is a
 * stub installed with `page.route` over the live no-auth server — everything else (health, factory,
 * tasks, runs, the dashboard) is real. No test talks to a provider or needs a real API key.
 */

test.use({ baseURL: OPEN_URL });

type ProviderId = "anthropic" | "openai" | "google" | "openrouter" | "deepseek" | "github" | "npm";
type Role = "admin" | "operator" | "viewer";
type OnboardingState = "pending" | "in_progress" | "done" | "skipped";
type OnboardingStep = "add-key" | "choose-default" | "done" | null;

interface ProviderMeta {
  id: ProviderId;
  label: string;
  kind: "model-provider" | "service";
  envVar: string;
  unlocks: string[];
  testable: boolean;
  hasModelCatalogue: boolean;
}

const PROVIDERS: ProviderMeta[] = [
  { id: "anthropic", label: "Anthropic", kind: "model-provider", envVar: "ANTHROPIC_API_KEY", unlocks: ["claude-code", "opencode", "pi"], testable: true, hasModelCatalogue: true },
  { id: "openai", label: "OpenAI", kind: "model-provider", envVar: "OPENAI_API_KEY", unlocks: ["codex", "opencode", "pi"], testable: true, hasModelCatalogue: true },
  { id: "google", label: "Google Gemini", kind: "model-provider", envVar: "GEMINI_API_KEY", unlocks: ["gemini-cli", "opencode", "pi"], testable: true, hasModelCatalogue: true },
  { id: "openrouter", label: "OpenRouter", kind: "model-provider", envVar: "OPENROUTER_API_KEY", unlocks: ["opencode", "pi"], testable: true, hasModelCatalogue: true },
  { id: "deepseek", label: "DeepSeek", kind: "model-provider", envVar: "DEEPSEEK_API_KEY", unlocks: ["opencode", "pi"], testable: true, hasModelCatalogue: true },
  { id: "github", label: "GitHub", kind: "service", envVar: "GITHUB_TOKEN", unlocks: [], testable: true, hasModelCatalogue: false },
  { id: "npm", label: "npm", kind: "service", envVar: "NPM_READ_TOKEN", unlocks: [], testable: false, hasModelCatalogue: false },
];

const HARNESSES = [
  { id: "claude-code", name: "Claude Code", providers: ["anthropic"] },
  { id: "codex", name: "Codex", providers: ["openai"] },
  { id: "gemini-cli", name: "Gemini CLI", providers: ["google"] },
  { id: "opencode", name: "OpenCode", providers: ["anthropic", "openai", "google", "openrouter", "deepseek"] },
  { id: "pi", name: "Pi", providers: ["anthropic", "openai", "google", "openrouter", "deepseek"] },
  { id: "mock", name: "Practice agent", providers: [] },
];

const BUILTIN_MODELS: Record<string, Array<{ id: string; name?: string }>> = {
  anthropic: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }, { id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
  openai: [{ id: "gpt-5.4", name: "GPT-5.4" }, { id: "gpt-5.5", name: "GPT-5.5" }],
  google: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }, { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
  openrouter: [{ id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
  deepseek: [
    { id: "deepseek-flash", name: "DeepSeek Flash" },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  ],
};

interface StoredKey {
  masked: string;
  status: "untested" | "ok" | "error";
  lastError: string | null;
  lastTestedAt: string | null;
}

interface FakeBackendState {
  authEnabled: boolean;
  signedIn: boolean;
  role: Role;
  user: string;
  keys: Partial<Record<ProviderId, StoredKey>>;
  everConfigured: boolean;
  status: OnboardingState;
  step: OnboardingStep;
  defaults: { harness: string; provider: ProviderId | null; model: string | null } | null;
  testOutcome: "ok" | "error";
}

interface FakeBackend {
  state: FakeBackendState;
  /** Every JSON response body the stubs sent, for the "no secret leaks" assertions. */
  bodies: string[];
  /** "METHOD /path" for every request the stubs answered. */
  requests: string[];
}

function modelStringFor(provider: string, model: string, harness: string): string {
  return harness === "pi" || harness === "opencode" ? `${provider}/${model}` : model;
}

function rowFor(state: FakeBackendState, id: ProviderId) {
  const meta = PROVIDERS.find((p) => p.id === id)!;
  const stored = state.keys[id];
  const source = stored ? "stored" : "none";
  return {
    id: meta.id,
    label: meta.label,
    kind: meta.kind,
    envVar: meta.envVar,
    source,
    masked: stored ? stored.masked : null,
    status: stored ? stored.status : null,
    lastTestedAt: stored ? stored.lastTestedAt : null,
    lastError: stored ? stored.lastError : null,
    addedBy: stored ? state.user : null,
    addedAt: stored ? "2026-12-27T02:00:00.000Z" : null,
    defaultModel: state.defaults?.provider === id ? state.defaults.model : null,
    isDefault: state.defaults?.provider === id,
    unlocks: [...meta.unlocks],
    testable: meta.testable,
    hasModelCatalogue: meta.hasModelCatalogue,
  };
}

function defaultsPayload(state: FakeBackendState) {
  const defaults = state.defaults;
  if (!defaults) return null;
  return {
    harness: defaults.harness,
    provider: defaults.provider,
    model: defaults.model,
    modelString:
      defaults.harness === "mock" || !defaults.provider || !defaults.model
        ? null
        : modelStringFor(defaults.provider, defaults.model, defaults.harness),
  };
}

function listPayload(state: FakeBackendState) {
  return {
    providers: PROVIDERS.map((p) => rowFor(state, p.id)),
    defaults: defaultsPayload(state),
    harnesses: HARNESSES.map((h) => ({
      ...h,
      providers: [...h.providers],
      available:
        h.providers.length === 0 ||
        h.providers.some((p) => Boolean(state.keys[p as ProviderId])),
    })),
  };
}

function onboardingPayload(state: FakeBackendState) {
  const canManage = !state.authEnabled || state.role === "admin";
  const hasStoredCredential = Object.keys(state.keys).length > 0;
  const everConfigured = state.everConfigured || hasStoredCredential;
  const required =
    state.authEnabled &&
    canManage &&
    !hasStoredCredential &&
    !everConfigured &&
    state.status !== "done" &&
    state.status !== "skipped";
  const showBanner = canManage && !hasStoredCredential && !required;
  return {
    authEnabled: state.authEnabled,
    required,
    showBanner,
    canManage,
    status: state.status,
    step: state.step,
    hasStoredCredential,
    hasEnvCredential: false,
    configuredProviders: Object.keys(state.keys).length,
  };
}

/**
 * Answers `/api/auth/*`, `/api/v1/onboarding`, and `/api/v1/providers*` from an in-memory state
 * with the same rules as the real server; everything else falls through to the live test server.
 */
async function installFakeBackend(
  page: Page,
  overrides: Partial<FakeBackendState> = {},
): Promise<FakeBackend> {
  const state: FakeBackendState = {
    authEnabled: true,
    signedIn: true,
    role: "admin",
    user: "ada",
    keys: {},
    everConfigured: false,
    status: "pending",
    step: null,
    defaults: null,
    testOutcome: "ok",
    ...overrides,
  };
  const backend: FakeBackend = { state, bodies: [], requests: [] };

  const json = (route: Parameters<Parameters<Page["route"]>[1]>[0], body: unknown, status = 200) => {
    backend.bodies.push(JSON.stringify(body));
    return route.fulfill({ status, json: body });
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    const owns =
      path.startsWith("/api/auth/") ||
      path === "/api/v1/onboarding" ||
      path === "/api/v1/providers" ||
      path.startsWith("/api/v1/providers/");
    if (!owns) return route.fallback();
    backend.requests.push(`${method} ${path}`);

    if (path === "/api/auth/me" && method === "GET") {
      if (!state.authEnabled) {
        return json(route, { authenticated: false, user: null, role: null, authEnabled: false });
      }
      if (!state.signedIn) {
        return json(route, { authenticated: false, user: null, role: null, authEnabled: true });
      }
      return json(route, {
        authenticated: true,
        user: state.user,
        role: state.role,
        authEnabled: true,
      });
    }
    if (path === "/api/auth/sign-in/email" && method === "POST") {
      const body = request.postDataJSON() as { email?: string; password?: string };
      if (!state.authEnabled) {
        return json(route, { authenticated: false, user: null, role: null, authEnabled: false });
      }
      if (!body?.email?.trim() || !body?.password) {
        return json(route, { message: "Invalid email or password." }, 401);
      }
      state.signedIn = true;
      return json(route, {
        user: { id: "usr_fake", email: body.email, name: state.user, role: state.role },
      });
    }
    if (path === "/api/auth/sign-out" && method === "POST") {
      state.signedIn = false;
      return json(route, { success: true });
    }

    if (path === "/api/v1/onboarding") {
      if (method === "GET") return json(route, onboardingPayload(state));
      if (method === "PUT") {
        if (state.authEnabled && state.role !== "admin") {
          return json(route, { error: "Admin access required." }, 403);
        }
        const body = request.postDataJSON() as { status?: string; step?: string };
        if (body.status !== "in_progress" && body.status !== "done" && body.status !== "skipped") {
          return json(route, { error: "Field 'status' must be 'in_progress', 'done' or 'skipped'." }, 400);
        }
        if (body.status === "in_progress") {
          if (body.step !== "add-key" && body.step !== "choose-default") {
            return json(route, { error: "Field 'step' must be 'add-key' or 'choose-default' while in progress." }, 400);
          }
          state.status = "in_progress";
          state.step = body.step;
        } else if (body.status === "done") {
          if (body.step !== "done") {
            return json(route, { error: "Status 'done' requires step 'done'." }, 400);
          }
          state.status = "done";
          state.step = "done";
        } else {
          state.status = "skipped";
          state.step = null;
        }
        return json(route, onboardingPayload(state));
      }
    }

    if (path === "/api/v1/providers" && method === "GET") {
      return json(route, listPayload(state));
    }

    if (path === "/api/v1/providers/defaults") {
      if (method === "GET") return json(route, { defaults: defaultsPayload(state) });
      if (method === "PUT") {
        const body = request.postDataJSON() as { harness?: string | null; provider?: string; model?: string };
        if (body.harness === null) {
          state.defaults = null;
          return json(route, { defaults: null });
        }
        if (!HARNESSES.some((h) => h.id === body.harness)) {
          return json(route, { error: `Unknown harness '${body.harness ?? ""}'.` }, 400);
        }
        if (body.harness === "mock") {
          state.defaults = { harness: "mock", provider: null, model: null };
          return json(route, { defaults: defaultsPayload(state) });
        }
        const provider = body.provider as ProviderId | undefined;
        if (!provider || !PROVIDERS.some((p) => p.id === provider && p.kind === "model-provider")) {
          return json(route, { error: `Unknown provider '${provider ?? ""}'.` }, 400);
        }
        if (!state.keys[provider]) {
          return json(route, { error: `'${provider}' has no credential, so ${body.harness} can't use it.` }, 400);
        }
        if (!HARNESSES.find((h) => h.id === body.harness)!.providers.includes(provider)) {
          return json(route, { error: `'${provider}' doesn't unlock ${body.harness}.` }, 400);
        }
        if (!body.model) return json(route, { error: "Field 'model' is required." }, 400);
        state.defaults = { harness: body.harness!, provider, model: body.model };
        return json(route, { defaults: defaultsPayload(state) });
      }
    }

    const rest = path.startsWith("/api/v1/providers/")
      ? path.slice("/api/v1/providers/".length).split("/")
      : [];
    const [id, action] = rest as [ProviderId | undefined, string | undefined];
    const meta = PROVIDERS.find((p) => p.id === id);
    if (meta) {
      if (!action && method === "PUT") {
        const body = request.postDataJSON() as { value?: unknown };
        if (typeof body.value !== "string") {
          return json(route, { error: "Field 'value' is required and must be a string." }, 400);
        }
        if (body.value.trim().length < 8) {
          return json(route, { error: "The API key is too short." }, 400);
        }
        state.keys[meta.id] = {
          masked: `••••${body.value.slice(-4)}`,
          status: "untested",
          lastError: null,
          lastTestedAt: null,
        };
        state.everConfigured = true;
        return json(route, { provider: rowFor(state, meta.id) });
      }
      if (!action && method === "DELETE") {
        delete state.keys[meta.id];
        if (state.defaults?.provider === meta.id) state.defaults = null;
        return json(route, { ok: true, provider: rowFor(state, meta.id) });
      }
      if (action === "test" && method === "POST") {
        const stored = state.keys[meta.id];
        if (!stored) {
          return json(route, { error: `'${meta.id}' has no stored credential and ${meta.envVar} is not set.` }, 409);
        }
        const checkedAt = "2026-12-27T02:10:12.017Z";
        if (state.testOutcome === "ok") {
          stored.status = "ok";
          stored.lastError = null;
          stored.lastTestedAt = checkedAt;
          return json(route, {
            ok: true,
            persisted: true,
            checkedAt,
            provider: rowFor(state, meta.id),
          });
        }
        stored.status = "error";
        stored.lastError = "Invalid API key (HTTP 401)";
        stored.lastTestedAt = checkedAt;
        return json(route, {
          ok: false,
          persisted: true,
          checkedAt,
          provider: rowFor(state, meta.id),
          error: "Invalid API key (HTTP 401)",
        });
      }
      if (action === "models" && method === "GET") {
        const models = BUILTIN_MODELS[meta.id];
        if (!models) return json(route, { error: `'${meta.id}' has no model catalogue.` }, 400);
        return json(route, {
          provider: meta.id,
          source: "builtin",
          fetchedAt: "2026-12-27T02:12:00.000Z",
          models,
          fallbackReason: "No live catalogue in the test stub.",
        });
      }
    }

    return route.fallback();
  });

  return backend;
}

/** A random key-shaped value that cannot collide with framework chunk names in the HTML. */
function randomSecret(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const pick = (n: number) =>
    [...randomBytes(n)].map((b) => alphabet[b % alphabet.length]).join("");
  return `${pick(10)}~${pick(18)}~${pick(6)}`;
}
function expectNoSecret(value: string, secret: string) {
  expect(value).not.toContain(secret);
  for (let start = 0; start + 5 <= secret.length; start += 1) {
    expect(value, `leaked "${secret.slice(start, start + 5)}"`).not.toContain(
      secret.slice(start, start + 5),
    );
  }
}

test("fresh install: an admin signs in, adds and tests a key, picks defaults, and lands on the dashboard", async ({
  page,
}) => {
  const backend = await installFakeBackend(page, { signedIn: false });
  const secret = randomSecret();
  const mask = `••••${secret.slice(-4)}`;

  await page.goto("/");

  // Step 1 is the existing sign-in gate — not a forked auth flow.
  await expect(page.getByText("DeepFactory Control Plane")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toHaveCount(0);
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();

  await page.waitForURL(`${OPEN_URL}/onboarding`);
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toBeVisible();
  await expect(page.getByText("Signed in as ada.")).toBeVisible();
  await expect(page.getByText("Step 2 of 4")).toBeVisible();
  expect(backend.state.status).toBe("in_progress");
  expect(backend.state.step).toBe("add-key");

  // Step 2: pick a provider, save a write-only key.
  await page.getByLabel("Provider").selectOption("deepseek");
  await page.getByLabel("DeepSeek API key").fill(secret);
  await page.getByRole("button", { name: "Save key" }).click();

  const keyStatus = page.locator('[data-slot="provider-key-status"]');
  await expect(keyStatus).toContainText(mask);
  await expect(keyStatus).toContainText("Not tested");
  await expect(page.getByText("Saved DeepSeek key.")).toBeVisible();
  // The field is gone after saving; the key is never shown again.
  await expect(page.getByLabel("DeepSeek API key")).toHaveCount(0);
  expect(await page.content()).not.toContain(secret);

  // Optional test against the backend test endpoint.
  await page.getByRole("button", { name: "Test key" }).click();
  await expect(page.locator('[data-slot="key-test-result"]')).toContainText("Tested OK");
  await expect(keyStatus).toContainText("Tested OK");

  // Step 3: only what this key unlocks — Pi + DeepSeek + its model list.
  await page.getByRole("button", { name: "Next: choose a model" }).click();
  await expect(page.getByRole("heading", { name: "Choose your default model" })).toBeVisible();
  await expect(page.getByLabel("Default harness")).toHaveValue("pi");
  const harnessValues = await page
    .getByLabel("Default harness")
    .locator("option")
    .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
  expect(harnessValues.sort()).toEqual(["mock", "opencode", "pi"]);

  await expect(page.getByLabel("Default provider")).toHaveValue("deepseek");
  await expect(page.getByLabel("Model")).toHaveValue("deepseek-flash");
  const preview = page.locator('[data-slot="default-preview"]');
  await expect(preview).toContainText("New runs will use Pi with");
  await expect(preview).toContainText("deepseek/deepseek-flash");

  await page.getByRole("button", { name: "Save defaults" }).click();

  // Step 4: completion screen with masked key and composed model string.
  await expect(page.getByRole("heading", { name: "You're all set" })).toBeVisible();
  const configured = page.locator('[data-slot="configured-provider"]');
  await expect(configured).toContainText("DeepSeek");
  await expect(configured).toContainText(mask);
  await expect(page.getByText("deepseek/deepseek-flash", { exact: true })).toBeVisible();
  expect(backend.state.status).toBe("done");
  expect(backend.state.step).toBe("done");
  expect(backend.state.defaults).toEqual({
    harness: "pi",
    provider: "deepseek",
    model: "deepseek-flash",
  });

  await page.getByRole("link", { name: "Go to dashboard" }).click();
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page.locator('[data-slot="no-provider-banner"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  // No response body and no rendered HTML ever carried the key past its 4-char mask.
  expectNoSecret(backend.bodies.join("\n"), secret);
  expectNoSecret(await page.content(), secret);
});

test("a failed key test surfaces the provider's error text without leaking the key", async ({
  page,
}) => {
  const backend = await installFakeBackend(page, { testOutcome: "error" });
  const secret = randomSecret();
  const mask = `••••${secret.slice(-4)}`;

  await page.goto("/");
  await page.waitForURL(`${OPEN_URL}/onboarding`);
  await page.getByLabel("Provider").selectOption("openai");
  await page.getByLabel("OpenAI API key").fill(secret);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.locator('[data-slot="provider-key-status"]')).toContainText(mask);

  await page.getByRole("button", { name: "Test key" }).click();
  await expect(page.locator('[data-slot="key-test-result"]')).toContainText(
    "Invalid API key (HTTP 401)",
  );
  await expect(page.locator('[data-slot="provider-key-status"]')).toContainText("Error");

  // Skipping past the test still works: the model list comes from the backend catalogue.
  await page.getByRole("button", { name: "Next: choose a model" }).click();
  await expect(page.getByRole("heading", { name: "Choose your default model" })).toBeVisible();
  await expect(page.locator('[data-slot="untested-caption"]')).toContainText(
    "wasn't tested",
  );
  await expect(page.getByLabel("Default provider")).toHaveValue("openai");

  expectNoSecret(backend.bodies.join("\n"), secret);
  expectNoSecret(await page.content(), secret);
});

test("Configure later shows the persistent banner, its link opens Providers, and adding a key clears it", async ({
  page,
}) => {
  const backend = await installFakeBackend(page);
  const secret = randomSecret();
  const mask = `••••${secret.slice(-4)}`;

  await page.goto("/");
  await page.waitForURL(`${OPEN_URL}/onboarding`);
  await page.getByRole("button", { name: "Configure later" }).click();

  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  expect(backend.state.status).toBe("skipped");
  expect(backend.state.step).toBeNull();
  expect(backend.state.keys).toEqual({});

  const banner = page.locator('[data-slot="no-provider-banner"]');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("No model provider is configured.");
  await expect(banner).toContainText("Runs use the practice agent");
  // Persistent: no dismiss control.
  await expect(banner.getByRole("button")).toHaveCount(0);
  const link = banner.getByRole("link", { name: "Configure providers" });
  await expect(link).toHaveAttribute("href", "/settings/admin/providers");

  // The wizard is gone and comes back for nobody: returning to /onboarding redirects home.
  await page.goto("/onboarding");
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(banner).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(`${OPEN_URL}/settings/admin/providers`);
  await expect(page.getByRole("heading", { name: "Providers", exact: true })).toBeVisible();

  // Adding a key on the providers page makes the banner disappear without a reload.
  const row = page
    .locator('[data-slot="provider-row"]')
    .filter({ has: page.getByRole("heading", { name: "DeepSeek", exact: true }) });
  await row.getByRole("button", { name: "Add key" }).click();
  const dialog = page.locator('[data-slot="provider-key-dialog"]');
  await dialog.getByLabel(/DeepSeek API key/i).fill(secret);
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.locator('[data-slot="provider-key"]')).toContainText(mask);
  await expect(page.locator('[data-slot="no-provider-banner"]')).toHaveCount(0);

  expectNoSecret(backend.bodies.join("\n"), secret);
  expectNoSecret(await page.content(), secret);
});

test("abandoning at step 3 and signing in again resumes there with the stored provider masked", async ({
  page,
}) => {
  const backend = await installFakeBackend(page, {
    signedIn: false,
    status: "in_progress",
    step: "choose-default",
    everConfigured: true,
    keys: {
      deepseek: {
        masked: "••••9f3c",
        status: "ok",
        lastError: null,
        lastTestedAt: "2026-12-27T01:00:00.000Z",
      },
    },
  });

  await page.goto("/");
  await page.getByLabel("Email").fill("ada@example.com");
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${OPEN_URL}/onboarding`);

  await expect(page.getByRole("heading", { name: "Choose your default model" })).toBeVisible();
  await expect(page.getByText("Step 3 of 4")).toBeVisible();
  const providerSelect = page.getByLabel("Default provider");
  await expect(providerSelect).toHaveValue("deepseek");
  await expect(providerSelect.locator("option:checked")).toContainText("••••9f3c");
  await expect(page.getByLabel("Model")).toHaveValue("deepseek-flash");
  // Even a stored credential never shows the secret itself.
  expect(await page.content()).not.toContain("sk-");

  // Finishing resumes the flow: save defaults → done → dashboard.
  await page.getByRole("button", { name: "Save defaults" }).click();
  await expect(page.getByRole("heading", { name: "You're all set" })).toBeVisible();
  expect(backend.state.status).toBe("done");
  await page.getByRole("link", { name: "Go to dashboard" }).click();
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
});

test("step 3 offers only harnesses the stored keys unlock and providers that fit the harness", async ({
  page,
}) => {
  // Two stored model providers: Anthropic (claude-code, opencode, pi) and DeepSeek (opencode, pi).
  const backend = await installFakeBackend(page, {
    status: "in_progress",
    step: "choose-default",
    everConfigured: true,
    keys: {
      anthropic: { masked: "••••7Qk2", status: "ok", lastError: null, lastTestedAt: "2026-12-27T01:00:00.000Z" },
      deepseek: { masked: "••••9f3c", status: "ok", lastError: null, lastTestedAt: "2026-12-27T01:00:00.000Z" },
    },
  });

  await page.goto("/");
  await page.waitForURL(`${OPEN_URL}/onboarding`);
  await expect(page.getByRole("heading", { name: "Choose your default model" })).toBeVisible();

  const harness = page.getByLabel("Default harness");
  const provider = page.getByLabel("Default provider");

  // No codex (needs OpenAI) and no gemini-cli (needs Google): neither key is stored.
  await expect(harness.locator("option")).toHaveText([
    "Claude Code",
    "OpenCode",
    "Pi",
    "Practice agent (no key)",
  ]);

  // Claude Code only accepts Anthropic, and only the stored providers are offered.
  await harness.selectOption("claude-code");
  await expect(page.getByLabel("Model")).toHaveValue("claude-sonnet-4-6");
  await expect(provider.locator("option")).toHaveText(["Anthropic (••••7Qk2)"]);

  // OpenCode and Pi take both stored providers — not the three without a key.
  for (const id of ["opencode", "pi"]) {
    await harness.selectOption(id);
    await expect(provider.locator("option")).toHaveText([
      "Anthropic (••••7Qk2)",
      "DeepSeek (••••9f3c)",
    ]);
  }

  // The practice agent has no provider or model to pick.
  await harness.selectOption("mock");
  await expect(page.getByLabel("Default provider")).toHaveCount(0);
  await expect(page.getByLabel("Model")).toHaveCount(0);
  await expect(page.locator('[data-slot="default-preview"]')).toContainText(
    "New runs will use the practice agent (no model calls).",
  );

  // Back to Claude Code: the preview composes the model string its harness expects, and saving
  // sends exactly the harness + provider + model the selects show.
  await harness.selectOption("claude-code");
  await expect(page.getByLabel("Model")).toHaveValue("claude-sonnet-4-6");
  const preview = page.locator('[data-slot="default-preview"]');
  await expect(preview).toContainText("New runs will use Claude Code with");
  await expect(preview).toContainText("claude-sonnet-4-6");
  await page.getByRole("button", { name: "Save defaults" }).click();
  await expect(page.getByRole("heading", { name: "You're all set" })).toBeVisible();
  expect(backend.state.defaults).toEqual({
    harness: "claude-code",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
  });
  await expect(page.locator('[data-slot="configured-provider"]')).toHaveCount(2);
  await expectNoSidewaysScroll(page);

  expect(backend.requests).toContain("GET /api/v1/providers/anthropic/models");
  expect(backend.requests.filter((r) => r.includes("/models"))).not.toContain(
    "GET /api/v1/providers/openai/models",
  );
});

test("a non-admin is never routed into the wizard and never sees the banner", async ({ page }) => {
  const backend = await installFakeBackend(page, { role: "operator", user: "omar" });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.locator('[data-slot="no-provider-banner"]')).toHaveCount(0);

  await page.goto("/onboarding");
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Choose your default model" })).toHaveCount(0);

  // The wizard never even asked the admin-only endpoints.
  expect(backend.requests.some((r) => r.includes("/api/v1/providers"))).toBe(false);
  expect(backend.requests.some((r) => r.startsWith("PUT /api/v1/onboarding"))).toBe(false);
});

test("with sign-in off there is no wizard, only the banner linking to providers", async ({
  page,
}) => {
  await installFakeBackend(page, { authEnabled: false, signedIn: false });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  const banner = page.locator('[data-slot="no-provider-banner"]');
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link", { name: "Configure providers" })).toHaveAttribute(
    "href",
    "/settings/admin/providers",
  );

  await page.goto("/onboarding");
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toHaveCount(0);
});

test("once a credential exists neither the wizard nor the banner appears", async ({ page }) => {
  const backend = await installFakeBackend(page, {
    status: "done",
    step: "done",
    everConfigured: true,
    keys: {
      deepseek: {
        masked: "••••9f3c",
        status: "ok",
        lastError: null,
        lastTestedAt: "2026-12-27T01:00:00.000Z",
      },
    },
  });

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.locator('[data-slot="no-provider-banner"]')).toHaveCount(0);

  await page.goto("/onboarding");
  await expect(page).toHaveURL(`${OPEN_URL}/`);
  await expect(page.getByRole("heading", { name: "Add a provider API key" })).toHaveCount(0);
  expect(backend.requests.some((r) => r.includes("/api/v1/providers"))).toBe(false);
});
