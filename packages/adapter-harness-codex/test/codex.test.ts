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
});
