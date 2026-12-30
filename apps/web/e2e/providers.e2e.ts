import type { Route } from "@playwright/test";
import {
  expect,
  expectNoSidewaysScroll,
  openHomeDrawer,
  signIn,
  test,
  useSampleData,
  type Page,
} from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPERATOR_KEY } from "./servers";

/**
 * The providers page against a stubbed API: the real server's provider routes arrive with the
 * server-side work, so the browser talks to an in-memory stand-in with the same contract
 * (docs/specs/provider-credentials-and-onboarding.md §5). Nothing here calls a real provider.
 */

const BAD_KEY = "sk-deepseek-e2e-bad1";
const GOOD_KEY = "sk-deepseek-e2e-good-9f3c";

type Source = "stored" | "env" | "none";

interface FakeRow {
  id: string;
  label: string;
  kind: "model-provider" | "service";
  envVar: string;
  unlocks: string[];
  testable: boolean;
  hasModelCatalogue: boolean;
}

const CATALOGUE: FakeRow[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "model-provider",
    envVar: "ANTHROPIC_API_KEY",
    unlocks: ["claude-code", "opencode", "pi"],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "openai",
    label: "OpenAI",
    kind: "model-provider",
    envVar: "OPENAI_API_KEY",
    unlocks: ["codex", "opencode", "pi"],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "google",
    label: "Google Gemini",
    kind: "model-provider",
    envVar: "GEMINI_API_KEY",
    unlocks: ["gemini-cli", "opencode", "pi"],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "model-provider",
    envVar: "OPENROUTER_API_KEY",
    unlocks: ["opencode", "pi"],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "model-provider",
    envVar: "DEEPSEEK_API_KEY",
    unlocks: ["opencode", "pi"],
    testable: true,
    hasModelCatalogue: true,
  },
  {
    id: "github",
    label: "GitHub",
    kind: "service",
    envVar: "GITHUB_TOKEN",
    unlocks: [],
    testable: true,
    hasModelCatalogue: false,
  },
  {
    id: "npm",
    label: "npm registry",
    kind: "service",
    envVar: "NPM_READ_TOKEN",
    unlocks: [],
    testable: false,
    hasModelCatalogue: false,
  },
];

const HARNESSES = [
  { id: "claude-code", name: "Claude Code", providers: ["anthropic"], available: false },
  { id: "codex", name: "Codex", providers: ["openai"], available: false },
  { id: "gemini-cli", name: "Gemini CLI", providers: ["google"], available: false },
  {
    id: "opencode",
    name: "OpenCode",
    providers: ["anthropic", "openai", "google", "openrouter", "deepseek"],
    available: false,
  },
  {
    id: "pi",
    name: "Pi",
    providers: ["anthropic", "openai", "google", "openrouter", "deepseek"],
    available: false,
  },
  { id: "mock", name: "Practice agent", providers: [], available: true },
];

const BUILTIN_MODELS: Record<string, string[]> = {
  anthropic: ["claude-sonnet-4-6", "claude-opus-4-6"],
  openai: ["gpt-5.4", "gpt-5.5"],
  google: ["gemini-3.8-flash", "gemini-3.7-flash"],
  openrouter: ["deepseek/deepseek-v4.1-flash", "openai/gpt-5.4"],
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
};

interface Stored {
  value: string;
  maskLast4: string;
  status: "untested" | "ok" | "error";
  lastTestedAt: string | null;
  lastError: string | null;
  defaultModel: string | null;
  addedBy: string;
  addedAt: string;
}

interface Defaults {
  harness: string;
  provider: string | null;
  model: string | null;
}

/** The first-run state every page load asks for. Stubbed here because the server route lands with
 * the server-side work; without it the browser logs the 404 and the console-error guard fails. */
async function stubOnboarding(page: Page, overrides: Record<string, unknown> = {}) {
  await page.route("**/api/v1/onboarding", (route) =>
    route.fulfill({
      status: 200,
      json: {
        authEnabled: false,
        required: false,
        showBanner: false,
        canManage: true,
        status: "pending",
        step: null,
        hasStoredCredential: false,
        hasEnvCredential: false,
        configuredProviders: 0,
        ...overrides,
      },
    }),
  );
}

