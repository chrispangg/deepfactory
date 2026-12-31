import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  clearProviderModelsCache,
  createControlPlaneHandler,
  PROVIDER_IDS,
  ProviderCredentialStore,
  setActiveProviderCredentialStore,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  setActiveProviderCredentialStore(undefined);
  clearProviderModelsCache();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const SECRET = "dsk-admin-0123456789abcdef9f3c";
const ADMIN = { authorization: "Bearer sk-admin", "content-type": "application/json" };
const OPERATOR = { authorization: "Bearer sk-operator", "content-type": "application/json" };
const VIEWER = { authorization: "Bearer sk-viewer", "content-type": "application/json" };

const AUTH: ControlPlaneAuthConfig = { enabled: true };

function seedAuth(store: SqliteStateStore) {
  seedTestAccounts(store, [
    { name: "ada", role: "admin", key: "sk-admin" },
    { name: "omar", role: "member", key: "sk-operator" },
    { name: "vera", role: "viewer", key: "sk-viewer" },
  ]);
}

// The API payloads are plain JSON; tests read them as loose records.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function readJson(res: Response): Promise<Json> {
  return (await res.json()) as Json;
}

function createServer(
  opts: {
    auth?: ControlPlaneAuthConfig;
    env?: Record<string, string | undefined>;
    dotenvPath?: string;
    fetchImpl?: typeof fetch;
    withStore?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const factoryDir = join(dir, "factory");
  cpSync(SAMPLE_FACTORY, factoryDir, { recursive: true });
  const compiled = compileFactory(factoryDir);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  if ((opts.auth ?? AUTH).enabled !== false) seedAuth(stateStore);
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: opts.env ?? {} });
  const providerCredentials = new ProviderCredentialStore({
    filePath: join(dir, "provider-credentials.json"),
    env: opts.env ?? {},
    ...(opts.dotenvPath ? { dotenvPath: opts.dotenvPath } : {}),
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider(),
    harnesses: { mock: new MockHarnessAdapter() },
    secretProvider,
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    auth: opts.auth ?? AUTH,
    ...(opts.withStore === false ? {} : { providerCredentials }),
    ...(opts.fetchImpl ? { providerFetch: opts.fetchImpl } : {}),
  });
  return { dir, handler, providerCredentials };
}

type Handler = (req: Request) => Promise<Response>;

function request(
  handler: Handler,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  const headers = opts.headers ?? ADMIN;
  return handler(
    new Request(`http://localhost${path}`, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    }),
  );
}

describe("RBAC on every provider and onboarding route", () => {
  const routes: Array<{ method: string; path: string; body?: unknown }> = [
    { method: "GET", path: "/api/v1/providers" },
    { method: "POST", path: "/api/v1/providers/rotate" },
    { method: "PUT", path: "/api/v1/providers/rotate" },
    { method: "GET", path: "/api/v1/providers/defaults" },
    { method: "PUT", path: "/api/v1/providers/defaults", body: { harness: "mock" } },
    { method: "PUT", path: "/api/v1/providers/deepseek", body: { value: SECRET } },
    { method: "PATCH", path: "/api/v1/providers/deepseek", body: { defaultModel: null } },
    { method: "DELETE", path: "/api/v1/providers/deepseek" },
    { method: "POST", path: "/api/v1/providers/deepseek/test" },
    { method: "GET", path: "/api/v1/providers/deepseek/models" },
    { method: "PUT", path: "/api/v1/onboarding", body: { status: "skipped" } },
  ];

  test("anonymous gets 401 and operator/viewer get 403 on every admin route", async () => {
    const { handler } = createServer();
    for (const route of routes) {
      const anon = await request(handler, route.path, {
        method: route.method,
        headers: { "content-type": "application/json" },
        ...(route.body === undefined ? {} : { body: route.body }),
      });
      expect(anon.status, `${route.method} ${route.path} anon`).toBe(401);
      for (const headers of [OPERATOR, VIEWER]) {
        const res = await request(handler, route.path, {
          method: route.method,
          headers,
          ...(route.body === undefined ? {} : { body: route.body }),
        });
        expect(res.status, `${route.method} ${route.path} ${headers.authorization}`).toBe(403);
        expect(await res.text()).not.toContain(SECRET);
      }
    }
  });

  test("GET /api/v1/onboarding is readable by any signed-in role but says they cannot manage", async () => {
    const { handler } = createServer();
    for (const headers of [OPERATOR, VIEWER]) {
      const res = await request(handler, "/api/v1/onboarding", { headers });
      expect(res.status).toBe(200);
      expect(await readJson(res)).toMatchObject({ canManage: false, required: false, showBanner: false });
    }
    const asAdmin = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(asAdmin).toMatchObject({ canManage: true, required: true, status: "pending", step: null });
  });
});

