import { describe, expect, test } from "bun:test";
import { ClaudeCodeHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-claude";
import { CodexHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-codex";
import type { ResolvedWorker } from "@deepagentsdk/factory-spec";
import {
  GeminiCliHarnessAdapter,
  OpenCodeHarnessAdapter,
  PiHarnessAdapter,
  resolveEnvironmentAuth,
  resolveRunAgent,
  resolveWorkerModel,
} from "../src/index.ts";

const ENV = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  GEMINI_API_KEY: "",
  DATABASE_URL: "postgres://private",
};

function worker(source: "environment" | "secret" = "environment"): ResolvedWorker {
  return {
    execution: {
      kind: "harness",
      harness: {
        type: "claude-code",
        model: "claude-opus-4-6",
        reasoningLevel: "high",
        auth: source === "secret" ? { source, name: "TEAM_KEY" } : { source },
      },
    },
  } as unknown as ResolvedWorker;
}

describe("provider keys", () => {
  test("each CLI gets its own keys and nothing else from the environment", () => {
    expect(resolveEnvironmentAuth(new ClaudeCodeHarnessAdapter(), worker(), ENV)).toEqual({
      ANTHROPIC_API_KEY: "anthropic",
    });
    expect(resolveEnvironmentAuth(new CodexHarnessAdapter(), worker(), ENV)).toEqual({
      OPENAI_API_KEY: "openai",
    });
    expect(resolveEnvironmentAuth(new GeminiCliHarnessAdapter(), undefined, ENV)).toEqual({});
    for (const harness of [new OpenCodeHarnessAdapter(), new PiHarnessAdapter()]) {
      expect(resolveEnvironmentAuth(harness, undefined, ENV)).toEqual({
        ANTHROPIC_API_KEY: "anthropic",
        OPENAI_API_KEY: "openai",
      });
    }
    expect(
      resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, {
        ...ENV,
        OPENROUTER_API_KEY: "openrouter",
      }),
    ).toEqual({
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      OPENROUTER_API_KEY: "openrouter",
    });
    expect(
      resolveEnvironmentAuth(new PiHarnessAdapter(), undefined, {
        ...ENV,
        DEEPSEEK_API_KEY: "deepseek",
      }),
    ).toEqual({
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      DEEPSEEK_API_KEY: "deepseek",
    });
    expect(
      resolveEnvironmentAuth(new OpenCodeHarnessAdapter(), undefined, {
        ...ENV,
        DEEPSEEK_API_KEY: "deepseek",
      }),
    ).toEqual({
      ANTHROPIC_API_KEY: "anthropic",
      OPENAI_API_KEY: "openai",
      DEEPSEEK_API_KEY: "deepseek",
    });
  });

  test("a worker that logs in with a secret doesn't also get the environment's key", () => {
    expect(resolveEnvironmentAuth(new ClaudeCodeHarnessAdapter(), worker("secret"), ENV)).toEqual({});
  });
});

test("a worker's model only goes to the CLI it was chosen for", () => {
  const own = { model: "claude-opus-4-6", reasoningLevel: "high" };
  expect(resolveWorkerModel(worker(), "claude-code")).toEqual(own);
  // It uses none.
  expect(resolveWorkerModel(worker(), "mock")).toEqual({});
  expect(resolveWorkerModel(worker(), "codex")).toEqual({});
  expect(resolveWorkerModel(undefined, "codex")).toEqual({});
});

describe("the agent of a new run", () => {
  const own = { harnessType: "claude-code", model: "claude-opus-4-6", reasoningLevel: "high" };

  test("is the one asked for, then the server's override, then the worker's", () => {
    expect(resolveRunAgent({}, worker())).toEqual(own);
    expect(resolveRunAgent({}, worker(), "codex")).toEqual({ harnessType: "codex" });
    expect(resolveRunAgent({ harness: "claude-code" }, worker(), "codex")).toEqual(own);
    expect(resolveRunAgent({}, undefined)).toEqual({ harnessType: "claude-code" });
  });

  test("uses the model asked for", () => {
    expect(resolveRunAgent({ harness: "codex", model: " gpt-5-codex " }, worker())).toEqual({
      harnessType: "codex",
      model: "gpt-5-codex",
    });
  });
});

describe("permission flags", () => {
  const request = { prompt: "Hi", authEnv: { GEMINI_API_KEY: "g" } };
  const inContainer = { ...request, containerIsolation: true };

  test("Gemini CLI trusts the workspace only in a container", () => {
    const gemini = new GeminiCliHarnessAdapter();
    expect(gemini.buildCommand(inContainer).env.GEMINI_CLI_TRUST_WORKSPACE).toBe("true");
    expect(gemini.buildCommand(request).env.GEMINI_CLI_TRUST_WORKSPACE).toBeUndefined();
  });

  test("Pi loads the repository's own extensions only in a container", () => {
    const pi = new PiHarnessAdapter();
    expect(pi.buildCommand(inContainer).cmd).toContain("--approve");
    expect(pi.buildCommand(request).cmd).toContain("--no-approve");
  });

  test("OpenCode gets the Gemini key under the name it reads", () => {
    const { env } = new OpenCodeHarnessAdapter().buildCommand(request);
    expect(env.GOOGLE_GENERATIVE_AI_API_KEY).toBe("g");
  });
});
