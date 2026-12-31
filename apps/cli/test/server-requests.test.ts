import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedScorer } from "@deepagentsdk/factory-spec";
import { bootstrapRuntime } from "../src/runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

test.each(["anthropic", "openai"])("the limits and prices of runtime.yaml apply to the server's own requests to %s", async (provider) => {
  const dir = mkdtempSync(join(tmpdir(), "server-requests-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      requests += 1;
      const text = '{"label":"good"}';
      const usage = { input_tokens: 1_000, prompt_tokens: 1_000 };
      return Response.json({ content: [{ type: "text", text }], choices: [{ message: { content: text } }], usage });
    },
  });
  cleanups.push(() => server.stop(true));
  const runtimePath = join(dir, "runtime.yaml");
  writeFileSync(
    runtimePath,
    JSON.stringify({
      state: { provider: "sqlite", path: join(dir, "state.db") },
      artifacts: { provider: "local-fs", root: join(dir, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: "local" },
      llm: { provider, baseUrl: server.url.href },
      modelPrices: { judge: { input: 1, output: 1 } },
      budgets: { repos: { maxTaskTokens: 17_000 } },
    }),
  );
  const env = { ANTHROPIC_API_KEY: "fake-key", OPENAI_API_KEY: "fake-key" };
  const rt = await bootstrapRuntime({ factoryDir: dir, runtimePath, env });
  cleanups.push(() => rt.close());

  const definitionSource = { codeForge: "github" as const, owner: "acme", name: "shop", branch: "main", commit: "abc" };
  const grade = () =>
    rt.scorerEngine.gradeTranscript({
      requestedFor: { task: { id: "task", definitionSource } },
      scorer: { name: "Quality", rubric: "Is it good?", labels: [{ value: "good", score: 1 }], model: "judge" } as ResolvedScorer,
      taskPrompt: "Work",
      transcript: "",
      scopeLabel: "task",
    });
  expect(await grade()).toMatchObject({ label: "good" });
  expect(await grade()).toEqual({ noScore: "The model wasn't asked. The request could take its task over the limit." });
  expect(requests).toBe(1);
});