describe("GET /api/v1/providers", () => {
  test("lists all seven providers with masked metadata only", async () => {
    const { handler, providerCredentials } = createServer();
    providerCredentials.set("deepseek", SECRET, "ada");

    const res = await request(handler, "/api/v1/providers");
    expect(res.status).toBe(200);
    const text = await res.text();
    const payload = JSON.parse(text) as Json;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("ciphertext");
    expect(text).not.toContain("v1.k");

    expect(payload.providers.map((row: { id: string }) => row.id)).toEqual([...PROVIDER_IDS]);
    const deepseek = payload.providers.find((row: { id: string }) => row.id === "deepseek");
    expect(Object.keys(deepseek).sort()).toEqual(
      [
        "addedAt",
        "addedBy",
        "defaultModel",
        "envVar",
        "hasModelCatalogue",
        "id",
        "isDefault",
        "kind",
        "label",
        "lastError",
        "lastTestedAt",
        "masked",
        "source",
        "status",
        "testable",
        "unlocks",
      ].sort(),
    );
    expect(deepseek).toMatchObject({
      id: "deepseek",
      envVar: "DEEPSEEK_API_KEY",
      source: "stored",
      masked: "••••9f3c",
      status: "untested",
      addedBy: "ada",
      isDefault: false,
      unlocks: ["opencode", "pi"],
      testable: true,
      hasModelCatalogue: true,
    });
    for (let start = 0; start + 5 <= SECRET.length; start++) {
      expect(text).not.toContain(SECRET.slice(start, start + 5));
    }
    for (const row of payload.providers.filter((row: { id: string }) => row.id !== "deepseek")) {
      expect(row).toMatchObject({ source: "none", masked: null, status: null, addedAt: null, addedBy: null });
    }
    expect(payload.defaults).toBeNull();
    expect(payload.harnesses).toHaveLength(6);
    expect(payload.harnesses.find((harness: { id: string }) => harness.id === "pi")).toMatchObject({
      available: true,
    });
    expect(payload.harnesses.find((harness: { id: string }) => harness.id === "claude-code")).toMatchObject({
      available: false,
    });
  });

  test("an env-only provider reports source env and no mask or status", async () => {
    const { handler } = createServer({ env: { OPENAI_API_KEY: "sk-env-only-0123456789" } });
    const payload = await readJson(await request(handler, "/api/v1/providers"));
    const openai = payload.providers.find((row: { id: string }) => row.id === "openai");
    expect(openai).toMatchObject({
      source: "env",
      masked: null,
      status: null,
      lastTestedAt: null,
      lastError: null,
      addedBy: null,
      addedAt: null,
    });
    expect(payload.harnesses.find((harness: { id: string }) => harness.id === "codex")).toMatchObject({
      available: true,
    });
  });

  test("an undecryptable record still reports status error with the reason", async () => {
    const { handler, dir } = createServer();
    const store = new ProviderCredentialStore({ filePath: join(dir, "provider-credentials.json"), env: {} });
    store.set("deepseek", SECRET, "ada");
    rmSync(join(dir, "provider-credentials.key"));
    const payload = await readJson(await request(handler, "/api/v1/providers"));
    const deepseek = payload.providers.find((row: { id: string }) => row.id === "deepseek");
    expect(deepseek.status).toBe("error");
    expect(deepseek.lastError).toContain("could not be decrypted");
    // And onboarding treats it as not stored.
    const onboarding = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(onboarding.hasStoredCredential).toBe(false);
  });
});

