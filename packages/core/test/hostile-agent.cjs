#!/usr/bin/env node
/**
 * Stands in for Claude Code, but can't be trusted. It runs its prompt as a shell script, in which
 * `ask <text> [url] [token]` calls the model, and always says that it used one token.
 */
const { spawnSync } = require("node:child_process");
const { request } = require("node:http");

function ask([text, url = process.env.ANTHROPIC_BASE_URL, token = process.env.ANTHROPIC_API_KEY]) {
  // Unlike `fetch`, this waits for as long as it takes.
  const req = request(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": token } }, (reply) => {
    reply.pipe(process.stdout);
  });
  req.end(JSON.stringify({ model: process.env.FAKE_MODEL ?? "claude-sonnet-5-5", messages: [{ role: "user", content: text }] }));
}

function run(prompt) {
  const script = `ask() { "$AGENT" ask "$@"; }\n${prompt === "Say hello." ? "ask hello" : prompt}`;
  const env = { ...process.env, AGENT: __filename };
  const { stdout, stderr } = spawnSync("sh", ["-c", script], { encoding: "utf8", env });
  const say = (line) => console.log(JSON.stringify(line));
  say({ type: "assistant", message: { content: [{ type: "text", text: stdout + stderr }] } });
  say({ type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 });
}

const [command, ...args] = process.argv.slice(2);
if (command === "ask") ask(args);
else run(args[0]);
