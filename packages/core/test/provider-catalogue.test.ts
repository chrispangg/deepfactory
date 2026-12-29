import { describe, expect, test } from "bun:test";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import bundledPrices from "../src/model-prices.json";
import {
  clearProviderModelsCache,
  fetchProviderModels,
  GeminiCliHarnessAdapter,
  HARNESS_OPTIONS,
  harnessesUnlockedBy,
  modelForHarness,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
  PROVIDER_CATALOGUE,
  PROVIDER_IDS,
  redactSecretFromText,
  sanitiseProviderError,
  testProviderConnection,
} from "../src/index.ts";

const SECRET = "sk-live-supersecret-0123456789";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("PROVIDER_CATALOGUE", () => {
  test("lists the eight providers in the documented order with their env vars", () => {
    expect(PROVIDER_IDS).toEqual([
      "anthropic",
      "openai",
      "google",
      "openrouter",
      "deepseek",
      "github",
      "npm",
      "computesdk",
    ]);
    expect(PROVIDER_CATALOGUE.map((entry) => entry.envVar)).toEqual([
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY",
      "GITHUB_TOKEN",
      "NPM_READ_TOKEN",
      "COMPUTESDK_API_KEY",
    ]);
    expect(PROVIDER_CATALOGUE.filter((entry) => entry.kind === "model-provider")).toHaveLength(5);
    expect(PROVIDER_CATALOGUE.find((entry) => entry.id === "npm")!.testable).toBe(false);
    expect(PROVIDER_CATALOGUE.filter((entry) => entry.kind === "sandbox").map((entry) => entry.id)).toEqual([
      "computesdk",
    ]);
  });

  test("every built-in model id has a price in model-prices.json", () => {
    const prices = bundledPrices as Record<string, unknown>;
    for (const entry of PROVIDER_CATALOGUE) {
      for (const model of entry.builtinModels) {
        expect(prices[model.id], `${entry.id}/${model.id} is priced`).toBeDefined();
      }
    }
    expect(PROVIDER_CATALOGUE.filter((entry) => entry.builtinModels.length > 0)).toHaveLength(5);
  });

  test("each provider's built-in fallback list matches the documented models, recommended first", () => {
    const fallback = Object.fromEntries(
      PROVIDER_CATALOGUE.map((entry) => [entry.id, entry.builtinModels.map((model) => model.id)]),
    );
    expect(fallback).toEqual({
      anthropic: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
      openai: ["gpt-5.4", "gpt-5.5", "gpt-5.4-mini", "gpt-5.3-codex"],
      google: ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.1-pro-preview", "gemini-2.5-flash"],
      openrouter: ["deepseek/deepseek-v4.1-flash", "anthropic/claude-sonnet-4.6", "openai/gpt-5.4"],
      deepseek: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"],
      github: [],
      npm: [],
      computesdk: [],
    });
    // Only the five model providers fall back to a built-in list; the services have no catalogue.
    expect(PROVIDER_CATALOGUE.filter((entry) => entry.kind === "service").map((entry) => entry.hasModelCatalogue)).toEqual([
      false,
      false,
    ]);
  });

  test("the unlock matrix matches each adapter's environmentAuthKeys", () => {
    const adapters: Record<string, string[]> = {
      "claude-code": [...(new ClaudeCodeHarnessAdapter().environmentAuthKeys ?? [])],
      codex: [...(new CodexHarnessAdapter().environmentAuthKeys ?? [])],
      "gemini-cli": [...(new GeminiCliHarnessAdapter().environmentAuthKeys ?? [])],
      opencode: [...(new OpenCodeHarnessAdapter().environmentAuthKeys ?? [])],
      pi: [...(new PiHarnessAdapter().environmentAuthKeys ?? [])],
      mock: [],
    };
    for (const entry of PROVIDER_CATALOGUE) {
      const expected = HARNESS_OPTIONS.filter((option) => option.providers.includes(entry.id)).map(
        (option) => option.id,
      );
      expect(entry.unlocks).toEqual(expected);
      expect(harnessesUnlockedBy(entry.id)).toEqual(expected);
      for (const [harness, keys] of Object.entries(adapters)) {
        expect(entry.unlocks.includes(harness)).toBe(keys.includes(entry.envVar));
      }
    }
    expect(harnessesUnlockedBy("deepseek")).toEqual(["opencode", "pi"]);
    expect(harnessesUnlockedBy("anthropic")).toEqual(["claude-code", "opencode", "pi"]);
    expect(harnessesUnlockedBy("github")).toEqual([]);
  });

  test("modelForHarness composes the string each harness expects", () => {
    expect(modelForHarness("deepseek", "deepseek-flash", "pi")).toBe("deepseek/deepseek-flash");
    expect(modelForHarness("openrouter", "deepseek/deepseek-v4.1-flash", "opencode")).toBe(
      "openrouter/deepseek/deepseek-v4.1-flash",
    );
    expect(modelForHarness("anthropic", "claude-sonnet-4-6", "claude-code")).toBe("claude-sonnet-4-6");
    expect(modelForHarness("openai", "gpt-5.4", "codex")).toBe("gpt-5.4");
    expect(modelForHarness("google", "gemini-3.8-flash", "gemini-cli")).toBe("gemini-3.8-flash");
  });
});

