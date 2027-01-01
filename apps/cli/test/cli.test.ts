import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";
import { bootstrapRuntime, resolveEffectiveRuntimeProfile } from "../src/runtime.ts";

import { REPLY_TEXT, startFakeProvider } from "../../../packages/core/test/fake-provider.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

function captureCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  return runCli(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  }).then((code) => ({ code, stdout, stderr }));
}

describe("apps/cli", () => {
  test("a scorer that names a model gives no score without an API key, and the CLI says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-cli-no-score-"));
    const keys = [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
      "DEEPSEEK_API_KEY",
      "DEEPFACTORY_LLM_PROVIDER",
    ].map((name) => [name, process.env[name]] as const);
    for (const [name] of keys) delete process.env[name];
    const cli = (...args: string[]) => captureCli([...args, "--db", join(dir, "state.db"), "--artifacts", join(dir, "artifacts")]);
    const reason = "The model didn't answer: the server has no API key for a model provider.";
    try {
      const mock = ["--harness", "mock", "--sandbox", "local", "--json"];
      const started = await cli("run", "Add database schema migration for preferences", SAMPLE_FACTORY, ...mock);
      const { openGate } = JSON.parse(started.stdout) as { openGate: { id: string } };
      const finished = await cli("gate", "respond", openGate.id, "--answer", "approved", ...mock);
      const { task, scores } = JSON.parse(finished.stdout) as { task: { id: string }; scores: Array<{ runId: string; modelUsed: string }> };
      // Practice runs ask no model, and their scores say so.
      expect(scores).toMatchObject([{ modelUsed: "heuristic" }]);

      const scored = await cli("agent", "score", scores[0]!.runId, SAMPLE_FACTORY);
      expect(scored).toMatchObject({ code: 0, stdout: `[NO SCORE] Implementation Code Quality: ${reason}\n` });
      const asJson = await cli("agent", "score", scores[0]!.runId, SAMPLE_FACTORY, "--json");
      expect(JSON.parse(asJson.stdout)).toMatchObject({ scores: [], missingScores: [{ reason, model: "claude-haiku-4-5" }] });

      const line = `[NO SCORE] task=${task.id} | scorer=Implementation Code Quality | stage=implement — ${reason}\n`;
      expect((await cli("scores", SAMPLE_FACTORY)).stdout).toEndWith(line);
      const listed = await cli("scores", SAMPLE_FACTORY, "--json");
      expect(listed.stderr).toBe(line);
      expect(JSON.parse(listed.stdout)).toHaveLength(1);
    } finally {
      for (const [name, value] of keys) if (value !== undefined) process.env[name] = value;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validate succeeds on examples/sample-factory (human and JSON output)", async () => {
    const human = await captureCli(["validate", SAMPLE_FACTORY]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("Valid Open Factory Spec v0.2.0: acme-engineering");

    const json = await captureCli(["validate", SAMPLE_FACTORY, "--json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as {
      ok: boolean;
      factoryName: string;
      counts: { workers: number; stages: number; scorers: number };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.factoryName).toBe("acme-engineering");
    expect(parsed.counts.workers).toBe(3);
    expect(parsed.counts.stages).toBe(4);
    expect(parsed.counts.scorers).toBe(1);
  });

  test("validate fails with non-zero exit code on invalid factory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-cli-invalid-"));
    try {
      writeFileSync(join(dir, "factory.yaml"), 'schemaVersion: "0.2.0"\nname: broken\n', "utf8");
      const res = await captureCli(["validate", dir]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("SCHEMA_VALIDATION_ERROR");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inspect outputs resolved worker config and JSON IR", async () => {
    const summary = await captureCli(["inspect", SAMPLE_FACTORY]);
    expect(summary.code).toBe(0);
    expect(summary.stdout).toContain("Factory: acme-engineering");
    expect(summary.stdout).toContain("gates: schema_signoff");
    expect(summary.stdout).toContain("claude-opus-4-6");

    const workerJson = await captureCli(["inspect", SAMPLE_FACTORY, "--worker", "implementer", "--json"]);
    expect(workerJson.code).toBe(0);
    const worker = JSON.parse(workerJson.stdout) as {
      name: string;
      skills: Array<{ name: string; scope: string }>;
    };
    expect(worker.name).toBe("implementer");
    expect(worker.skills.map((s) => s.name)).toEqual(["git-hygiene", "sandbox-tooling", "test-evidence"]);
  });

  test("run --worker fails when the agent says it failed, even if its command exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-cli-pi-"));
    const before = { PATH: process.env.PATH, NPM_READ_TOKEN: process.env.NPM_READ_TOKEN };
    Object.assign(process.env, { PATH: `${dir}:${before.PATH}`, NPM_READ_TOKEN: "fake-npm-token" });
    try {
      const messages = [{ role: "assistant", content: [], stopReason: "error", errorMessage: "No credit left" }];
      const events = [{ type: "session", id: "s1" }, { type: "agent_end", messages }];
      const lines = events.map((event) => `echo '${JSON.stringify(event)}'`);
      writeFileSync(join(dir, "pi"), ["#!/bin/sh", ...lines, ""].join("\n"));
      chmodSync(join(dir, "pi"), 0o755);
      const flags = ["--worker", "implementer", "--harness", "pi", "--sandbox", "local"];
      const { code, stdout } = await captureCli(["run", "hi", SAMPLE_FACTORY, ...flags]);
      expect(stdout).toContain("[done:failed] No credit left");
      expect(code).toBe(1);
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("run --worker calls the model from the server, and shows what that used", async () => {
    const key = "fake-provider-key";
    const provider = startFakeProvider(key);
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-cli-model-"));
    const env = {
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_BASE_URL: provider.url,
      NPM_READ_TOKEN: "fake-npm-token",
      PATH: `${dir}:${process.env.PATH}`,
    };
    const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, env);
    try {
      symlinkSync(resolve(import.meta.dir, "../../../packages/core/test/hostile-agent.cjs"), join(dir, "claude"));
      const { code, stdout } = await captureCli([
        "run",
        'ask hi; echo "$ANTHROPIC_API_KEY $NPM_READ_TOKEN"',
        SAMPLE_FACTORY,
        "--worker",
        "implementer",
        "--sandbox",
        "local",
        "--json",
      ]);
      expect(code).toBe(0);
      const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(events.filter(({ kind }) => kind === "usage")).toMatchObject([
        { usage: { inputTokens: 1000, outputTokens: 50 } },
      ]);
      const { text } = events.find(({ kind }) => kind === "assistant_text");
      expect(text).toContain(REPLY_TEXT);
      expect(text).toMatch(/model_run_\S+ fake-npm-token/);
      expect(provider.requests.map((request) => request.key)).toEqual([key]);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await provider.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("run --worker executes a single worker in local sandbox with mock harness", async () => {
    const human = await captureCli([
      "run",
      "Verify idempotency",
      SAMPLE_FACTORY,
      "--worker",
      "implementer",
      "--harness",
      "mock",
      "--sandbox",
      "local",
    ]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("[session] mock session=mock-session-1");
    expect(human.stdout).toContain("[assistant] [mock] Completed: Verify idempotency");
    expect(human.stdout).toContain("[done:succeeded]");

    const ndjson = await captureCli([
      "run",
      "Emit JSON events",
      SAMPLE_FACTORY,
      "--worker",
      "implementer",
      "--harness",
      "mock",
      "--sandbox",
      "local",
      "--json",
    ]);
    expect(ndjson.code).toBe(0);
    const events = ndjson.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string });
    expect(events.map((e) => e.kind)).toEqual([
      "session_init",
      "tool_use",
      "tool_result",
      "assistant_text",
      "usage",
      "run_completed",
    ]);
  });

  test("blueprint run -> gate list -> gate respond (revise + approved) -> runs -> scores", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "deepfactory-cli-bp-"));
    const dbPath = join(stateDir, "state.db");
    const artifactsDir = join(stateDir, "artifacts");

    try {
      // 1. Start blueprint run -> pauses on schema_signoff gate
      const startRes = await captureCli([
        "run",
        "Add database schema migration for preferences",
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(startRes.code).toBe(0);
      const startPayload = JSON.parse(startRes.stdout) as {
        task: { id: string; status: string };
        openGate: { id: string; gateName: string };
      };
      expect(startPayload.task.status).toBe("waiting_on_gate");
      expect(startPayload.openGate.gateName).toBe("schema_signoff");

      // 2. gate list shows the open gate
      const listRes = await captureCli(["gate", "list", SAMPLE_FACTORY, "--db", dbPath, "--json"]);
      expect(listRes.code).toBe(0);
      const openGates = JSON.parse(listRes.stdout) as Array<{ id: string }>;
      expect(openGates.map((g) => g.id)).toEqual([startPayload.openGate.id]);

      // 3. gate respond with 'revise' loops back to spec and opens a new gate
      const reviseRes = await captureCli([
        "gate",
        "respond",
        startPayload.openGate.id,
        "--answer",
        "revise",
        "--note",
        "Include rollback script",
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(reviseRes.code).toBe(0);
      const revisePayload = JSON.parse(reviseRes.stdout) as {
        task: { status: string };
        openGate: { id: string; gateName: string };
      };
      expect(revisePayload.task.status).toBe("waiting_on_gate");
      expect(revisePayload.openGate.id).not.toBe(startPayload.openGate.id);

      // 4. gate respond with 'approved' finishes implement -> handoff -> end + scorer
      const approveRes = await captureCli([
        "gate",
        "respond",
        revisePayload.openGate.id,
        "--answer",
        "approved",
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(approveRes.code).toBe(0);
      const approvePayload = JSON.parse(approveRes.stdout) as {
        task: { status: string };
        scores: Array<{ scorerName: string; passed: boolean }>;
      };
      expect(approvePayload.task.status).toBe("completed");
      expect(approvePayload.scores).toHaveLength(1);
      expect(approvePayload.scores[0]!.passed).toBe(true);

      // 5. runs & scores commands show full persisted audit trail
      const runsRes = await captureCli([
        "runs",
        "--task",
        startPayload.task.id,
        "--db",
        dbPath,
      ]);
      expect(runsRes.code).toBe(0);
      expect(runsRes.stdout).toContain("stage=triage");
      expect(runsRes.stdout).toContain("stage=implement");
      expect(runsRes.stdout).toContain("stage=handoff");

      const scoresRes = await captureCli([
        "scores",
        "--task",
        startPayload.task.id,
        "--db",
        dbPath,
      ]);
      expect(scoresRes.code).toBe(0);
      expect(scoresRes.stdout).toContain("[PASS]");
      expect(scoresRes.stdout).toContain("Implementation Code Quality");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("trigger dispatches a named automation through BlueprintOrchestrator", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "deepfactory-cli-trigger-"));
    const dbPath = join(stateDir, "state.db");
    const artifactsDir = join(stateDir, "artifacts");
    try {
      const res = await captureCli([
        "trigger",
        "issue-intake",
        SAMPLE_FACTORY,
        "--payload",
        JSON.stringify({ issue: { number: 7, title: "Fix cache invalidation" } }),
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        automationName: string;
        task: { id: string; triggerSource: string };
      };
      expect(parsed.automationName).toBe("issue-intake");
      expect(parsed.task.triggerSource).toContain("automation:issue-intake");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("runners build --dry-run outputs deterministic runnerHash image plans and doctor validates --runtime", async () => {
    const planRes = await captureCli([
      "runners",
      "build",
      SAMPLE_FACTORY,
      "--registry",
      "acme.azurecr.io",
      "--push",
      "--dry-run",
      "--json",
    ]);
    expect(planRes.code).toBe(0);
    const parsed = JSON.parse(planRes.stdout) as {
      dryRun: boolean;
      plans: Array<{ name: string; tag: string; push: boolean; dockerfile: string }>;
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0]!.name).toBe("linux-standard");
    expect(parsed.plans[0]!.tag).toContain("acme.azurecr.io/deepfactory-runner-linux-standard:");
    expect(parsed.plans[0]!.push).toBe(true);
    expect(parsed.plans[0]!.dockerfile).toContain("FROM deepfactory-agents:3");

    const docRes = await captureCli([
      "doctor",
      SAMPLE_FACTORY,
      "--runtime",
      resolve(SAMPLE_FACTORY, "../runtime.local.yaml"),
    ]);
    expect(docRes.code).toBe(0);
    expect(docRes.stdout).toContain("runtime-profile: state=sqlite, artifacts=local-fs, secrets=env, sandbox=docker");
  }, 20_000);

  test("doctor reports runtime and factory checks", async () => {
    const res = await captureCli(["doctor", SAMPLE_FACTORY]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("bun:");
    expect(res.stdout).toContain("factory-spec: acme-engineering");
    expect(res.stdout).toContain("secret:NPM_READ_TOKEN");
  });

  test("bootstrapRuntime wires runtime.yaml profiles and supports Docker Compose + hybrid Azure ACA profiles", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "deepfactory-runtime-test-"));
    try {
      const runtimeYamlPath = join(tmp, "runtime.test.yaml");
      writeFileSync(
        runtimeYamlPath,
        [
          "state:",
          "  provider: sqlite",
          `  path: ${join(tmp, "custom.db")}`,
          "artifacts:",
          "  provider: local-fs",
          `  root: ${join(tmp, "custom-artifacts")}`,
          "secrets:",
          "  provider: env",
          "sandbox:",
          "  provider: local",
          "harnesses:",
          "  defaultOverride: mock",
          "  custom:",
          "    - type: acme-local",
          "      binary: acme-cli",
          "      promptFlag: -p",
          "      outputFormat: plain",
          "server:",
          "  host: 0.0.0.0",
          "  port: 4399",
          "blueprint:",
          "  maxSteps: ${MAX_STEPS:-40}",
          "",
        ].join("\n"),
        "utf8",
      );

      const rt = await bootstrapRuntime({
        factoryDir: SAMPLE_FACTORY,
        runtimePath: runtimeYamlPath,
      });
      try {
        expect(rt.stateStore.id).toBe("sqlite");
        expect(rt.artifactStore.id).toBe("local-fs");
        expect(rt.secretProvider.id).toBe("env");
        expect(rt.sandboxProvider.id).toBe("local");
        expect(rt.forceHarnessType).toBe("mock");
        expect(rt.host).toBe("0.0.0.0");
        expect(rt.port).toBe(4399);
        expect(rt.maxBlueprintSteps).toBe(40);
        expect(Object.keys(rt.harnesses)).toEqual([
          "claude-code",
          "codex",
          "opencode",
          "gemini-cli",
          "pi",
          "mock",
          "acme-local",
        ]);
      } finally {
        await rt.close();
      }

      const withLimit = (maxSteps: string) =>
        bootstrapRuntime({
          factoryDir: SAMPLE_FACTORY,
          runtimePath: runtimeYamlPath,
          env: { DEEPFACTORY_BLUEPRINT_MAX_STEPS: maxSteps },
        });
      const limited = await withLimit("250");
      expect(limited.maxBlueprintSteps).toBe(250);
      await limited.close();
      for (const invalid of ["0", "-5", "2.5", "lots"]) {
        await expect(withLimit(invalid)).rejects.toThrow("must be a whole number above 0");
      }

      // Running CLI `run` with `--runtime` uses the profile end-to-end and persists to custom.db
      const runRes = await captureCli([
        "run",
        "Add database schema migration via runtime profile",
        SAMPLE_FACTORY,
        "--runtime",
        runtimeYamlPath,
        "--json",
      ]);
      expect(runRes.code).toBe(0);
      const parsed = JSON.parse(runRes.stdout) as {
        task: { status: string };
        openGate: { gateName: string };
      };
      expect(parsed.task.status).toBe("waiting_on_gate");
      expect(parsed.openGate.gateName).toBe("schema_signoff");

      // Hybrid Dokploy + Azure ACA profile resolves cleanly with CLI overrides
      const hybridProfile = resolveEffectiveRuntimeProfile({
        factoryDir: SAMPLE_FACTORY,
        runtimePath: resolve(SAMPLE_FACTORY, "../runtime.dokploy-azure-aca.yaml"),
        env: {
          DATABASE_URL: "postgres://u:p@postgres:5432/specfoundry",
          ACA_SESSION_POOL_ENDPOINT: "https://australiaeast.dynamicsessions.io/pools/standard",
          AZURE_ACR_REGISTRY: "acme.azurecr.io",
        },
      });
      expect(hybridProfile.state.provider).toBe("postgres");
      expect(hybridProfile.sandbox.provider).toBe("azure-aca-sessions");

      const readLimits = (env: Record<string, string>) =>
        resolveEffectiveRuntimeProfile({ factoryDir: SAMPLE_FACTORY, runtimePath: runtimeYamlPath, env }).limits;
      expect(readLimits({ DEEPFACTORY_MAX_RUN_HOURS: "", DEEPFACTORY_MAX_RUN_DISK_GB: "20" })).toEqual({ diskGb: 20 });
      expect(readLimits({ DEEPFACTORY_MAX_RUN_HOURS: "0.5" })).toEqual({ hours: 0.5 });
      expect(() => readLimits({ DEEPFACTORY_MAX_RUN_HOURS: "2h" })).toThrow("must be a number above 0");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("agent subcommands run, list, logs, followup, and cancel standalone Cloud Agent Runs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "deepfactory-cli-agent-"));
    const dbPath = join(tmp, "state.db");
    const artifactsDir = join(tmp, "artifacts");
    try {
      // 1. agent run executes synchronously in local mode and persists run + snapshot
      const runRes = await captureCli([
        "agent",
        "run",
        "Write unit tests for parser",
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(runRes.code).toBe(0);
      const created = JSON.parse(runRes.stdout) as {
        run: { id: string; status: string; workspaceSnapshotKey?: string };
        messages: Array<{ seq: number }>;
      };
      expect(created.run.status).toBe("succeeded");
      expect(created.run.workspaceSnapshotKey).toBeDefined();
      expect(created.messages).toHaveLength(1);

      // 2. agent list shows the run
      const listRes = await captureCli([
        "agent",
        "list",
        SAMPLE_FACTORY,
        "--db",
        dbPath,
        "--json",
      ]);
      expect(listRes.code).toBe(0);
      const runs = JSON.parse(listRes.stdout) as Array<{ id: string }>;
      expect(runs.map((r) => r.id)).toContain(created.run.id);

      // 3. agent logs returns persisted events
      const logsRes = await captureCli([
        "agent",
        "logs",
        created.run.id,
        SAMPLE_FACTORY,
        "--db",
        dbPath,
      ]);
      expect(logsRes.code).toBe(0);
      expect(logsRes.stdout).toContain("[user] Write unit tests for parser");
      expect(logsRes.stdout).toContain("[assistant] [mock] Completed: Write unit tests for parser");

      // 4. agent followup transparently resumes the completed run
      const followRes = await captureCli([
        "agent",
        "followup",
        created.run.id,
        "Add edge case coverage",
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(followRes.code).toBe(0);
      const followed = JSON.parse(followRes.stdout) as { run: { status: string } };
      expect(followed.run.status).toBe("succeeded");

      // 5. agent run --detach + agent cancel
      const detachedRes = await captureCli([
        "agent",
        "run",
        "Detached run to cancel",
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--detach",
        "--json",
      ]);
      expect(detachedRes.code).toBe(0);
      const detached = JSON.parse(detachedRes.stdout) as { run: { id: string; status: string } };
      expect(detached.run.status).toBe("queued");

      const cancelRes = await captureCli([
        "agent",
        "cancel",
        detached.run.id,
        SAMPLE_FACTORY,
        "--db",
        dbPath,
        "--json",
      ]);
      expect(cancelRes.code).toBe(0);
      const cancelled = JSON.parse(cancelRes.stdout) as { run: { status: string } };
      expect(cancelled.run.status).toBe("cancelled");

      // 6. agent score scores the completed run on demand
      const scoreRes = await captureCli([
        "agent",
        "score",
        created.run.id,
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--db",
        dbPath,
        "--json",
      ]);
      expect(scoreRes.code).toBe(0);
      const scored = JSON.parse(scoreRes.stdout) as { scores: Array<{ passed: boolean }> };
      expect(scored.scores).toHaveLength(1);
      expect(scored.scores[0]?.passed).toBe(true);

      // 7. agent spawn creates a child run + mailbox result
      const spawnRes = await captureCli([
        "agent",
        "spawn",
        created.run.id,
        "Inspect sub-module",
        SAMPLE_FACTORY,
        "--harness",
        "mock",
        "--sandbox",
        "local",
        "--db",
        dbPath,
        "--artifacts",
        artifactsDir,
        "--json",
      ]);
      expect(spawnRes.code).toBe(0);
      const spawned = JSON.parse(spawnRes.stdout) as { run: { id: string; parentRunId: string; status: string } };
      expect(spawned.run.parentRunId).toBe(created.run.id);
      expect(spawned.run.status).toBe("succeeded");

      const mbxRes = await captureCli([
        "agent",
        "mailbox",
        created.run.id,
        SAMPLE_FACTORY,
        "--db",
        dbPath,
        "--json",
      ]);
      expect(mbxRes.code).toBe(0);
      const mbx = JSON.parse(mbxRes.stdout) as { messages: Array<{ kind: string }> };
      expect(mbx.messages.some((m) => m.kind === "result")).toBe(true);

      // 8. benchmark list works cleanly on sample-factory
      const benchList = await captureCli(["benchmark", "list", SAMPLE_FACTORY, "--json"]);
      expect(benchList.code).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("agent --server sends Authorization Bearer token via --token and DEEPFACTORY_API_TOKEN", async () => {
    const {
      BlueprintOrchestrator,
      CloudAgentRunEngine,
      startControlPlaneServer,
    } = await import("@deepagentsdk/factory-core");
    const { MockHarnessAdapter } = await import("@deepagentsdk/factory-adapter-harness-mock");
    const { LocalSandboxProvider } = await import("@deepagentsdk/factory-adapter-sandbox-docker");
    const { EnvSecretProvider } = await import("@deepagentsdk/factory-adapter-secrets-env");
    const { LocalFsArtifactStore, SqliteStateStore } = await import("@deepagentsdk/factory-adapter-store-drizzle");
    const { compileFactory } = await import("@deepagentsdk/factory-spec");

    const tmp = mkdtempSync(join(tmpdir(), "deepfactory-cli-token-"));
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    const stateStore = new SqliteStateStore(join(tmp, "state.db"));
    const artifactStore = new LocalFsArtifactStore(join(tmp, "artifacts"));
    const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(tmp, "sandboxes") });
    const secretProvider = new EnvSecretProvider({ env: {} });
    const harnesses = { mock: new MockHarnessAdapter() };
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

    const sqlite = (stateStore as unknown as { sqlite: { query: (sql: string) => { run: (...args: unknown[]) => unknown } } }).sqlite;
    const now = Date.now();
    const userId = "usr_cli_ops";
    sqlite.query(
      `INSERT INTO auth_users (id, name, email, email_verified, image, role, disabled, created_at, updated_at)
       VALUES (?, ?, ?, 1, NULL, ?, 0, ?, ?)`,
    ).run(userId, "cli-ops", "cli-ops@example.com", "member", now, now);
    const keyHash = createHash("sha256").update("sk-cli-remote-token", "utf8").digest("hex");
    sqlite.query(
      `INSERT INTO personal_api_keys (id, user_id, name, key_hash, key_prefix, created_at, last_used_at, revoked_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    ).run("pak_cli_ops", userId, "cli-test", keyHash, "sk-cli-remote", new Date().toISOString());
    // No implicit Personal Factory: the user explicitly owns one private Factory.
    await stateStore.createFactory({
      id: "ws-cli-private",
      name: "CLI Private Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      kind: "private",
      ownerUserId: userId,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });

    const server = startControlPlaneServer({
      factory: compiled.factory,
      stateStore,
      orchestrator,
      runEngine,
      secretProvider,
      enableCron: false,
      enableWorker: false,
      host: "127.0.0.1",
      port: 0,
      auth: { enabled: true },
    });

    const baseUrl = `http://127.0.0.1:${server.port}`;
    const prevEnvToken = process.env.DEEPFACTORY_API_TOKEN;
    try {
      delete process.env.DEEPFACTORY_API_TOKEN;

      // Without token -> fails with 401
      const unauth = await captureCli(["agent", "list", "--server", baseUrl]);
      expect(unauth.code).toBe(1);
      expect(unauth.stderr).toContain("Authentication required");

      // With --token -> succeeds on run & list, auto-populating author
      const created = await captureCli([
        "agent",
        "run",
        "Remote authenticated run",
        "--server",
        baseUrl,
        "--token",
        "sk-cli-remote-token",
        "--harness",
        "mock",
        "--json",
      ]);
      expect(created.code).toBe(0);
      const runPayload = JSON.parse(created.stdout) as {
        run: { id: string; status: string };
        messages: Array<{ author?: string }>;
      };
      expect(runPayload.run.status).toBe("succeeded");
      expect(runPayload.messages[0]?.author).toBe("cli-ops");

      // With DEEPFACTORY_API_TOKEN env var -> list succeeds without --token flag
      process.env.DEEPFACTORY_API_TOKEN = "sk-cli-remote-token";
      const listed = await captureCli(["agent", "list", "--server", baseUrl, "--json"]);
      expect(listed.code).toBe(0);
      const runs = JSON.parse(listed.stdout) as Array<{ id: string }>;
      expect(runs.some((r) => r.id === runPayload.run.id)).toBe(true);
    } finally {
      if (prevEnvToken === undefined) delete process.env.DEEPFACTORY_API_TOKEN;
      else process.env.DEEPFACTORY_API_TOKEN = prevEnvToken;
      server.stop(true);
      stateStore.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