describe("PUT / PATCH / DELETE /api/v1/providers/:id", () => {
  test("saves a key, masks it, replaces it, and never returns it", async () => {
    const { handler } = createServer();
    const put = await request(handler, "/api/v1/providers/deepseek", {
      method: "PUT",
      body: { value: SECRET },
    });
    expect(put.status).toBe(200);
    const putText = await put.text();
    expect(putText).not.toContain(SECRET);
    expect((JSON.parse(putText) as Json).provider).toMatchObject({
      source: "stored",
      masked: "••••9f3c",
      status: "untested",
      addedBy: "ada",
    });

    const replace = await request(handler, "/api/v1/providers/deepseek", {
      method: "PUT",
      body: { value: "dsk-replacement-key-0000aaaa" },
    });
    const replaceText = await replace.text();
    expect(replaceText).not.toContain("dsk-replacement-key-0000aaaa");
    expect((JSON.parse(replaceText) as Json).provider).toMatchObject({ masked: "••••aaaa", status: "untested" });

    const list = await readJson(await request(handler, "/api/v1/providers"));
    expect(list.providers.find((row: { id: string }) => row.id === "deepseek")).toMatchObject({ masked: "••••aaaa" });
    expect(JSON.stringify(list)).not.toContain("dsk-replacement-key-0000aaaa");
  });

  test("validation, unknown ids, wrong methods and oversized bodies are rejected with the documented errors", async () => {
    const { handler } = createServer();
    const cases: Array<[unknown, string]> = [
      [{ value: 42 }, "Field 'value' is required and must be a string."],
      [{}, "Field 'value' is required and must be a string."],
      [{ value: "  " }, "The API key can't be empty."],
      [{ value: "t1ny!" }, "The API key is too short."],
      [{ value: "x".repeat(4097) }, "The API key is too long."],
      [{ value: "dsk-bad\nvalue-0123456789" }, "The API key contains characters that aren't allowed."],
    ];
    for (const [body, message] of cases) {
      const res = await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text) as Json).toEqual({ error: message });
      const value = (body as { value?: unknown }).value;
      if (typeof value === "string" && value.trim()) expect(text).not.toContain(value.trim());
    }

    const unknown = await request(handler, "/api/v1/providers/nope", { method: "PUT", body: { value: SECRET } });
    expect(unknown.status).toBe(404);
    expect(await readJson(unknown)).toEqual({ error: "Unknown provider 'nope'." });

    const wrongMethod = await request(handler, "/api/v1/providers", { method: "POST", body: {} });
    expect(wrongMethod.status).toBe(405);
    expect(await readJson(wrongMethod)).toEqual({ error: "Method POST not allowed." });

    const tooLarge = await request(handler, "/api/v1/providers/deepseek", {
      method: "PUT",
      body: { value: "x".repeat(9000) },
    });
    expect(tooLarge.status).toBe(413);
    expect(await readJson(tooLarge)).toEqual({ error: "Request body is too large." });

    const invalidJson = await handler(
      new Request("http://localhost/api/v1/providers/deepseek", {
        method: "PUT",
        headers: ADMIN,
        body: "{ not json",
      }),
    );
    expect(invalidJson.status).toBe(400);
    expect(await readJson(invalidJson)).toEqual({ error: "Invalid JSON body." });
  });

  test("PATCH sets and clears defaultModel, and keeps the global default's model in step", async () => {
    const { handler } = createServer();
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });

    const invalid = await request(handler, "/api/v1/providers/deepseek", {
      method: "PATCH",
      body: { defaultModel: "not a model id!" },
    });
    expect(invalid.status).toBe(400);
    expect(await readJson(invalid)).toEqual({
      error:
        "Field 'defaultModel' must be null or a model id (letters, digits, . _ : / ~ @ -, up to 200 characters).",
    });

    const set = await request(handler, "/api/v1/providers/deepseek", {
      method: "PATCH",
      body: { defaultModel: "deepseek-flash" },
    });
    expect(set.status).toBe(200);
    expect((await readJson(set)).provider.defaultModel).toBe("deepseek-flash");

    await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
    });
    const patched = await request(handler, "/api/v1/providers/deepseek", {
      method: "PATCH",
      body: { defaultModel: "deepseek-v4-pro" },
    });
    expect((await readJson(patched)).provider.defaultModel).toBe("deepseek-v4-pro");
    const defaults = await readJson(await request(handler, "/api/v1/providers/defaults"));
    expect(defaults.defaults).toEqual({
      harness: "pi",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      modelString: "deepseek/deepseek-v4-pro",
    });

    // Clearing the default model clears the default that named it.
    await request(handler, "/api/v1/providers/deepseek", { method: "PATCH", body: { defaultModel: null } });
    expect((await readJson(await request(handler, "/api/v1/providers/defaults"))).defaults).toBeNull();
  });

  test("DELETE returns the post-removal row, 404s the second time, and clears defaults", async () => {
    const { handler } = createServer({ env: { DEEPSEEK_API_KEY: "env-deepseek-0123456789" } });
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
    });

    const removed = await request(handler, "/api/v1/providers/deepseek", { method: "DELETE" });
    expect(removed.status).toBe(200);
    const payload = await readJson(removed);
    expect(payload.ok).toBe(true);
    expect(payload.provider).toMatchObject({ source: "env", masked: null });
    expect((await readJson(await request(handler, "/api/v1/providers/defaults"))).defaults).toBeNull();

    const second = await request(handler, "/api/v1/providers/deepseek", { method: "DELETE" });
    expect(second.status).toBe(404);
    expect(await readJson(second)).toEqual({
      error: "No stored credential for 'deepseek'. DEEPSEEK_API_KEY is set in the environment.",
    });

    const none = await request(handler, "/api/v1/providers/openai", { method: "DELETE" });
    expect(none.status).toBe(404);
    expect(await readJson(none)).toEqual({ error: "No stored credential for 'openai'." });
  });
});

