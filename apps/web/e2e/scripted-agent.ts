/**
 * A stand-in agent for browser tests. Unlike the mock agent it can stay busy, fail or use tokens:
 * "keep working" in the prompt makes it run a command until it is stopped or interrupted, "fail"
 * makes it fail, and "use 600 tokens" makes it report those.
 *
 * With "at Ship", as in "fail at Ship", only the stage whose prompt starts with "Ship" does so, and
 * only until someone tries it again.
 */
export {};

const prompt = Bun.argv[2] ?? "";
const emit = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

const isTriedAgain = prompt.includes("someone asked to try it again");
const isAskedTo = (what: string) => {
  const match = new RegExp(`\\b${what}\\b(?: at (\\w+))?`, "i").exec(prompt);
  if (!match) return false;
  const [, stage] = match;
  return !stage || (!isTriedAgain && prompt.includes(`${stage} the change.`));
};
const tokens = /use (\d+) tokens/i.exec(prompt)?.[1];

emit({ kind: "session_init", sessionId: "scripted-session" });
emit({ kind: "tool_use", callId: "read", name: "Read", input: { path: "src/cart.ts" } });
emit({ kind: "tool_result", callId: "read", output: "120 lines" });

if (tokens) {
  emit({ kind: "usage", usage: { inputTokens: Number(tokens), outputTokens: 0 } });
}

if (isAskedTo("keep working")) {
  emit({ kind: "assistant_text", text: "Reading the cart code first." });
  emit({ kind: "tool_use", callId: "test", name: "Bash", input: { command: "bun test cart" } });
  await Bun.sleep(120_000);
} else if (isAskedTo("fail")) {
  emit({ kind: "run_completed", status: "failed", summary: "The cart tests failed." });
  process.exit(1);
} else {
  emit({ kind: "assistant_text", text: `Finished: ${prompt}` });
  emit({ kind: "run_completed", status: "succeeded" });
}
