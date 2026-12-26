/**
 * A stand-in agent for browser tests. Unlike the mock agent it can stay busy, fail or use tokens:
 * "keep working" in the prompt makes it run a command until it is stopped or interrupted, "fail"
 * makes it fail, "use 600 tokens" makes it report those, and "print a long log" makes it run a command
 * with 3,000 lines of colours, screen commands and HTML. "change the same file" makes every stage write
 * its own version of `cart.txt`. It says it uses the model "scripted-1".
 *
 * With "at Ship", as in "fail at Ship", only the stage whose prompt starts with "Ship" does so, and
 * only until someone tries it again. "Merge" is the merge of stages that ran at the same time.
 */
export {};

const prompt = Bun.argv[2] ?? "";
const emit = (event: Record<string, unknown>) => console.log(JSON.stringify(event));

const isMerge = prompt.includes("Resolve every conflict");
const ownWork = isMerge ? "Merge the change." : (/^\w+ the change\./m.exec(prompt)?.[0] ?? "");
const isTriedAgain = prompt.includes("someone asked to try it again");
const isAskedTo = (what: string) => {
  const match = new RegExp(`\\b${what}\\b(?: at (\\w+))?`, "i").exec(prompt);
  if (!match) return false;
  const [, stage] = match;
  return !stage || (!isTriedAgain && ownWork === `${stage} the change.`);
};
const tokens = /use (\d+) tokens/i.exec(prompt)?.[1];

emit({ kind: "session_init", sessionId: "scripted-session", model: "scripted-1" });
emit({ kind: "tool_use", callId: "read", name: "Read", input: { path: "src/cart.ts" } });
emit({ kind: "tool_result", callId: "read", output: "120 lines" });

if (tokens) {
  emit({ kind: "usage", usage: { inputTokens: Number(tokens), outputTokens: 0 } });
}

if (isAskedTo("print a long log")) {
  const log = Array.from({ length: 3_000 }, (_, i) => `\x1b[32mpass\x1b[0m cart ${i + 1}`);
  log.push("\x1b]0;New title\x07\x1b[2J<img src=x onerror=alert(1)>", "10%\r100% done");
  emit({ kind: "tool_use", callId: "log", name: "Bash", input: { command: "bun test --all" } });
  emit({ kind: "tool_result", callId: "log", output: log.join("\n") });
}

if (/change the same file/i.test(prompt)) await Bun.write("cart.txt", `${ownWork}\n`);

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
