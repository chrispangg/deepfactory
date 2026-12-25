import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  buildRepoFactoryLimits,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  createRunScopedToken,
  MULTI_AGENT_MCP_PATH,
  RepoFactoryReader,
} from "../src/index.ts";
import { BASE, createForge, createRepo, FACTORY, root, type Files } from "./repo-host.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-spec-gaps-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function createRuntime(factoryDir: string) {
  const compiled = compileFactory(factoryDir);
  if (!compiled.ok) {
    throw new Error(`Factory failed to compile: ${JSON.stringify(compiled.diagnostics)}`);
  }
  const stateDir = mkdtempSync(join(tmpdir(), "deepfactory-spec-gaps-state-"));
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

  const stateStore = new SqliteStateStore(join(stateDir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(stateDir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(stateDir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const harnesses = { mock: new MockHarnessAdapter() };
  const tokenSecret = "spec-gaps-mcp-secret";

  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    orchestrator,
    runEngine,
    mcpTokenSecret: tokenSecret,
    eventBus: new ControlPlaneEventBus(),
  });

  return { factory: compiled.factory, runEngine, handler, tokenSecret };
}

describe("Open Factory Spec v0.2.0 gaps (PR 7)", () => {
  test("spawnableBy: [] blocks every worker across engine, HTTP API (403), and MCP", async () => {
    const factoryDir = writeFixture({
      "factory.yaml": `schemaVersion: "0.2.0"
name: spawnable-empty
codeForges:
  - github
repositories:
  - owner: acme
    name: core
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Coordinate work.
`,
      "workers/isolated/worker.md": `---
workerRole: custom
spawnableBy: []
---
Standalone worker that no worker may spawn.
`,
      "workers/helper/worker.md": `---
workerRole: custom
---
Default spawnableBy (foreman only).
`,
    });

    const { runEngine, handler, tokenSecret } = createRuntime(factoryDir);
    const { run: foremanRun } = await runEngine.enqueueRun(
      { prompt: "Lead", worker: "foreman", harness: "mock" },
      { deferWake: true },
    );
    const { run: isolatedRun } = await runEngine.enqueueRun(
      { prompt: "Solo", worker: "isolated", harness: "mock" },
      { deferWake: true },
    );

    // 1. Engine: foreman cannot spawn isolated (spawnableBy: [])
    await expect(
      runEngine.spawnChildRun(foremanRun.id, { prompt: "Nope", worker: "isolated" }, { deferWake: true }),
    ).rejects.toThrow("not permitted to spawn worker 'isolated' (spawnableBy: [])");

    // 2. Engine: isolated cannot spawn isolated by name either
    await expect(
      runEngine.spawnChildRun(isolatedRun.id, { prompt: "Nope", worker: "isolated" }, { deferWake: true }),
    ).rejects.toThrow("not permitted to spawn worker 'isolated' (spawnableBy: [])");

    // 3. Engine: foreman CAN spawn helper (omitted spawnableBy defaults to [foreman])
    const { run: helperChild } = await runEngine.spawnChildRun(
      foremanRun.id,
      { prompt: "Allowed", worker: "helper" },
      { deferWake: true },
    );
    expect(helperChild.workerName).toBe("helper");

    // 4. HTTP API returns 403 Forbidden
    const httpRes = await handler(
      new Request(`http://localhost/api/v1/runs/${foremanRun.id}/children`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Try via HTTP", worker: "isolated" }),
      }),
    );
    expect(httpRes.status).toBe(403);

    // 5. MCP spawn_child_run returns isError: true
    const mcpRes = await handler(
      new Request(`http://localhost${MULTI_AGENT_MCP_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${createRunScopedToken(foremanRun.id, tokenSecret)}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "spawn_child_run",
            arguments: { prompt: "Try via MCP", worker: "isolated" },
          },
        }),
      }),
    );
    const mcpJson = (await mcpRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(mcpJson.result.isError).toBe(true);
    expect(mcpJson.result.content[0]!.text).toContain("not permitted");
  });

  test("Blueprint factories enforce spawnableBy derived from the scope graph", async () => {
    const factoryDir = writeFixture({
      "factory.yaml": `schemaVersion: "0.2.0"
name: blueprint-spawnable
codeForges:
  - github
repositories:
  - owner: acme
    name: core
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
blueprint:
  worker: foreman
  start:
    to: build_loop
  stages:
    build_loop:
      worker: lead
      start:
        to: code
      stages:
        code:
          worker: implementer
          prompt: Implement feature.
          to: end
      to: end
`,
      "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nForeman.\n",
      "workers/lead/worker.md": "---\nworkerRole: spec\n---\nLead.\n",
      "workers/implementer/worker.md": "---\nworkerRole: implement\n---\nImplementer.\n",
      "workers/unused/worker.md": "---\nworkerRole: custom\n---\nNot referenced in blueprint.\n",
    });

    const { runEngine } = createRuntime(factoryDir);
    const { run: foremanRun } = await runEngine.enqueueRun(
      { prompt: "Root", worker: "foreman", harness: "mock" },
      { deferWake: true },
    );
    const { run: leadRun } = await runEngine.spawnChildRun(
      foremanRun.id,
      { prompt: "Lead scope", worker: "lead" },
      { deferWake: true },
    );
    const { run: implRun } = await runEngine.spawnChildRun(
      leadRun.id,
      { prompt: "Code leaf", worker: "implementer" },
      { deferWake: true },
    );
    expect(implRun.workerName).toBe("implementer");

    // foreman cannot directly spawn implementer (only lead's scope dispatches implementer)
    await expect(
      runEngine.spawnChildRun(foremanRun.id, { prompt: "Skip lead", worker: "implementer" }, { deferWake: true }),
    ).rejects.toThrow("not permitted");

    // implementer cannot spawn lead or foreman
    await expect(
      runEngine.spawnChildRun(implRun.id, { prompt: "Upward", worker: "lead" }, { deferWake: true }),
    ).rejects.toThrow("not permitted");
    await expect(
      runEngine.spawnChildRun(implRun.id, { prompt: "Upward", worker: "foreman" }, { deferWake: true }),
    ).rejects.toThrow("not permitted");

    // Nobody can spawn an unused worker
    await expect(
      runEngine.spawnChildRun(foremanRun.id, { prompt: "Unused", worker: "unused" }, { deferWake: true }),
    ).rejects.toThrow("not permitted");
  });

  test("RepoFactoryReader rejects one repo factory for each unsupported spec part with a clear error", async () => {
    const reader = new RepoFactoryReader();
    const forge = createForge();
    const limits = buildRepoFactoryLimits({
      agents: ["claude-code"],
      cloneUrl: "https://github.com/acme/shop.git",
    });

    const cases: Array<{ label: string; files: Files; expected: RegExp }> = [
      {
        label: "more than one non-deferred repository",
        files: {
          ...BASE,
          "factory.yaml": `${FACTORY.replace(
            "repositories:\n  - owner: acme\n    name: shop",
            "repositories:\n  - owner: acme\n    name: shop\n  - owner: acme\n    name: api",
          )}`,
        },
        expected: /more than one repository per run/i,
      },
      {
        label: "integrations",
        files: {
          ...BASE,
          "factory.yaml": `${FACTORY}integrations:\n  - type: linear\n`,
        },
        expected: /integrations.*not supported/i,
      },
      {
        label: "cloudProviders",
        files: {
          ...BASE,
          "factory.yaml": `${FACTORY}cloudProviders:\n  aws:\n    roleArn: arn:aws:iam::123456789012:role/test\n`,
        },
        expected: /cloudProviders.*not supported/i,
      },
      {
        label: "capabilities.computerUse",
        files: {
          ...BASE,
          "runners/gui.yaml": `platform:
  os: linux
  linux:
    dockerImage: deepfactory-agents:2
capabilities:
  computerUse: true
`,
        },
        expected: /computerUse.*not supported/i,
      },
      {
        label: "hooks kept in a repository",
        files: {
          ...BASE,
          "workers/lead/worker.md": `---
workerRole: foreman
hooks:
  - format: claude-code
    repository:
      owner: acme
      name: shop
    path: .claude/hooks
---
Lead with repo hook.
`,
        },
        expected: /repository 'acme\/shop' is not supported/i,
      },
    ];

    for (const c of cases) {
      const repo = createRepo(c.files);
      const result = await reader.read({ forge, owner: "acme", name: repo.name, limits });
      expect(result.kind, c.label).toBe("invalid");
      if (result.kind !== "invalid") continue;
      expect(result.problems.join("\n"), c.label).toMatch(c.expected);
    }
  });
});
