import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { SecretScope } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedRunner, ResolvedWorker } from "@deepagentsdk/factory-spec";
import {
  CloudAgentRunEngine,
  CustomCliHarnessAdapter,
  GeminiCliHarnessAdapter,
  GitHubCodeForgeAdapter,
  MODEL_CALLED_BY_AGENT,
  MockCoordinatorLlmClient,
  ModelConnector,
  OpenAICoordinatorLlmClient,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
  ProviderCredentialStore,
  providerAuthEnv,
  resolveCoordinatorLlmClient,
  resolveEnvironmentAuth,
  resolveRunAgent,
  setActiveProviderCredentialStore,
  withProviderCredentials,
} from "../src/index.ts";
import { ModelSession } from "../src/model-gateway.ts";
import { allowRepoFactories } from "./allow-repo-factories.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  setActiveProviderCredentialStore(undefined);
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** The CI machine has no real provider keys; a test env is what a deployment with only env looks like. */
const ENV_ONLY = {
  ANTHROPIC_API_KEY: "anthropic-from-env",
  OPENAI_API_KEY: "openai-from-env",
  GEMINI_API_KEY: "",
  DATABASE_URL: "postgres://private",
};

const SECRET = "dsk-stored-0123456789abcdef9f3c";
const NPM_TOKEN = "npm_stored_0123456789abcd";
const GITHUB_TOKEN = "ghp_stored_0123456789abcd";

function tempStore(): ProviderCredentialStore {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-resolution-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return new ProviderCredentialStore({ filePath: join(dir, "provider-credentials.json"), env: {} });
}

const scope: SecretScope = { factoryName: "acme/shop", purpose: "worker" };

describe("stored credentials beat the environment", () => {
  test("resolveEnvironmentAuth returns the stored key over a different env value", () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    const env = { DEEPSEEK_API_KEY: "env-deepseek-value", ANTHROPIC_API_KEY: "env-anthropic" };

    const auth = resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, providerAuthEnv(env, store));
    expect(auth).toEqual({ DEEPSEEK_API_KEY: SECRET, ANTHROPIC_API_KEY: "env-anthropic" });
  });

  test("the active store is what the default env of resolveEnvironmentAuth reads", () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    setActiveProviderCredentialStore(store);
    expect(resolveEnvironmentAuth(new PiHarnessAdapter(), undefined).DEEPSEEK_API_KEY).toBe(SECRET);
  });

  test("with no stored record the env-only result is exactly what it was", () => {
    const store = tempStore();
    const pi = new PiHarnessAdapter();
    const withStore = resolveEnvironmentAuth(pi, undefined, providerAuthEnv(ENV_ONLY, store));
    const withoutStore = resolveEnvironmentAuth(pi, undefined, ENV_ONLY);
    expect(withStore).toEqual(withoutStore);
    expect(withStore).toEqual({ ANTHROPIC_API_KEY: "anthropic-from-env", OPENAI_API_KEY: "openai-from-env" });
    expect(resolveEnvironmentAuth(new ClaudeCodeHarnessAdapter(), undefined, providerAuthEnv(ENV_ONLY, store))).toEqual({
      ANTHROPIC_API_KEY: "anthropic-from-env",
    });
    expect(resolveEnvironmentAuth(new CodexHarnessAdapter(), undefined, providerAuthEnv(ENV_ONLY, store))).toEqual({
      OPENAI_API_KEY: "openai-from-env",
    });
    expect(resolveEnvironmentAuth(new GeminiCliHarnessAdapter(), undefined, providerAuthEnv(ENV_ONLY, store))).toEqual({});
  });

  test("removing the stored key re-enables env fallback on the very next resolution", () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    const env = { DEEPSEEK_API_KEY: "env-deepseek-value" };
    const pi = new PiHarnessAdapter();
    expect(resolveEnvironmentAuth(pi, undefined, providerAuthEnv(env, store))).toEqual({
      DEEPSEEK_API_KEY: SECRET,
    });
    store.remove("deepseek");
    expect(resolveEnvironmentAuth(pi, undefined, providerAuthEnv(env, store))).toEqual({
      DEEPSEEK_API_KEY: "env-deepseek-value",
    });
  });

  test("a provider with neither source yields {} and each harness still names it in its error", async () => {
    const store = tempStore();
    const env: Record<string, string> = {};

    expect(resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, providerAuthEnv({}, store))).toEqual({});
    await expect(
      new PiHarnessAdapter().findModelRoutes!({ env, model: "deepseek/deepseek-flash", run: async () => "" }),
    ).rejects.toThrow("Pi has no API key for 'deepseek'");
    await expect(
      new OpenCodeHarnessAdapter().findModelRoutes!({ env, model: "deepseek/deepseek-flash", run: async () => "" }),
    ).rejects.toThrow("OpenCode has no API key for 'deepseek'");
    await expect(
      new GeminiCliHarnessAdapter().findModelRoutes!({ env, run: async () => "" }),
    ).rejects.toThrow("Gemini CLI has no GEMINI_API_KEY, so it signs in by itself");
  });
});