/** An in-memory stand-in for `/api/v1/providers*`, recording every response body it sends. */
function fakeProviderApi({ env = [] }: { env?: string[] } = {}) {
  const stored = new Map<string, Stored>();
  const fromEnv = new Set(env);
  let defaults: Defaults | null = null;
  const responseBodies: string[] = [];
  const now = () => new Date().toISOString();

  const sourceOf = (id: string): Source =>
    stored.has(id) ? "stored" : fromEnv.has(id) ? "env" : "none";

  const row = (entry: FakeRow) => {
    const record = stored.get(entry.id);
    return {
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      envVar: entry.envVar,
      source: sourceOf(entry.id),
      masked: record ? `••••${record.maskLast4}` : null,
      status: record ? record.status : null,
      lastTestedAt: record ? record.lastTestedAt : null,
      lastError: record ? record.lastError : null,
      addedBy: record ? record.addedBy : null,
      addedAt: record ? record.addedAt : null,
      defaultModel: record ? record.defaultModel : null,
      isDefault: defaults?.provider === entry.id,
      unlocks: entry.unlocks,
      testable: entry.testable,
      hasModelCatalogue: entry.hasModelCatalogue,
    };
  };

  const harnessList = () =>
    HARNESSES.map((harness) => ({
      ...harness,
      available:
        harness.providers.length === 0 ||
        harness.providers.some((provider) => sourceOf(provider) !== "none"),
    }));

  const defaultsPayload = () => {
    if (!defaults) return null;
    const composed =
      !defaults.provider || !defaults.model
        ? null
        : defaults.harness === "pi" || defaults.harness === "opencode"
          ? `${defaults.provider}/${defaults.model}`
          : defaults.model;
    return { ...defaults, modelString: composed };
  };

  const listPayload = () => ({
    providers: CATALOGUE.map(row),
    defaults: defaultsPayload(),
    harnesses: harnessList(),
  });

  const send = (route: Route, status: number, payload: unknown) => {
    responseBodies.push(JSON.stringify(payload));
    return route.fulfill({ status, json: payload });
  };

  const install = async (page: Page) => {
    await stubOnboarding(page);

    await page.route("**/api/v1/providers**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const segments = url.pathname.split("/").filter(Boolean).slice(3); // after /api/v1/providers
      const [first, second] = segments;
      const body = (() => {
        try {
          return request.postDataJSON() as Record<string, unknown>;
        } catch {
          return {};
        }
      })();

      // Collection: GET /api/v1/providers
      if (segments.length === 0) {
        if (method !== "GET") return send(route, 405, { error: `Method ${method} not allowed.` });
        return send(route, 200, listPayload());
      }

      // Literal /defaults must come before :id
      if (first === "defaults") {
        if (method === "GET") return send(route, 200, { defaults: defaultsPayload() });
        if (method !== "PUT") return send(route, 405, { error: `Method ${method} not allowed.` });
        const harness = body.harness as string | null | undefined;
        if (!harness) {
          defaults = null;
          return send(route, 200, { defaults: null });
        }
        const known = HARNESSES.find((h) => h.id === harness);
        if (!known) return send(route, 400, { error: `Unknown harness '${harness}'.` });
        if (harness === "mock") {
          defaults = { harness: "mock", provider: null, model: null };
          return send(route, 200, { defaults: defaultsPayload() });
        }
        const provider = body.provider as string | undefined;
        const entry = CATALOGUE.find((c) => c.id === provider);
        if (!entry) return send(route, 400, { error: `Unknown provider '${provider}'.` });
        if (sourceOf(entry.id) === "none") {
          return send(route, 400, { error: `'${entry.id}' has no credential, so ${harness} can't use it.` });
        }
        if (!entry.unlocks.includes(harness)) {
          return send(route, 400, { error: `'${entry.id}' doesn't unlock ${harness}.` });
        }
        const model = String(body.model ?? "");
        if (!model) return send(route, 400, { error: "Field 'model' is required." });
        defaults = { harness, provider: entry.id, model };
        return send(route, 200, { defaults: defaultsPayload() });
      }

      const entry = CATALOGUE.find((c) => c.id === first);
      if (!entry) return send(route, 404, { error: `Unknown provider '${first}'.` });

      // /:id/models
      if (second === "models") {
        if (!entry.hasModelCatalogue) {
          return send(route, 400, { error: `'${entry.id}' has no model catalogue.` });
        }
        return send(route, 200, {
          provider: entry.id,
          source: "builtin",
          fetchedAt: now(),
          fallbackReason: "No live catalogue in the test.",
          models: (BUILTIN_MODELS[entry.id] ?? []).map((id) => ({ id })),
        });
      }

      // /:id/test
      if (second === "test") {
        const record = stored.get(entry.id);
        if (!record && !fromEnv.has(entry.id)) {
          return send(route, 409, {
            error: `'${entry.id}' has no stored credential and ${entry.envVar} is not set.`,
          });
        }
        if (!entry.testable) return send(route, 400, { error: "npm tokens have no test endpoint." });
        const checkedAt = now();
        // An env-only key is never persisted: the row comes back with no status (§5.6).
        if (!record) {
          return send(route, 200, {
            ok: false,
            persisted: false,
            checkedAt,
            provider: row(entry),
            error: "Invalid API key (HTTP 401)",
          });
        }
        // A key whose last 4 characters are "bad1" is rejected by the provider, like a real 401.
        if (record.maskLast4 === "bad1") {
          record.status = "error";
          record.lastTestedAt = checkedAt;
          record.lastError = "Invalid API key (HTTP 401)";
          return send(route, 200, {
            ok: false,
            persisted: true,
            checkedAt,
            provider: row(entry),
            error: "Invalid API key (HTTP 401)",
          });
        }
        record.status = "ok";
        record.lastTestedAt = checkedAt;
        record.lastError = null;
        return send(route, 200, { ok: true, persisted: true, checkedAt, provider: row(entry) });
      }

      if (method === "PUT") {
        const value = typeof body.value === "string" ? body.value.trim() : "";
        if (!value) return send(route, 400, { error: "The API key can't be empty." });
        if (value.length < 8) return send(route, 400, { error: "The API key is too short." });
        const existing = stored.get(entry.id);
        stored.set(entry.id, {
          value,
          maskLast4: value.slice(-4),
          status: "untested",
          lastTestedAt: null,
          lastError: null,
          defaultModel: existing?.defaultModel ?? null,
          addedBy: existing?.addedBy ?? "ada",
          addedAt: existing?.addedAt ?? now(),
        });
        return send(route, 200, { provider: row(entry) });
      }

      if (method === "PATCH") {
        const record = stored.get(entry.id);
        const nextModel = body.defaultModel === null ? null : String(body.defaultModel);
        if (record) record.defaultModel = nextModel;
        if (defaults?.provider === entry.id) {
          defaults = nextModel ? { ...defaults, model: nextModel } : null;
        }
        return send(route, 200, { provider: row(entry) });
      }

      if (method === "DELETE") {
        const record = stored.get(entry.id);
        if (!record) return send(route, 404, { error: `No stored credential for '${entry.id}'.` });
        stored.delete(entry.id);
        if (defaults?.provider === entry.id) defaults = null;
        return send(route, 200, { ok: true, provider: row(entry) });
      }

      return send(route, 405, { error: `Method ${method} not allowed.` });
    });
  };

  return { install, stored, responseBodies };
}