describe("error text never carries the key", () => {
  test("redactSecretFromText replaces the secret and its base64 forms", () => {
    const base64 = Buffer.from(SECRET, "utf8").toString("base64");
    const text = `bad key ${SECRET} / ${base64} / ${SECRET}`;
    const redacted = redactSecretFromText(text, SECRET);
    expect(redacted).toBe("bad key [REDACTED] / [REDACTED] / [REDACTED]");
    expect(redacted).not.toContain(SECRET);
  });

  test("sanitiseProviderError flattens control characters and caps the length", () => {
    const messy = `Incorrect API key provided: ${SECRET}\n\tplease retry ${"x".repeat(400)}`;
    const clean = sanitiseProviderError(messy, SECRET);
    expect(clean).toContain("[REDACTED]");
    expect(clean).not.toContain(SECRET);
    expect(clean).not.toMatch(/[\n\t]/);
    expect(clean.length).toBeLessThanOrEqual(300);
  });
});

describe("testProviderConnection", () => {
  test("2xx is ok with its status", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const result = await testProviderConnection("deepseek", SECRET, {
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, headers: init.headers as Record<string, string> };
        return jsonResponse({ data: [] });
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: true, status: 200 });
    expect(seen!.url).toBe("https://api.deepseek.com/models");
    expect(seen!.headers.authorization).toBe(`Bearer ${SECRET}`);
  });

  test("an error body that echoes the key is stored redacted", async () => {
    const result = await testProviderConnection("openai", SECRET, {
      fetchImpl: (async () =>
        jsonResponse(
          { error: { message: `Incorrect API key provided: ${SECRET}. You can find your API key at ...` } },
          401,
        )) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result.error).toContain("[REDACTED]");
    expect(result.error).toContain("(HTTP 401)");
    expect(result.error).not.toContain(SECRET);
  });

  test("a timeout becomes a plain message naming the host", async () => {
    const result = await testProviderConnection("anthropic", SECRET, {
      timeoutMs: 10,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        await new Promise((_, reject) =>
          (init.signal as AbortSignal).addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })),
          ),
        );
        return jsonResponse({});
      }) as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, error: "Timed out after 0 s contacting api.anthropic.com." });
  });

  test("npm has no test endpoint", async () => {
    await expect(testProviderConnection("npm", SECRET)).rejects.toThrow("npm tokens have no test endpoint.");
  });
});

describe("fetchProviderModels", () => {
  const modelsBody = { data: [{ id: "deepseek-flash", name: "DeepSeek Flash" }, { id: "deepseek-v4-pro" }] };

  test("parses bare model ids, caches for 10 minutes, and refresh bypasses the cache", async () => {
    clearProviderModelsCache();
    let calls = 0;
    let now = 1_000_000;
    const options = {
      now: () => now,
      fetchImpl: (async () => {
        calls += 1;
        return jsonResponse(modelsBody);
      }) as unknown as typeof fetch,
    };
    const first = await fetchProviderModels("deepseek", SECRET, options);
    expect(first).toEqual({
      ok: true,
      models: [{ id: "deepseek-flash", name: "DeepSeek Flash" }, { id: "deepseek-v4-pro" }],
    });
    now += 60_000;
    await fetchProviderModels("deepseek", SECRET, options);
    expect(calls).toBe(1);

    await fetchProviderModels("deepseek", SECRET, { ...options, refresh: true });
    expect(calls).toBe(2);

    // A different key never reuses the earlier key's cached list.
    await fetchProviderModels("deepseek", "sk-other-key-0123456789", options);
    expect(calls).toBe(3);
    clearProviderModelsCache();
  });

  test("a failed fetch reports a sanitised reason instead of throwing", async () => {
    clearProviderModelsCache();
    const failure = await fetchProviderModels("openai", SECRET, {
      fetchImpl: (async () => jsonResponse({ error: { message: `bad key ${SECRET}` } }, 401)) as unknown as typeof fetch,
    });
    expect(failure).toEqual({ ok: false, reason: "HTTP 401 from the provider." });

    const network = await fetchProviderModels("openai", SECRET, {
      fetchImpl: (async () => {
        throw new Error(`connect ECONNREFUSED with ${SECRET}`);
      }) as unknown as typeof fetch,
    });
    expect(network.ok).toBe(false);
    expect(network.reason).not.toContain(SECRET);
    expect(network.reason).toContain("[REDACTED]");
  });

  test("google strips the models/ prefix and keeps only generateContent models", async () => {
    clearProviderModelsCache();
    const result = await fetchProviderModels("google", SECRET, {
      fetchImpl: (async () =>
        jsonResponse({
          models: [
            { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"] },
            { name: "models/text-embedding-005", supportedGenerationMethods: ["embedContent"] },
          ],
        })) as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: true, models: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }] });
    clearProviderModelsCache();
  });

  test("github and npm have no model catalogue", async () => {
    await expect(fetchProviderModels("github", SECRET)).rejects.toThrow("'github' has no model catalogue.");
    await expect(fetchProviderModels("npm", SECRET)).rejects.toThrow("'npm' has no model catalogue.");
  });
});
