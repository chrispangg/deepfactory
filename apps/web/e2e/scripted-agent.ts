/**
 * A stand-in agent for browser tests. Unlike the mock agent it can stay busy or fail:
 * "keep working" in the prompt makes it run a command until it is stopped or interrupted, and
 * "fail" makes it fail.
 */
export {};

const prompt = Bun.argv[2] ?? "";
const emit = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

emit({ kind: "session_init", sessionId: "scripted-session" });
emit({ kind: "tool_use", callId: "read", name: "Read", input: { path: "src/cart.ts" } });
emit({ kind: "tool_result", callId: "read", output: "120 lines" });

if (/keep working/i.test(prompt)) {
  emit({ kind: "assistant_text", text: "Reading the cart code first." });
  emit({ kind: "tool_use", callId: "test", name: "Bash", input: { command: "bun test cart" } });
  await Bun.sleep(120_000);
} else if (/\bfail\b/i.test(prompt)) {
  emit({ kind: "run_completed", status: "failed", summary: "The cart tests failed." });
  process.exit(1);
} else {
  emit({ kind: "assistant_text", text: `Finished: ${prompt}` });
  emit({ kind: "run_completed", status: "succeeded" });
}