describe("which harnesses a stored key unlocks", () => {
  test("Pi and OpenCode use a stored DeepSeek key; only Pi and OpenCode take OpenRouter", async () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    const piEnv = resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, providerAuthEnv({}, store));
    const piRoutes = await new PiHarnessAdapter().findModelRoutes!({
      env: piEnv,
      model: "deepseek/deepseek-flash",
      run: async () => "",
    });
    expect(piRoutes.map((route) => route.id)).toEqual(["deepseek"]);
    expect(piRoutes[0]!.keyName).toBe("DEEPSEEK_API_KEY");

    const openCodeEnv = resolveEnvironmentAuth(new OpenCodeHarnessAdapter(), undefined, providerAuthEnv({}, store));
    const openCodeRoutes = await new OpenCodeHarnessAdapter().findModelRoutes!({
      env: openCodeEnv,
      model: "deepseek/deepseek-flash",
      run: async () => "",
    });
    expect(openCodeRoutes.map((route) => route.id)).toEqual(["deepseek"]);

    const store2 = tempStore();
    store2.set("openrouter", "sk-or-stored-0123456789abcd", "ada");
    for (const harness of [new PiHarnessAdapter(), new OpenCodeHarnessAdapter()]) {
      const env = resolveEnvironmentAuth(harness, undefined, providerAuthEnv({}, store2));
      const routes = await harness.findModelRoutes!({ env, model: "openrouter/deepseek/deepseek-v4.1-flash", run: async () => "" });
      expect(routes.map((route) => route.id)).toEqual(["openrouter"]);
    }
    // OpenCode declares OPENROUTER_API_KEY among its environmentAuthKeys (it carried the route already).
    expect(new OpenCodeHarnessAdapter().environmentAuthKeys).toContain("OPENROUTER_API_KEY");
  });

  test("Claude Code ignores stored OpenAI/DeepSeek keys and Codex only takes OpenAI", async () => {
    const store = tempStore();
    store.set("openai", "sk-openai-stored-0123456789", "ada");
    store.set("deepseek", SECRET, "ada");

    const claudeEnv = resolveEnvironmentAuth(
      new ClaudeCodeHarnessAdapter(),
      undefined,
      providerAuthEnv({}, store),
    );
    // Claude Code declares only ANTHROPIC_API_KEY, so neither stored key reaches it.
    expect(claudeEnv).toEqual({});
    await expect(
      new ClaudeCodeHarnessAdapter().findModelRoutes!({ env: claudeEnv, run: async () => "" }),
    ).rejects.toThrow("Claude Code has no API key, so it signs in by itself");

    const codexEnv = resolveEnvironmentAuth(new CodexHarnessAdapter(), undefined, providerAuthEnv({}, store));
    expect(codexEnv).toEqual({ OPENAI_API_KEY: "sk-openai-stored-0123456789" });
  });
});

