import { describe, expect, test } from "bun:test";
import { assertHarnessAdapterConformance } from "@specfoundry/protocol";
import { CodexHarnessAdapter } from "../src/index.ts";

describe("packages/adapter-harness-codex", () => {
  test("passes HarnessAdapter conformance suite and parses Codex JSON events", async () => {
    const adapter = new CodexHarnessAdapter();
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "codex-thread-7" }),
      JSON.stringify({
        type: "item.started",
        item: { id: "item_1", type: "command_execution", command: "bun test" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "command_execution", aggregated_output: "ok", exit_code: 0 },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_2", type: "agent_message", text: "Implemented fix." },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 150 },
      }),
    ];

    await assertHarnessAdapterConformance(adapter, lines);

    expect(adapter.parseOutputLine(lines[0]!)).toEqual({
      kind: "session_init",
      sessionId: "codex-thread-7",
      harnessType: "codex",
    });
    expect(adapter.parseOutputLine(lines[4]!)).toEqual({
      kind: "usage",
      usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 150 },
    });
  });

  test("builds resume command with CODEX_HOME and reasoning level", () => {
    const adapter = new CodexHarnessAdapter();
    const spec = adapter.buildCommand({
      prompt: "Address review feedback",
      model: "gpt-5.3-codex",
      reasoningLevel: "high",
      resumeSessionId: "codex-thread-7",
      authEnv: { OPENAI_API_KEY: "test" },
    });
    expect(spec.cmd.slice(0, 4)).toEqual(["codex", "exec", "resume", "codex-thread-7"]);
    expect(spec.cmd).toContain("model_reasoning_effort=high");
    expect(spec.env.CODEX_HOME).toBe("/run/factory/codex");
  });

  test("drops its own sandbox only when a container replaces it", () => {
    const adapter = new CodexHarnessAdapter();
    const request = { prompt: "Hi", authEnv: { OPENAI_API_KEY: "test" } };
    const bypass = "--dangerously-bypass-approvals-and-sandbox";

    const inContainer = adapter.buildCommand({ ...request, containerIsolation: true });
    expect(inContainer.cmd).toContain(bypass);

    const onHost = adapter.buildCommand(request);
    expect(onHost.cmd).not.toContain(bypass);
    expect(onHost.cmd).toContain('sandbox_mode="workspace-write"');

    for (const { cmd, env } of [inContainer, onHost]) {
      expect(cmd).not.toContain("--full-auto");
      expect(cmd).toContain("--skip-git-repo-check");
      expect(env.CODEX_API_KEY).toBe("test");
    }
  });

  test("points Codex at an OpenAI-compatible endpoint when a base URL is configured", () => {
    const adapter = new CodexHarnessAdapter({ baseUrl: "https://openrouter.ai/api/v1/" });
    const files = adapter.buildStagedFiles({
      systemPrompt: "Be helpful",
      skills: [],
      mcpServers: {},
    });
    const config = files["/run/factory/codex/config.toml"] ?? "";
    expect(config).toContain('model_provider = "openai-compatible"');
    expect(config).toContain("[model_providers.openai-compatible]");
    expect(config).toContain('base_url = "https://openrouter.ai/api/v1"');
    expect(config).toContain('wire_api = "responses"');
    expect(config).toContain('env_key = "OPENAI_API_KEY"');
    expect(adapter.environmentAuthKeys).toContain("OPENAI_BASE_URL");

    const spec = adapter.buildCommand({
      prompt: "Hi",
      model: "openai/gpt-5.6-sol",
      authEnv: { OPENAI_API_KEY: "sk-or-test" },
    });
    expect(spec.env.OPENAI_BASE_URL).toBe("https://openrouter.ai/api/v1");
    expect(spec.env.CODEX_API_KEY).toBe("sk-or-test");
  });

  test("keeps the default provider when no base URL is configured", () => {
    const adapter = new CodexHarnessAdapter();
    const files = adapter.buildStagedFiles({
      systemPrompt: "Be helpful",
      skills: [],
      mcpServers: {},
    });
    expect(files["/run/factory/codex/config.toml"] ?? "").not.toContain("model_providers");
  });
});
