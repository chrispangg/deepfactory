import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveInlineSubagentsConfig } from "@deepagentsdk/factory-core";
import { bootstrapRuntime, resolveEffectiveRuntimeProfile } from "../src/runtime.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const SAMPLE_FACTORY = resolve(REPO_ROOT, "examples/sample-factory");

const tempDirs: string[] = [];

function makeTempRuntime(inlineBlock = ""): { dir: string; runtimePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-inline-config-"));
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
      ...(inlineBlock ? ["inlineSubagents:", inlineBlock] : []),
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

describe("inline subagent runtime config and env overrides", () => {
  test("defaults to 10 concurrent inline subagents when unset", () => {
    const { runtimePath } = makeTempRuntime();
    const profile = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {},
    });
    expect(resolveInlineSubagentsConfig(profile.inlineSubagents)).toEqual({
      enabled: true,
      maxConcurrentPerRun: 10,
      maxPerRun: 24,
      timeoutMs: 600_000,
      maxSummaryChars: 4_000,
    });
  });

  test("env wins over runtime.yaml for every inlineSubagents setting", () => {
    const { runtimePath } = makeTempRuntime(
      [
        "  enabled: false",
        "  maxConcurrentPerRun: 4",
        "  maxPerRun: 30",
        "  timeoutMs: 120000",
        "  maxSummaryChars: 1000",
      ].join("\n"),
    );

    const fromYaml = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {},
    });
    expect(fromYaml.inlineSubagents).toEqual({
      enabled: false,
      maxConcurrentPerRun: 4,
      maxPerRun: 30,
      timeoutMs: 120000,
      maxSummaryChars: 1000,
    });

    const overridden = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_INLINE_SUBAGENTS_ENABLED: "true",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT: "3",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_PER_RUN: "12",
        DEEPFACTORY_INLINE_SUBAGENT_TIMEOUT_MS: "90000",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_SUMMARY_CHARS: "500",
      },
    });
    expect(overridden.inlineSubagents).toEqual({
      enabled: true,
      maxConcurrentPerRun: 3,
      maxPerRun: 12,
      timeoutMs: 90000,
      maxSummaryChars: 500,
    });

    // Empty values count as unset and keep the runtime.yaml setting.
    const empty = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_INLINE_SUBAGENTS_ENABLED: "",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT: "",
      },
    });
    expect(empty.inlineSubagents).toEqual(fromYaml.inlineSubagents);
  });

  test("floors env values and rejects invalid env values clearly", () => {
    const { runtimePath } = makeTempRuntime();
    const profile = resolveEffectiveRuntimeProfile({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_INLINE_SUBAGENTS_ENABLED: "no",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT: "0",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_PER_RUN: "2.9",
      },
    });
    expect(profile.inlineSubagents).toEqual({
      enabled: false,
      maxConcurrentPerRun: 1,
      maxPerRun: 2,
    });

    expect(() =>
      resolveEffectiveRuntimeProfile({
        factoryDir: SAMPLE_FACTORY,
        runtimePath,
        env: { DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT: "lots" },
      }),
    ).toThrow(/DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT/);
    expect(() =>
      resolveEffectiveRuntimeProfile({
        factoryDir: SAMPLE_FACTORY,
        runtimePath,
        env: { DEEPFACTORY_INLINE_SUBAGENTS_ENABLED: "sometimes" },
      }),
    ).toThrow(/DEEPFACTORY_INLINE_SUBAGENTS_ENABLED/);
  });

  test("bootstrapRuntime exposes the resolved inlineSubagents config", async () => {
    const { runtimePath } = makeTempRuntime("  maxConcurrentPerRun: 4");
    const rt = await bootstrapRuntime({
      factoryDir: SAMPLE_FACTORY,
      runtimePath,
      env: {
        DEEPFACTORY_INLINE_SUBAGENT_MAX_CONCURRENT: "3",
        DEEPFACTORY_INLINE_SUBAGENT_MAX_PER_RUN: "12",
      },
    });
    try {
      expect(rt.inlineSubagents).toEqual({
        enabled: true,
        maxConcurrentPerRun: 3,
        maxPerRun: 12,
        timeoutMs: 600_000,
        maxSummaryChars: 4_000,
      });
    } finally {
      await rt.close();
    }
  });
});