describe("resolveRunAgent with stored defaults", () => {
  const worker = {
    execution: {
      kind: "harness",
      harness: { type: "claude-code", model: "claude-opus-4-6", reasoningLevel: "high", auth: { source: "environment" } },
    },
  } as unknown as ResolvedWorker;

  test("falls back to the practice agent only when a store is in play and no key exists anywhere", () => {
    const store = tempStore();
    expect(resolveRunAgent({}, undefined, undefined, { credentials: store })).toEqual({ harnessType: "mock" });
    // Without a store, nothing changes.
    expect(resolveRunAgent({}, undefined)).toEqual({ harnessType: "claude-code" });
    expect(resolveRunAgent({}, worker)).toEqual({
      harnessType: "claude-code",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
    });
    // An explicit override still wins over the fallback.
    expect(resolveRunAgent({}, undefined, "codex", { credentials: store })).toEqual({ harnessType: "codex" });
  });

  test("uses the stored default harness and the model string it expects", () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    store.setDefaults({ harness: "pi", provider: "deepseek", model: "deepseek-flash" });
    expect(resolveRunAgent({}, undefined, undefined, { credentials: store })).toEqual({
      harnessType: "pi",
      model: "deepseek/deepseek-flash",
    });
    // Request, override and worker still come first.
    expect(resolveRunAgent({ harness: "codex" }, undefined, undefined, { credentials: store })).toEqual({
      harnessType: "codex",
    });
    expect(resolveRunAgent({}, undefined, "claude-code", { credentials: store })).toEqual({
      harnessType: "claude-code",
    });
    // Once the provider has no credential the stored default is not used, and the mock fallback applies.
    store.remove("deepseek");
    expect(resolveRunAgent({}, undefined, undefined, { credentials: store })).toEqual({ harnessType: "mock" });
  });
});

describe("factory secrets: lookups through the decorated SecretProvider", () => {
  test("a stored NPM_READ_TOKEN is answered from the store; other names go to the inner provider", async () => {
    const store = tempStore();
    store.set("npm", NPM_TOKEN, "ada");
    const inner = new EnvSecretProvider({ env: { OTHER_SECRET: "from-env" } });
    const provider = withProviderCredentials(inner, store);
    expect(provider.id).toBe(inner.id);

    expect(await provider.resolve(["NPM_READ_TOKEN"], scope)).toEqual({ NPM_READ_TOKEN: NPM_TOKEN });
    expect(await provider.resolve(["NPM_READ_TOKEN", "OTHER_SECRET"], scope)).toEqual({
      NPM_READ_TOKEN: NPM_TOKEN,
      OTHER_SECRET: "from-env",
    });
    // A missing name is still the inner provider's error, naming only that name.
    await expect(provider.resolve(["NPM_READ_TOKEN", "SOME_OTHER_SECRET"], scope)).rejects.toThrow(
      "Missing required secret(s) for acme/shop (worker): SOME_OTHER_SECRET",
    );
  });

  test("the inner provider is not called when every name is stored", async () => {
    const store = tempStore();
    store.set("npm", NPM_TOKEN, "ada");
    let calls = 0;
    const provider = withProviderCredentials(
      { id: "env", resolve: async () => ((calls += 1), {}) },
      store,
    );
    expect(await provider.resolve(["NPM_READ_TOKEN"], scope)).toEqual({ NPM_READ_TOKEN: NPM_TOKEN });
    expect(calls).toBe(0);
  });

  test("a stored GITHUB_TOKEN reaches the GitHub code forge with no env set", async () => {
    const store = tempStore();
    store.set("github", GITHUB_TOKEN, "ada");
    const forge = new GitHubCodeForgeAdapter({
      secretProvider: withProviderCredentials(new EnvSecretProvider({ env: {} }), store),
    });
    const headers = await forge.resolveGitAuthHeaders(scope);
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`, "utf8").toString("base64")}`);
  });
});