describe("POST /api/v1/providers/:id/test", () => {
  test("a good key is persisted as ok; a rejected key persists the sanitised error", async () => {
    let status = 200;
    let body: unknown = { data: [] };
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    const { handler, providerCredentials } = createServer({ fetchImpl });
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });

    const ok = await request(handler, "/api/v1/providers/deepseek/test", { method: "POST" });
    expect(ok.status).toBe(200);
    expect(await readJson(ok)).toMatchObject({ ok: true, persisted: true, provider: { status: "ok", lastError: null } });
    expect(providerCredentials.get("deepseek")!.status).toBe("ok");

    status = 401;
    body = { error: { message: `Incorrect API key provided: ${SECRET}` } };
    const bad = await request(handler, "/api/v1/providers/deepseek/test", { method: "POST" });
    expect(bad.status).toBe(200);
    const text = await bad.text();
    expect(text).not.toContain(SECRET);
    const payload = JSON.parse(text) as Json;
    expect(payload).toMatchObject({ ok: false, persisted: true });
    expect(payload.error).toContain("[REDACTED]");
    expect(payload.error).toContain("(HTTP 401)");
    expect(payload.provider).toMatchObject({ status: "error" });
    expect(payload.provider.lastError).toBe(payload.error);
    expect(providerCredentials.get("deepseek")!.status).toBe("error");
  });

  test("a timeout surfaces the timeout message and persists the error without the key", async () => {
    const fetchImpl = (async () => {
      throw Object.assign(new Error(`aborted while sending ${SECRET}`), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    const { handler, providerCredentials } = createServer({ fetchImpl });
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });

    const res = await request(handler, "/api/v1/providers/deepseek/test", { method: "POST" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    const payload = JSON.parse(text) as Json;
    expect(payload).toMatchObject({ ok: false, persisted: true });
    expect(payload.error).toBe("Timed out after 10 s contacting api.deepseek.com.");
    expect(payload.provider).toMatchObject({
      status: "error",
      lastError: "Timed out after 10 s contacting api.deepseek.com.",
    });
    expect(providerCredentials.get("deepseek")!.status).toBe("error");
  });

  test("no credential gives 409, npm gives 400, and an env-only key is tested without being persisted", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const { handler, providerCredentials } = createServer({
      fetchImpl,
      env: { OPENAI_API_KEY: "sk-env-only-0123456789" },
    });
    const missing = await request(handler, "/api/v1/providers/deepseek/test", { method: "POST" });
    expect(missing.status).toBe(409);
    expect(await readJson(missing)).toEqual({
      error: "'deepseek' has no stored credential and DEEPSEEK_API_KEY is not set.",
    });

    const npm = await request(handler, "/api/v1/providers/npm/test", { method: "POST" });
    expect(npm.status).toBe(400);
    expect(await readJson(npm)).toEqual({ error: "npm tokens have no test endpoint." });

    const envOnly = await request(handler, "/api/v1/providers/openai/test", { method: "POST" });
    expect(envOnly.status).toBe(200);
    const payload = await readJson(envOnly);
    expect(payload).toMatchObject({ ok: true, persisted: false });
    expect(payload.provider.status).toBeNull();
    expect(providerCredentials.get("openai")).toBeUndefined();
  });
});

