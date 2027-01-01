import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_WORKFLOW_CONFIG } from "@deepagentsdk/factory-core";
import { bootstrapRuntime, resolveEffectiveRuntimeProfile } from "../src/runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SAMPLE_FACTORY = resolve(REPO_ROOT, "examples/sample-factory");
const tempDirs: string[] = [];

function makeTempRuntime(workflowBlock = ""): { dir: string; runtimePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-workflow-config-"));
  tempDirs.push(dir);
  const runtimePath = join(dir, "runtime.yaml");
  writeFileSync(
    runtimePath,
    [
      "state:",
      "  provider: sqlite",
      `  path: ${join(dir, "state.db")}`,
      "artifacts:",
      "  provider: local-fs",
      `  root: ${join(dir, "artifacts")}`,
      "secrets:",
      "  provider: env",
      "sandbox:",
      "  provider: local",
      "harnesses:",
      "  defaultOverride: mock",
      ...(workflowBlock ? ["workflow:", workflowBlock] : []),
      "",
    ].join("\n"),
    "utf8",
  );
  return { dir, runtimePath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow runtime config and env overrides", () => {
  test("defaults match spec §4.6 when unset", () => {
    const { runtimePath } = makeTempRuntime();
    const profile = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {},
    });
    expect(profile.workflow).toBeUndefined();
    expect(DEFAULT_WORKFLOW_CONFIG).toEqual({
      maxAgentsPerRun: 50,
      maxPlansPerRun: 8,
      maxWorkersPerPlan: 12,
      maxParallel: 4,
      maxStepsPerPlan: 50,
      maxScriptBytes: 65_536,
      schemaMaxRetries: 2,
    });
  });

  test("runtime.yaml workflow block parses and env overrides every key", () => {
    const { runtimePath } = makeTempRuntime(
      [
        "  maxAgentsPerRun: 20",
        "  maxPlansPerRun: 4",
        "  maxWorkersPerPlan: 6",
        "  maxParallel: 2",
        "  maxStepsPerPlan: 30",
        "  maxScriptBytes: 32768",
        "  schemaMaxRetries: 3",
      ].join("\n"),
    );
    const fromYaml = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {},
    });
    expect(fromYaml.workflow).toEqual({
      maxAgentsPerRun: 20,
      maxPlansPerRun: 4,
      maxWorkersPerPlan: 6,
      maxParallel: 2,
      maxStepsPerPlan: 30,
      maxScriptBytes: 32768,
      schemaMaxRetries: 3,
    });

    const overridden = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_WORKFLOW_MAX_AGENTS_PER_RUN: "11",
        DEEPFACTORY_WORKFLOW_MAX_PLANS: "5",
        DEEPFACTORY_WORKFLOW_MAX_WORKERS: "7",
        DEEPFACTORY_WORKFLOW_MAX_PARALLEL: "3",
        DEEPFACTORY_WORKFLOW_MAX_STEPS: "44",
        DEEPFACTORY_WORKFLOW_MAX_SCRIPT_BYTES: "12345",
        DEEPFACTORY_WORKFLOW_SCHEMA_MAX_RETRIES: "4",
      },
    });
    expect(overridden.workflow).toEqual({
      maxAgentsPerRun: 11,
      maxPlansPerRun: 5,
      maxWorkersPerPlan: 7,
      maxParallel: 3,
      maxStepsPerPlan: 44,
      maxScriptBytes: 12345,
      schemaMaxRetries: 4,
    });

    const empty = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_WORKFLOW_MAX_PARALLEL: "",
        DEEPFACTORY_WORKFLOW_MAX_STEPS: "  ",
      },
    });
    expect(empty.workflow).toEqual(fromYaml.workflow);
  });

  test("rejects unknown workflow keys and invalid env values", () => {
    const { runtimePath } = makeTempRuntime("  maxParallel: 2");
    for (const bad of [
      "  nope: 1",
      "  maxParallel: 0",
      "  maxParallel: -2",
      "  maxParallel: 1.5",
      "  maxParallel: lots",
    ]) {
      const { runtimePath: badPath } = makeTempRuntime(bad);
      expect(() =>
        resolveEffectiveRuntimeProfile({ factoryDir: SAMPLE_FACTORY, runtimePath: badPath, env: {} }),
      ).toThrow();
    }
    for (const value of ["0", "-1", "1.5", "abc"]) {
      expect(() =>
        resolveEffectiveRuntimeProfile({
          factoryDir: SAMPLE_FACTORY,
          runtimePath,
          env: { DEEPFACTORY_WORKFLOW_MAX_PARALLEL: value },
        }),
      ).toThrow();
    }
  });

  test("bootstrapRuntime exposes resolved workflow config for the engine, MCP tools and executor", async () => {
    const { dir, runtimePath } = makeTempRuntime("  maxParallel: 2");
    const rt = await bootstrapRuntime({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: { DEEPFACTORY_WORKFLOW_SCHEMA_MAX_RETRIES: "4" },
    });
    try {
      expect(rt.workflow).toEqual({ ...DEFAULT_WORKFLOW_CONFIG, maxParallel: 2, schemaMaxRetries: 4 });
    } finally {
      await rt.close();
    }
    expect(dir).toBeTruthy();
  });
});