describe("the server calls the model for a stored key", () => {
  /** A sandbox that answers `env` and lets the agent's test run hit the gateway once. */
  function connect(harness: PiHarnessAdapter, authEnv: Record<string, string>) {
    const session = new ModelSession(
      "run-1",
      "http://127.0.0.1:4310/api/v1/runs/run-1/models/",
      async () => {},
      async () => {},
      true,
    );
    const sandbox = {
      capabilities: { containerIsolation: false },
      async putFiles() {},
      async *execStream(_handle: unknown, req: { cmd: string[] }) {
        if (req.cmd[0] === "env") {
          yield { stream: "stdout", data: "PATH=/usr/bin\nHOME=/root\n" };
          yield { stream: "exit", data: "0" };
          return;
        }
        // The test run: the agent makes its one request through the gateway.
        session.takeTestCall();
        yield { stream: "exit", data: "0" };
      },
    };
    const connector = new ModelConnector();
    return connector
      .connect({
        session,
        sessionUrl: "http://127.0.0.1:4310/api/v1/runs/run-1/models",
        harness,
        sandbox: sandbox as unknown as Parameters<ModelConnector["connect"]>[0]["sandbox"],
        handle: { rootDir: "/work" } as unknown as Parameters<ModelConnector["connect"]>[0]["handle"],
        targetRef: "provider-resolution-test",
        authEnv,
      })
      .then((access) => ({ access, session }));
  }

  test("ModelConnector takes the server-call path for a stored key", async () => {
    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    setActiveProviderCredentialStore(store);
    const harness = new PiHarnessAdapter();
    const authEnv = resolveEnvironmentAuth(harness, undefined, providerAuthEnv({}, store));
    expect(authEnv).toEqual({ DEEPSEEK_API_KEY: SECRET });

    const { access, session } = await connect(harness, authEnv);
    expect(access.warning).toBeUndefined();
    expect(access.endpoints?.map((endpoint) => endpoint.id)).toEqual(["deepseek"]);
    // The agent never sees the real key: its environment gets the run's own token instead.
    expect(access.authEnv.DEEPSEEK_API_KEY).toBe(session.token);
    expect(JSON.stringify(access)).not.toContain(SECRET);
  });

  test("with neither source the agent calls its own model and the warning names the provider", async () => {
    const store = tempStore();
    setActiveProviderCredentialStore(store);
    const harness = new PiHarnessAdapter();
    const authEnv = resolveEnvironmentAuth(harness, undefined, providerAuthEnv({}, store));
    expect(authEnv).toEqual({});

    const { access } = await connect(harness, authEnv);
    expect(access.endpoints).toBeUndefined();
    expect(access.warning?.code).toBe(MODEL_CALLED_BY_AGENT);
    expect(access.reason).toBe("Pi has no API key the server knows");
  });
});