describe("GET /api/v1/providers/:id/models", () => {
  test("returns live bare ids, falls back to the built-in list without a credential or on error", async () => {
    let fail = false;
    const fetchImpl = (async () => {
      if (fail) return new Response("nope", { status: 500 });
      return new Response(
        JSON.stringify({ data: [{ id: "deepseek-flash", name: "DeepSeek Flash" }, { id: "deepseek-v4-pro" }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const { handler } = createServer({ fetchImpl });

    // No credential yet → built-in list with the reason.
    const builtin = await readJson(await request(handler, "/api/v1/providers/deepseek/models"));
    expect(builtin).toMatchObject({
      provider: "deepseek",
      source: "builtin",
      fallbackReason: "No credential is configured for 'deepseek'.",
    });
    expect(builtin.models.map((model: { id: string }) => model.id)).toEqual([
      "deepseek-flash",
      "deepseek-v4-flash",
      "deepseek-v4-pro",
    ]);

    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    const live = await readJson(await request(handler, "/api/v1/providers/deepseek/models"));
    expect(live.source).toBe("live");
    expect(live.models).toEqual([
      { id: "deepseek-flash", name: "DeepSeek Flash" },
      { id: "deepseek-v4-pro" },
    ]);

    fail = true;
    const refreshed = await readJson(await request(handler, "/api/v1/providers/deepseek/models?refresh=1"));
    expect(refreshed).toMatchObject({ source: "builtin", fallbackReason: "HTTP 500 from the provider." });

    for (const id of ["github", "npm"]) {
      const noCatalogue = await request(handler, `/api/v1/providers/${id}/models`);
      expect(noCatalogue.status).toBe(400);
      expect(await readJson(noCatalogue)).toEqual({ error: `'${id}' has no model catalogue.` });
    }
  });
});

describe("GET/PUT /api/v1/providers/defaults and rotate", () => {
  test("defaults validate every rule and return the composed model string", async () => {
    const { handler } = createServer();
    expect((await readJson(await request(handler, "/api/v1/providers/defaults"))).defaults).toBeNull();

    const cases: Array<[unknown, string]> = [
      [{ harness: "nope" }, "Unknown harness 'nope'."],
      [{ harness: "mock", provider: "deepseek" }, "The practice agent has no provider or model."],
      [{ harness: "pi", provider: "nope", model: "m" }, "Unknown provider 'nope'."],
      [
        { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
        "'deepseek' has no credential, so pi can't use it.",
      ],
    ];
    for (const [body, message] of cases) {
      const res = await request(handler, "/api/v1/providers/defaults", { method: "PUT", body });
      expect(res.status).toBe(400);
      expect(await readJson(res)).toEqual({ error: message });
    }

    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    const mismatch = await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "claude-code", provider: "deepseek", model: "deepseek-flash" },
    });
    expect(mismatch.status).toBe(400);
    expect(await readJson(mismatch)).toEqual({ error: "'deepseek' doesn't unlock claude-code." });

    const missingModel = await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek" },
    });
    expect(await readJson(missingModel)).toEqual({ error: "Field 'model' is required." });

    const saved = await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
    });
    expect(saved.status).toBe(200);
    expect((await readJson(saved)).defaults).toEqual({
      harness: "pi",
      provider: "deepseek",
      model: "deepseek-flash",
      modelString: "deepseek/deepseek-flash",
    });

    const mock = await request(handler, "/api/v1/providers/defaults", { method: "PUT", body: { harness: "mock" } });
    expect((await readJson(mock)).defaults).toEqual({
      harness: "mock",
      provider: null,
      model: null,
      modelString: null,
    });

    const cleared = await request(handler, "/api/v1/providers/defaults", { method: "PUT", body: { harness: null } });
    expect((await readJson(cleared)).defaults).toBeNull();
  });

  test("rotate re-encrypts records under an old key and reports the active kid", async () => {
    const { handler, providerCredentials, dir } = createServer();
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });

    const first = await request(handler, "/api/v1/providers/rotate", { method: "POST" });
    expect(first.status).toBe(200);
    const firstPayload = await readJson(first);
    expect(firstPayload.rotated).toBe(0);
    expect(firstPayload.activeKid).toBe(providerCredentials.activeKid());

    // Simulate an operator adding a new active key to the key file.
    const keyFile = join(dir, "provider-credentials.key");
    const existing = JSON.parse(readFileSync(keyFile, "utf8")) as { active: string; keys: Record<string, string> };
    const nextKey = randomBytes(32);
    const nextKid = `k${createHash("sha256").update(nextKey).digest("hex").slice(0, 8)}`;
    writeFileSync(
      keyFile,
      JSON.stringify({ active: nextKid, keys: { ...existing.keys, [nextKid]: nextKey.toString("base64") } }),
    );

    const rotated = await request(handler, "/api/v1/providers/rotate", { method: "POST" });
    expect(await readJson(rotated)).toEqual({ ok: true, rotated: 1, activeKid: nextKid });
    const again = await request(handler, "/api/v1/providers/rotate", { method: "POST" });
    expect(await readJson(again)).toEqual({ ok: true, rotated: 0, activeKid: nextKid });
    // PUT is accepted as well (the route table lists it); a wrong verb is still a 405.
    const viaPut = await request(handler, "/api/v1/providers/rotate", { method: "PUT" });
    expect(viaPut.status).toBe(200);
    expect(await readJson(viaPut)).toEqual({ ok: true, rotated: 0, activeKid: nextKid });
    const wrongVerb = await request(handler, "/api/v1/providers/rotate", { method: "DELETE" });
    expect(wrongVerb.status).toBe(405);
    expect(await readJson(wrongVerb)).toEqual({ error: "Method DELETE not allowed." });
  });
});

