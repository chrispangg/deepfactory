import { describe, expect, test } from "bun:test";
import { assertHarnessAdapterConformance } from "@deepagentsdk/factory-protocol";
import { ClaudeCodeHarnessAdapter } from "../src/index.ts";

describe("packages/adapter-harness-claude", () => {
  test("passes HarnessAdapter conformance suite and parses Claude Code stream-json", async () => {
    const adapter = new ClaudeCodeHarnessAdapter();
    const lines = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-sess-42",
        model: "claude-opus-4-6",
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "bun test" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "18 pass", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "All tests pass." }] },
      }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "PR opened" }),
    ];

    await assertHarnessAdapterConformance(adapter, lines);

    expect(adapter.parseOutputLine(lines[0]!)).toEqual({
      kind: "session_init",
      sessionId: "claude-sess-42",
      harnessType: "claude-code",
      model: "claude-opus-4-6",
    });
    expect(adapter.parseOutputLine(lines[1]!)).toEqual({
      kind: "tool_use",
      callId: "toolu_1",
      name: "Bash",
      input: { command: "bun test" },
    });
    expect(adapter.parseOutputLine(lines[2]!)).toEqual({
      kind: "tool_result",
      callId: "toolu_1",
      output: "18 pass",
      isError: false,
    });
    expect(adapter.parseOutputLine(lines[4]!)).toEqual({
      kind: "run_completed",
      status: "succeeded",
      summary: "PR opened",
    });
  });

  test("reads what the agent says it used from its last line", () => {
    const usage = { input_tokens: 500, cache_read_input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 50 };
    const line = JSON.stringify({ type: "result", is_error: false, result: "Done", usage, total_cost_usd: 0.25 });
    expect(new ClaudeCodeHarnessAdapter().parseOutputLine(line)).toEqual({
      kind: "run_completed",
      status: "succeeded",
      summary: "Done",
      usage: { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 400, costUsd: 0.25 },
    });
  });

  test("includes --resume and CLAUDE_CODE_EFFORT_LEVEL when specified", () => {
    const adapter = new ClaudeCodeHarnessAdapter();
    const spec = adapter.buildCommand({
      prompt: "Continue work",
      model: "claude-opus-4-6",
      reasoningLevel: "high",
      resumeSessionId: "sess-99",
      authEnv: { ANTHROPIC_API_KEY: "test" },
    });
    expect(spec.cmd).toContain("--resume");
    expect(spec.cmd).toContain("sess-99");
    expect(spec.cmd).toContain("--model");
    expect(spec.env.CLAUDE_CODE_EFFORT_LEVEL).toBe("high");
  });

  test("says it is sandboxed only when it runs in a container", () => {
    const request = { prompt: "Hi", authEnv: {} };
    const adapter = new ClaudeCodeHarnessAdapter();
    expect(adapter.buildCommand({ ...request, containerIsolation: true }).env.IS_SANDBOX).toBe("1");
    expect(adapter.buildCommand(request).env.IS_SANDBOX).toBeUndefined();

    const asking = new ClaudeCodeHarnessAdapter({ dangerouslySkipPermissions: false });
    expect(
      asking.buildCommand({ ...request, containerIsolation: true }).env.IS_SANDBOX,
    ).toBeUndefined();
  });

  test("uses a gateway bearer token and blanks ANTHROPIC_API_KEY when a base URL is set", () => {
    const adapter = new ClaudeCodeHarnessAdapter();
    const spec = adapter.buildCommand({
      prompt: "Hi",
      authEnv: {
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
        ANTHROPIC_AUTH_TOKEN: "sk-or-test",
        ANTHROPIC_API_KEY: "sk-ant-test",
      },
    });
    expect(spec.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-or-test");
    expect(spec.env.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(spec.env.ANTHROPIC_API_KEY).toBe("");
    expect(adapter.environmentAuthKeys).toContain("ANTHROPIC_BASE_URL");
    expect(adapter.environmentAuthKeys).toContain("ANTHROPIC_AUTH_TOKEN");

    const direct = adapter.buildCommand({ prompt: "Hi", authEnv: { ANTHROPIC_API_KEY: "k" } });
    expect(direct.env.ANTHROPIC_API_KEY).toBe("k");
  });
});