describe("end to end: a run resolves stored keys with an empty environment", () => {
  test("acceptance #46: adding a key makes the next run resolve the real harness + stored key, no env edit or restart", async () => {
    const store = tempStore();
    const env: Record<string, string> = {};

    // Before any key: the practice agent, and Pi has no route to offer.
    expect(resolveRunAgent({}, undefined, undefined, { credentials: store })).toEqual({ harnessType: "mock" });

    // What the wizard's save does: store the key, then the default harness + model.
    store.set("deepseek", SECRET, "ada");
    store.setDefaults({ harness: "pi", provider: "deepseek", model: "deepseek-flash" });

    const plan = resolveRunAgent({}, undefined, undefined, { credentials: store });
    expect(plan).toEqual({ harnessType: "pi", model: "deepseek/deepseek-flash" });

    const auth = resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, providerAuthEnv(env, store));
    expect(auth).toEqual({ DEEPSEEK_API_KEY: SECRET });

    const routes = await new PiHarnessAdapter().findModelRoutes!({
      env: auth,
      model: plan.model!,
      run: async () => "",
    });
    expect(routes.map((route) => route.id)).toEqual(["deepseek"]);
    expect(routes[0]!.keyName).toBe("DEEPSEEK_API_KEY");

    // Removing the key takes the next run straight back to the practice agent.
    store.remove("deepseek");
    expect(resolveRunAgent({}, undefined, undefined, { credentials: store })).toEqual({ harnessType: "mock" });
  });

  test("coordinator: no credentials gives the mock client, a stored DeepSeek key feeds the OpenAI-compatible client", async () => {
    // The shipped runtime.yaml llm block: an OpenAI-compatible call whose key is DEEPSEEK_API_KEY.
    const llm = { provider: "openai", apiKeySecret: "DEEPSEEK_API_KEY" } as const;

    const empty = tempStore();
    // No explicit llm.provider: zero credentials anywhere -> the mock client.
    expect(resolveCoordinatorLlmClient({ env: {}, providerCredentials: empty })).toBeInstanceOf(
      MockCoordinatorLlmClient,
    );
    setActiveProviderCredentialStore(empty);
    expect(resolveCoordinatorLlmClient({ env: {} })).toBeInstanceOf(MockCoordinatorLlmClient);

    const store = tempStore();
    store.set("deepseek", SECRET, "ada");
    setActiveProviderCredentialStore(store);

    let seenAuth = "";
    const client = resolveCoordinatorLlmClient({
      llm,
      env: {},
      secretProvider: withProviderCredentials(new EnvSecretProvider({ env: {} }), store),
      providerCredentials: store,
      fetchImpl: (async (_input: string, init?: RequestInit) => {
        seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? "";
        return Response.json({
          model: "deepseek-flash",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Coordinator OK" } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        });
      }) as unknown as typeof fetch,
    });
    expect(client).toBeInstanceOf(OpenAICoordinatorLlmClient);
    const reply = await client.chat({
      system: "Sys",
      messages: [{ role: "user", content: "Ping" }],
      tools: [],
    });
    expect(reply.text).toBe("Coordinator OK");
    // The key came from the wrapped SecretProvider (stored credential), not process.env.
    expect(seenAuth).toBe(`Bearer ${SECRET}`);
  });

  test("harness auth and factory secrets: both come from the credential store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-provider-e2e-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new ProviderCredentialStore({ filePath: join(dir, "provider-credentials.json"), env: {} });
    store.set("deepseek", SECRET, "ada");
    store.set("npm", NPM_TOKEN, "ada");
    setActiveProviderCredentialStore(store);

    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => stateStore.close());

    // A shell stand-in for a coding CLI: it can only print what reached its environment.
    const harness = new CustomCliHarnessAdapter({
      type: "shell-agent",
      binary: "sh",
      argsTemplate: ["-c", "{{prompt}}"],
      outputFormat: "plain",
    });
    (harness as unknown as { environmentAuthKeys: string[] }).environmentAuthKeys = ["DEEPSEEK_API_KEY"];

    const runner: ResolvedRunner = {
      name: "default",
      os: "linux",
      linux: { dockerImage: "unused" },
      instanceShape: { vcpus: 2, memoryGb: 4 },
      capabilities: { computerUse: false },
      setupCommands: [],
      runnerHash: "provider-e2e",
    } as unknown as ResolvedRunner;
    const worker = {
      name: "coder",
      role: "implementer",
      prompt: "You write code.",
      execution: { kind: "harness", harness: { type: "shell-agent", model: "", auth: { source: "environment" } } },
      runner: "default",
      secrets: ["NPM_READ_TOKEN"],
      mcpServers: {},
      requiredRepos: [],
      skills: [],
      hooks: [],
      networkPolicy: null,
      spawnableBy: [],
    } as unknown as ResolvedWorker;
    const factory = {
      name: "test",
      rootDir: dir,
      workers: { coder: worker },
      runners: { default: runner },
      scorers: {},
    } as unknown as CompiledFactory;

    const engine = new CloudAgentRunEngine({
      stateStore,
      artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
      sandboxProvider: new LocalSandboxProvider(),
      providerCredentials: store,
      secretProvider: withProviderCredentials(new EnvSecretProvider({ env: {} }), store),
      factory,
      harnesses: { "shell-agent": harness },
      repoFactories: allowRepoFactories(dir, {}),
    });

    const { run } = await engine.enqueueRun(
      { prompt: 'echo "DEEP=$DEEPSEEK_API_KEY"; echo "NPM=$NPM_READ_TOKEN"', worker: "coder" },
      { deferWake: true },
    );
    expect((await engine.executeRun(run.id)).status).toBe("succeeded");
    const events = (await stateStore.listEvents({ runId: run.id })).map(({ event }) => event);
    const said = events
      .flatMap((event) => (event.kind === "assistant_text" ? [event.text] : []))
      .join("\n");
    // The values reached the agent (they were non-empty when it read them) and the server's
    // redactor replaced them with [REDACTED] in the stored transcript; neither key is in the events.
    expect(said).toContain("DEEP=[REDACTED]");
    expect(said).toContain("NPM=[REDACTED]");
    expect(said).not.toContain(SECRET);
    expect(said).not.toContain(NPM_TOKEN);

    // Removing the stored keys immediately takes them out of the next resolution too.
    store.remove("deepseek");
    store.remove("npm");
    expect(resolveEnvironmentAuth(harness as unknown as PiHarnessAdapter, undefined, {})).toEqual({});
  });
});