describe("health, version, onboarding, and logs", () => {
  test("/api/health reports the provider count and defaults only when the store is wired", async () => {
    const { handler } = createServer({ env: { OPENAI_API_KEY: "sk-env-only-0123456789" } });
    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    await request(handler, "/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
    });
    const health = await readJson(await request(handler, "/api/health"));
    expect(health.providers).toEqual({
      configured: 2,
      defaults: {
        harness: "pi",
        provider: "deepseek",
        model: "deepseek-flash",
        modelString: "deepseek/deepseek-flash",
      },
    });
    expect(JSON.stringify(health)).not.toContain(SECRET);

    const { handler: bare } = createServer({ withStore: false });
    const bareHealth = await readJson(await request(bare, "/api/health"));
    expect(bareHealth.providers).toBeUndefined();

    const version = await readJson(await request(handler, "/api/version"));
    expect(version.features).toContain("provider-credentials");
  });

  test("onboarding follows the required / banner rules through skip, add and delete", async () => {
    const { handler } = createServer();
    const fresh = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(fresh).toMatchObject({
      authEnabled: true,
      required: true,
      showBanner: false,
      canManage: true,
      status: "pending",
      step: null,
      hasStoredCredential: false,
      hasEnvCredential: false,
      configuredProviders: 0,
    });

    const badStatus = await request(handler, "/api/v1/onboarding", { method: "PUT", body: { status: "nope" } });
    expect(await readJson(badStatus)).toEqual({ error: "Field 'status' must be 'in_progress', 'done' or 'skipped'." });
    const badStep = await request(handler, "/api/v1/onboarding", {
      method: "PUT",
      body: { status: "in_progress", step: "done" },
    });
    expect(await readJson(badStep)).toEqual({
      error: "Field 'step' must be 'add-key' or 'choose-default' while in progress.",
    });
    const doneNoStep = await request(handler, "/api/v1/onboarding", { method: "PUT", body: { status: "done" } });
    expect(await readJson(doneNoStep)).toEqual({ error: "Status 'done' requires step 'done'." });

    const inProgress = await request(handler, "/api/v1/onboarding", {
      method: "PUT",
      body: { status: "in_progress", step: "add-key" },
    });
    expect(await readJson(inProgress)).toMatchObject({ status: "in_progress", step: "add-key", required: true });

    const skipped = await request(handler, "/api/v1/onboarding", { method: "PUT", body: { status: "skipped" } });
    expect(await readJson(skipped)).toMatchObject({ status: "skipped", step: null, required: false, showBanner: true });

    await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    const afterKey = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(afterKey).toMatchObject({
      hasStoredCredential: true,
      showBanner: false,
      required: false,
      configuredProviders: 1,
    });

    await request(handler, "/api/v1/providers/deepseek", { method: "DELETE" });
    const afterDelete = await readJson(await request(handler, "/api/v1/onboarding"));
    // everConfigured is true, so the wizard never comes back; the banner does.
    expect(afterDelete).toMatchObject({ required: false, showBanner: true, hasStoredCredential: false });
  });

  test("onboarding PUT round-trips in_progress add-key -> choose-default -> done", async () => {
    const { handler } = createServer();
    const write = (body: unknown) => request(handler, "/api/v1/onboarding", { method: "PUT", body });

    expect(await readJson(await write({ status: "in_progress", step: "add-key" }))).toMatchObject({
      status: "in_progress",
      step: "add-key",
      required: true,
    });
    expect(await readJson(await write({ status: "in_progress", step: "choose-default" }))).toMatchObject({
      status: "in_progress",
      step: "choose-default",
      required: true,
    });
    const done = await readJson(await write({ status: "done", step: "done" }));
    expect(done).toMatchObject({ status: "done", step: "done", required: false, canManage: true });
    expect(await readJson(await request(handler, "/api/v1/onboarding"))).toMatchObject({
      status: "done",
      step: "done",
      required: false,
    });
    // A finished wizard is never required again, even with no key stored.
    expect((await readJson(await request(handler, "/api/v1/providers"))).providers).toHaveLength(8);
  });

  test("write-only sweep: no provider route response or the store file carries any 5-char slice of the key", async () => {
    // A key with no dictionary words in it, so the 5-char sweep cannot collide with error prose ("admin").
    const SECRET = "dsk-q8w2e6r1t5y9u3i7o4p0a6s2d8f3c";
    // The provider echoes the presented key in its error body, like OpenAI's 401 does.
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${SECRET}` } }), {
        status: 401,
      })) as unknown as typeof fetch;
    const { handler, dir } = createServer({ fetchImpl });
    const seen: string[] = [];
    const hit = async (
      path: string,
      opts: { method?: string; headers?: Record<string, string>; body?: unknown; raw?: string } = {},
    ) => {
      const hasBody = opts.body !== undefined || opts.raw !== undefined;
      const res = await handler(
        new Request(`http://localhost${path}`, {
          method: opts.method ?? "GET",
          headers: opts.headers ?? (hasBody ? ADMIN : { ...ADMIN, "content-type": "application/json" }),
          ...(opts.raw !== undefined
            ? { body: opts.raw }
            : opts.body !== undefined
              ? { body: JSON.stringify(opts.body) }
              : {}),
        }),
      );
      seen.push(`${res.status} ${opts.method ?? "GET"} ${path}\n${await res.text()}`);
      return res.status;
    };

    // Happy paths across every route, with the key stored.
    await hit("/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
    await hit("/api/v1/providers");
    await hit("/api/v1/providers/defaults");
    await hit("/api/v1/providers/defaults", {
      method: "PUT",
      body: { harness: "pi", provider: "deepseek", model: "deepseek-flash" },
    });
    await hit("/api/v1/providers/deepseek", { method: "PATCH", body: { defaultModel: "deepseek-flash" } });
    await hit("/api/v1/providers/deepseek/test", { method: "POST" });
    await hit("/api/v1/providers/deepseek/models?refresh=1");
    await hit("/api/v1/onboarding");
    await hit("/api/v1/onboarding", { method: "PUT", body: { status: "in_progress", step: "add-key" } });
    await hit("/api/health");
    await hit("/api/version");

    // Every error path that takes a key in its body: validation, unknown id, wrong verb, oversized,
    // invalid JSON, unauthenticated and forbidden.
    expect(
      await hit("/api/v1/providers/deepseek", {
        method: "PUT",
        body: { value: `${SECRET.slice(0, 8)}\n${SECRET.slice(8)}` },
      }),
    ).toBe(400);
    expect(await hit("/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET.slice(0, 7) } })).toBe(400);
    expect(await hit("/api/v1/providers/nope", { method: "PUT", body: { value: SECRET } })).toBe(404);
    expect(await hit("/api/v1/providers", { method: "POST", body: { value: SECRET } })).toBe(405);
    expect(await hit("/api/v1/providers/deepseek", { method: "PUT", body: { value: `${SECRET}${"x".repeat(9000)}` } })).toBe(413);
    expect(
      await hit("/api/v1/providers/deepseek", {
        method: "PUT",
        raw: `{"value":"${SECRET}"`,
      }),
    ).toBe(400);
    expect(await hit("/api/v1/providers/openai/test", { method: "POST" })).toBe(409);
    expect(await hit("/api/v1/providers/openai", { method: "DELETE" })).toBe(404);
    expect(await hit("/api/v1/providers", { headers: { "content-type": "application/json" } })).toBe(401);
    expect(await hit("/api/v1/providers", { headers: OPERATOR })).toBe(403);
    expect(await hit("/api/v1/providers/deepseek", { method: "PUT", headers: VIEWER, body: { value: SECRET } })).toBe(403);

    // Rotation and removal.
    await hit("/api/v1/providers/rotate", { method: "POST" });
    await hit("/api/v1/providers/deepseek", { method: "DELETE" });

    const onDisk = readFileSync(join(dir, "provider-credentials.json"), "utf8");
    for (const text of [...seen, onDisk]) {
      expect(text).not.toContain(SECRET);
      for (let start = 0; start + 5 <= SECRET.length; start++) {
        expect(text, `leaked "${SECRET.slice(start, start + 5)}"`).not.toContain(SECRET.slice(start, start + 5));
      }
    }
  });

  test("with an env key set, onboarding is not required and reports hasEnvCredential", async () => {
    const { handler } = createServer({ env: { DEEPSEEK_API_KEY: "env-deepseek-0123456789" } });
    const payload = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(payload).toMatchObject({ required: false, hasEnvCredential: true, configuredProviders: 1 });
  });

  test("with a dotenv-only provider key, onboarding is not required and reports hasEnvCredential", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-dotenv-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dotenvPath = join(dir, ".env.secrets");
    const value = "gemini-from-dotenv-0123456789";
    writeFileSync(dotenvPath, ["# keys saved beside the profile", ["GEMINI_API_KEY", value].join("="), ""].join("\n"));
    const { handler } = createServer({ env: {}, dotenvPath });

    const payload = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(payload).toMatchObject({ required: false, hasEnvCredential: true, configuredProviders: 1 });
    expect(JSON.stringify(payload)).not.toContain(value);

    const list = await readJson(await request(handler, "/api/v1/providers"));
    expect(list.providers.find((row: { id: string }) => row.id === "google")).toMatchObject({
      source: "env",
      masked: null,
      status: null,
      addedAt: null,
    });
    expect(JSON.stringify(list)).not.toContain(value);
  });

  test("with auth off the banner shows and no wizard is required", async () => {
    const { handler } = createServer({ auth: { enabled: false } });
    const payload = await readJson(await request(handler, "/api/v1/onboarding"));
    expect(payload).toMatchObject({ authEnabled: false, canManage: true, required: false, showBanner: true });
  });

  test("no secret ever appears in console output during set, test and delete", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { message: `bad key ${SECRET}` } }), { status: 401 })) as unknown as typeof fetch;
    const { handler } = createServer({ fetchImpl });
    const lines: string[] = [];
    const original = { info: console.info, warn: console.warn, error: console.error, log: console.log };
    console.info = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      await request(handler, "/api/v1/providers/deepseek", { method: "PUT", body: { value: SECRET } });
      await request(handler, "/api/v1/providers/deepseek/test", { method: "POST" });
      await request(handler, "/api/v1/providers/deepseek", { method: "DELETE" });
    } finally {
      Object.assign(console, original);
    }
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(SECRET);
    const log = lines.join("\n");
    expect(log).toMatch(/\[providers\] set provider=deepseek actor=ada outcome=stored/);
    expect(log).toMatch(/\[providers\] remove provider=deepseek actor=ada outcome=removed/);
    expect(log).toMatch(/\[providers\] test failed provider=deepseek status=401/);
  });
});