test("admin adds a key, sees it masked, tests it, sets the default and removes it", async ({
  page,
  consoleErrors,
}) => {
  const api = fakeProviderApi();
  await api.install(page);

  await page.goto("/settings/admin/providers");
  await expect(page.getByRole("heading", { name: "Providers" })).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Empty state points at the setup wizard until a key exists.
  await expect(page.getByText("No provider keys yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Start the setup wizard" })).toHaveAttribute(
    "href",
    "/onboarding",
  );

  const row = page.locator('[data-slot=provider-row][data-provider=deepseek]');
  await expect(row).toBeVisible();
  await expect(row.getByText("Not configured")).toBeVisible();
  await expect(row.locator("[data-slot=unlock-chip]")).toHaveText(["OpenCode", "Pi"]);

  // A rejected save keeps the dialog open with the server's message under the input, and the
  // message never echoes the value.
  await row.getByRole("button", { name: "Add key" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add DeepSeek key" })).toBeVisible();
  await expect(dialog).toContainText("never shown again after you save");
  await dialog.getByLabel("DeepSeek API key").fill("abc12");
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The API key is too short.");
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText("abc12");
  // The 400 above is deliberate; the console guard should judge everything after it.
  consoleErrors.length = 0;

  // Add a key the provider will accept the shape of but reject on Test.
  await dialog.getByLabel("DeepSeek API key").fill(BAD_KEY);
  await dialog.getByRole("button", { name: "Save key" }).click();

  await expect(dialog).toBeHidden();
  await expect(row.getByText("••••bad1")).toBeVisible();
  await expect(row.locator("[data-slot=provider-status][data-status=untested]")).toContainText(
    "Not tested",
  );
  await expect(page.getByText("Saved DeepSeek key.")).toBeVisible();
  // The empty state is gone once a provider has a key.
  await expect(page.getByText("No provider keys yet")).toBeHidden();
  // The typed key is not kept anywhere in the page.
  expect(await page.content()).not.toContain(BAD_KEY);

  // Test it: the provider's real error text shows in the row.
  await row.getByRole("button", { name: "Test" }).click();
  await expect(row.locator("[data-slot=provider-status][data-status=error]")).toContainText("Error");
  await expect(row.getByText("Invalid API key (HTTP 401)")).toBeVisible();

  // Replace with a good key; a replace resets the status.
  await row.getByRole("button", { name: "Replace key" }).click();
  await expect(dialog.getByRole("heading", { name: "Replace DeepSeek key" })).toBeVisible();
  await expect(dialog).toContainText("Saving replaces the current key and resets its test status.");
  await dialog.getByLabel("DeepSeek API key").fill(GOOD_KEY);
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByText("••••9f3c")).toBeVisible();
  await expect(row.locator("[data-slot=provider-status][data-status=untested]")).toBeVisible();

  await row.getByRole("button", { name: "Test" }).click();
  await expect(row.locator("[data-slot=provider-status][data-status=ok]")).toContainText("Tested OK");
  await expect(row.locator("[data-slot=provider-error]")).toHaveCount(0);

  // Pick a default model for the provider from its catalogue dropdown.
  const modelSelect = row.getByRole("combobox", { name: "Default model for DeepSeek" });
  await expect(modelSelect.locator("option")).toHaveText([
    "Not set",
    "deepseek-flash",
    "deepseek-v4-pro",
  ]);
  await modelSelect.selectOption("deepseek-flash");
  await expect(modelSelect).toHaveValue("deepseek-flash");

  // Choose the harness + model new runs use, and check the preview composes it.
  await page.getByRole("combobox", { name: "Default harness" }).selectOption("pi");
  const providerSelect = page.getByRole("combobox", { name: "Default provider" });
  await expect(providerSelect.locator("option")).toHaveText([
    "Anthropic (no key)",
    "OpenAI (no key)",
    "Google Gemini (no key)",
    "OpenRouter (no key)",
    "DeepSeek",
  ]);
  await providerSelect.selectOption("deepseek");
  await page.getByRole("combobox", { name: "Default model", exact: true }).selectOption("deepseek-flash");
  await expect(page.locator("[data-slot=defaults-preview]")).toHaveText(
    "New runs will use Pi with deepseek/deepseek-flash.",
  );
  await page.getByRole("button", { name: "Save defaults" }).click();
  await expect(page.getByText("Saved run defaults.")).toBeVisible();
  await expect(row.locator("[data-slot=default-marker]")).toHaveText("Default");

  // Unavailable harnesses cannot be chosen.
  const harnessSelect = page.getByRole("combobox", { name: "Default harness" });
  await expect(harnessSelect.locator('option[value="claude-code"]')).toHaveAttribute("disabled", "");
  await expect(
    harnessSelect.locator('option[value="claude-code"]', { hasText: "(needs Anthropic)" }),
  ).toHaveCount(1);

  // Remove the key: confirm first, then the row falls back to "Not configured".
  await row.getByRole("button", { name: "Remove" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm.getByRole("heading", { name: "Remove DeepSeek key?" })).toBeVisible();
  await expect(confirm).toContainText("DEEPSEEK_API_KEY in the environment, if set, will be used instead.");
  await confirm.getByRole("button", { name: "Remove key" }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText("Removed DeepSeek key.")).toBeVisible();
  await expect(row.getByText("Not configured")).toBeVisible();
  await expect(row.getByRole("button", { name: "Add key" })).toBeVisible();
  await expect(page.getByText("No provider keys yet")).toBeVisible();

  // No response body and no part of the page carries the secret beyond its last 4 characters.
  for (const body of api.responseBodies) {
    expect(body).not.toContain(BAD_KEY.slice(0, -4));
    expect(body).not.toContain(GOOD_KEY.slice(0, -4));
  }
  const content = await page.content();
  expect(content).not.toContain(BAD_KEY.slice(0, -4));
  expect(content).not.toContain(GOOD_KEY.slice(0, -4));
});

test("the unlock chips come from the server's catalogue", async ({ page }) => {
  const api = fakeProviderApi();
  await api.install(page);
  await page.goto("/settings/admin/providers");

  const anthropic = page.locator('[data-slot=provider-row][data-provider=anthropic]');
  await expect(anthropic.locator("[data-slot=unlock-chip]")).toHaveText([
    "Claude Code",
    "OpenCode",
    "Pi",
  ]);
  // A chip for a provider without a key says what adding one would do.
  await expect(anthropic.locator("[data-slot=unlock-chip]").first()).toHaveAttribute(
    "title",
    "Add a key to unlock",
  );
  const github = page.locator('[data-slot=provider-row][data-provider=github]');
  await expect(github.locator("[data-slot=unlock-chip]")).toHaveCount(0);
  // npm has no test endpoint, so its Test button is disabled.
  const npm = page.locator('[data-slot=provider-row][data-provider=npm]');
  await expect(npm.getByRole("button", { name: "Test" })).toBeDisabled();
});

test("an env-only provider can be tested and its error shows without storing anything", async ({
  page,
}) => {
  const api = fakeProviderApi({ env: ["openai"] });
  await api.install(page);
  await page.goto("/settings/admin/providers");

  const openai = page.locator("[data-slot=provider-row][data-provider=openai]");
  await expect(openai.getByText("From environment")).toBeVisible();
  await expect(openai.locator("[data-slot=provider-status][data-status=none]")).toBeVisible();
  await expect(openai.locator("[data-slot=provider-error]")).toHaveCount(0);

  await openai.getByRole("button", { name: "Test" }).click();
  await expect(openai.locator("[data-slot=provider-status][data-status=error]")).toContainText(
    "Error",
  );
  await expect(openai.locator("[data-slot=provider-error]")).toHaveText("Invalid API key (HTTP 401)");
  // Nothing was stored: the key still comes from the environment and there is nothing to remove.
  await expect(openai.getByText("From environment")).toBeVisible();
  await expect(openai.getByRole("button", { name: "Remove" })).toHaveCount(0);
  expect(api.stored.size).toBe(0);
});

test("a failed provider list shows its error and Retry recovers", async ({
  page,
  consoleErrors,
}) => {
  const api = fakeProviderApi();
  await api.install(page);
  // The first list request fails like a server with an unreadable credential store; the retry
  // falls through to the working stand-in.
  await page.route(
    "**/api/v1/providers",
    (route) =>
      route.fulfill({
        status: 500,
        json: { error: "Couldn't read the credential store: EACCES" },
      }),
    { times: 1 },
  );

  await page.goto("/settings/admin/providers");
  await expect(page.getByText("Couldn't read the credential store: EACCES")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Providers" })).toBeVisible();
  await expect(page.locator("[data-slot=provider-row]")).toHaveCount(0);
  // The 500 above is deliberate; nothing else may log.
  consoleErrors.length = 0;

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("[data-slot=provider-row][data-provider=deepseek]")).toBeVisible();
  await expect(page.getByText("Couldn't read the credential store: EACCES")).toHaveCount(0);
  // The recovery is a clean load: no skeleton left over.
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
});

test.describe("sample data (no backend)", () => {
  test("renders the sample providers read-only", async ({ page }) => {
    await useSampleData(page);
    await page.goto("/settings/admin/providers");
    await expect(page.getByText("Sample Data Preview")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Providers" })).toBeVisible();
    await expectNoSidewaysScroll(page);

    // The two stored sample rows show their masked value, status and error text.
    const anthropic = page.locator("[data-slot=provider-row][data-provider=anthropic]");
    await expect(anthropic.getByText("••••7Qk2")).toBeVisible();
    await expect(anthropic.locator("[data-slot=provider-status][data-status=error]")).toContainText(
      "Error",
    );
    await expect(anthropic.getByText("Invalid API key (HTTP 401)")).toBeVisible();
    const deepseek = page.locator("[data-slot=provider-row][data-provider=deepseek]");
    await expect(deepseek.locator("[data-slot=default-marker]")).toHaveText("Default");
    await expect(deepseek.locator("[data-slot=provider-status][data-status=ok]")).toContainText(
      "Tested OK",
    );
    await expect(deepseek.getByText("deepseek-flash").first()).toBeVisible();

    // Nothing can be changed without a server: no key dialog, no test, no defaults form.
    await expect(anthropic.getByRole("button", { name: "Replace key" })).toBeDisabled();
    await expect(anthropic.getByRole("button", { name: "Test" })).toBeDisabled();
    await expect(anthropic.getByRole("button", { name: "Remove" })).toBeDisabled();
    await expect(deepseek.getByRole("combobox", { name: "Default model for DeepSeek" })).toBeDisabled();
    await expect(page.getByText("Sample data — defaults are read-only here.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save defaults" })).toHaveCount(0);
    await expect(page.getByText("No provider keys yet")).toHaveCount(0);
  });
});

test("removing a stored key falls back to the env var, and the confirm text names it", async ({ page }) => {
  // DeepSeek also exists in the environment: removing the stored key must restore that fallback.
  const api = fakeProviderApi({ env: ["deepseek"] });
  await api.install(page);
  await page.goto("/settings/admin/providers");

  const row = page.locator("[data-slot=provider-row][data-provider=deepseek]");
  await expect(row.getByText("From environment")).toBeVisible();

  await row.getByRole("button", { name: "Add key" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/DeepSeek API key/i).fill(GOOD_KEY);
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect(dialog).toBeHidden();
  await expect(row.locator("[data-slot=provider-key]")).toContainText("••••9f3c");
  await expect(row.getByText("From environment")).toHaveCount(0);

  await row.getByRole("button", { name: "Remove" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("DEEPSEEK_API_KEY in the environment, if set, will be used instead.");
  await confirm.getByRole("button", { name: "Remove key" }).click();
  await expect(confirm).toBeHidden();
  await expect(row.getByText("From environment")).toBeVisible();
  await expect(row.getByRole("button", { name: "Add key" })).toBeVisible();
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("admin reaches the Providers page from the Settings nav and sees the real list", async ({ page, isMobile }) => {
    // Pin the onboarding probe so the shell doesn't route this admin into the first-run wizard;
    // everything else (/api/v1/providers, auth) is the live server.
    await stubOnboarding(page, { authEnabled: true, canManage: true, required: false, showBanner: false });
    await signIn(page, ADMIN_KEY);
    if (isMobile) await openHomeDrawer(page);
    await page.getByRole("link", { name: "Account: ada" }).click();

    const nav = page.getByRole("navigation", { name: "Settings" });
    const providersLink = nav.getByRole("link", { name: "Providers" });
    await expect(providersLink).toBeVisible();
    await providersLink.click();

    await expect(page).toHaveURL(`${AUTH_URL}/settings/admin/providers`);
    await expect(page.getByRole("heading", { name: "Providers", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Admin access required" })).toHaveCount(0);
    // The live server's provider catalogue answers: all eight rows, none stored in this run.
    await expect(page.locator("[data-slot=provider-row]")).toHaveCount(8);
    const deepseek = page.locator("[data-slot=provider-row][data-provider=deepseek]");
    await expect(deepseek).toContainText("Not configured");
    await expectNoSidewaysScroll(page);
  });

  test("operator cannot see or manage provider keys", async ({ page, isMobile }) => {
    // The operator is not an admin, so the shell asks for the first-run state and gets "nothing to
    // do". Stubbed for the same reason as above: the real route ships with the server-side work.
    await stubOnboarding(page, {
      authEnabled: true,
      canManage: false,
      hasEnvCredential: true,
      configuredProviders: 1,
    });
    await signIn(page, OPERATOR_KEY);
    if (isMobile) await openHomeDrawer(page);
    await page.getByRole("link", { name: "Account: omar" }).click();
    const nav = page.getByRole("navigation", { name: "Settings" });
    await expect(nav.getByRole("link", { name: "Server factory" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Providers" })).toHaveCount(0);

    await page.goto("/settings/admin/providers");
    await expect(page.getByRole("heading", { name: "Admin access required" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Providers" })).toHaveCount(0);
    await expectNoSidewaysScroll(page);
  });
});
