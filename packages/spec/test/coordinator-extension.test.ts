import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileFactory } from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function compileWithCoordinator(topExtension: string, extraYaml = "") {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-coordinator-ext-"));
  tempDirs.push(dir);
  for (const [name, role] of [
    ["foreman", "workerRole: foreman\n"],
    ["builder", "workerRole: implement\n"],
    ["reviewer", "workerRole: verify\n"],
  ] as const) {
    mkdirSync(join(dir, "workers", name), { recursive: true });
    writeFileSync(
      join(dir, "workers", name, "worker.md"),
      `---\ndescription: The ${name}.\n${role}---\nWork.\n`,
    );
  }
  writeFileSync(
    join(dir, "factory.yaml"),
    `schemaVersion: "0.2.0"
name: coordinator-test
repositories: []
workerDefaults:
  harness: { type: pi, model: openrouter/deepseek/deepseek-v4.1-flash }
${topExtension}
${extraYaml}
`,
  );
  const result = compileFactory(dir);
  return {
    result,
    coordinator: result.ok ? result.factory.coordinator : undefined,
    messages: result.diagnostics.map(({ severity, code, message }) => `${severity} ${code}: ${message}`),
  };
}

describe("x-deepfactory.coordinator spec parsing and validation", () => {
  test("parses valid defaultDispatch, workers, and boardColumns with zero diagnostics", () => {
    const { result, coordinator, messages } = compileWithCoordinator(`
x-deepfactory:
  coordinator:
    defaultDispatch: auto
    workers: [builder, reviewer]
    boardColumns: [queued, in_progress, needs_you, in_review, done]
`);
    expect(result.ok).toBe(true);
    expect(messages).toEqual([]);
    expect(coordinator).toEqual({
      defaultDispatch: "auto",
      workers: ["builder", "reviewer"],
      boardColumns: ["queued", "in_progress", "needs_you", "in_review", "done"],
    });
  });

  test("omits coordinator field when x-deepfactory.coordinator is absent", () => {
    const { result, coordinator, messages } = compileWithCoordinator("");
    expect(result.ok).toBe(true);
    expect(messages).toEqual([]);
    expect(coordinator).toBeUndefined();
  });

  test("allows empty workers list (docs/research-only coordinator)", () => {
    const { result, coordinator, messages } = compileWithCoordinator(`
x-deepfactory:
  coordinator:
    defaultDispatch: worker
    workers: []
`);
    expect(result.ok).toBe(true);
    expect(messages).toEqual([]);
    expect(coordinator).toEqual({ defaultDispatch: "worker", workers: [] });
  });

  test("accepts all valid defaultDispatch values", () => {
    for (const mode of ["worker", "blueprint", "auto"] as const) {
      const { result, coordinator, messages } = compileWithCoordinator(`
x-deepfactory:
  coordinator:
    defaultDispatch: ${mode}
`);
      expect(result.ok).toBe(true);
      expect(messages).toEqual([]);
      expect(coordinator?.defaultDispatch).toBe(mode);
    }
  });

  for (const [label, extensionYaml, expectedSubstring] of [
    [
      "unknown worker name",
      `x-deepfactory:\n  coordinator:\n    workers: [builder, ghost]`,
      "worker 'ghost' is not declared in this factory",
    ],
    [
      "duplicate worker name",
      `x-deepfactory:\n  coordinator:\n    workers: [builder, builder]`,
      "worker 'builder' is listed more than once",
    ],
    [
      "blank worker name",
      `x-deepfactory:\n  coordinator:\n    workers: ["  "]`,
      "must be a non-empty worker name string",
    ],
    [
      "non-array workers",
      `x-deepfactory:\n  coordinator:\n    workers: builder`,
      "'workers' must be a list of declared worker names",
    ],
    [
      "invalid defaultDispatch",
      `x-deepfactory:\n  coordinator:\n    defaultDispatch: manual`,
      "'defaultDispatch' must be one of 'worker', 'blueprint', 'auto'",
    ],
    [
      "empty boardColumns",
      `x-deepfactory:\n  coordinator:\n    boardColumns: []`,
      "'boardColumns' must be a non-empty list of column names",
    ],
    [
      "blank boardColumn entry",
      `x-deepfactory:\n  coordinator:\n    boardColumns: [queued, "   "]`,
      "every entry in 'boardColumns' must be a non-empty string",
    ],
    [
      "duplicate boardColumns",
      `x-deepfactory:\n  coordinator:\n    boardColumns: [queued, done, queued]`,
      "board column 'queued' is listed more than once",
    ],
    [
      "non-mapping coordinator",
      `x-deepfactory:\n  coordinator: [builder]`,
      "must be a mapping",
    ],
  ] as const) {
    test(`rejects ${label}`, () => {
      const { result, messages } = compileWithCoordinator(extensionYaml);
      expect(result.ok).toBe(false);
      const errors = messages.filter((m) => m.startsWith("error INVALID_COORDINATOR_EXTENSION"));
      expect(errors.join("\n")).toContain(expectedSubstring);
    });
  }

  test("warns on unknown keys inside x-deepfactory.coordinator while preserving valid fields", () => {
    const { result, coordinator, messages } = compileWithCoordinator(`
x-deepfactory:
  coordinator:
    defaultDispatch: worker
    maxDailySpendUsd: 999
    maxWakesPerHour: 5000
`);
    expect(result.ok).toBe(true);
    expect(coordinator).toEqual({ defaultDispatch: "worker" });
    expect(messages).toContain(
      "warning UNKNOWN_EXTENSION_KEY: 'x-deepfactory.coordinator.maxDailySpendUsd' on the factory is unknown, so it's ignored.",
    );
    expect(messages).toContain(
      "warning UNKNOWN_EXTENSION_KEY: 'x-deepfactory.coordinator.maxWakesPerHour' on the factory is unknown, so it's ignored.",
    );
  });

  test("warns with location hint when x-deepfactory.coordinator is placed on blueprint", () => {
    const { result, messages } = compileWithCoordinator(
      "",
      `blueprint:
  worker: foreman
  x-deepfactory:
    coordinator:
      defaultDispatch: worker
  start: { to: work }
  stages:
    work: { worker: builder, prompt: Build it, to: end }`,
    );
    expect(result.ok).toBe(true);
    expect(messages.join("\n")).toContain("It belongs at the top level of 'factory.yaml'.");
  });

  test("examples/starter-project compiles cleanly with zero diagnostics and Gear 1 defaults", () => {
    const starterDir = resolve(import.meta.dir, "../../../examples/starter-project");
    const compiled = compileFactory(starterDir);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.diagnostics).toEqual([]);
    expect(compiled.factory.name).toBe("starter-project");
    expect(compiled.factory.repositories).toEqual([]);
    expect(compiled.factory.secrets).toEqual([]);
    expect(compiled.factory.blueprint).toBeUndefined();
    expect(compiled.factory.foreman).toBe("foreman");
    expect(Object.keys(compiled.factory.workers).sort()).toEqual(["builder", "foreman", "reviewer"]);
    expect(compiled.factory.workers.builder?.spawnableBy).toEqual(["foreman"]);
    expect(compiled.factory.workers.reviewer?.spawnableBy).toEqual(["foreman"]);
    expect(compiled.factory.workers.builder?.execution).toEqual({
      kind: "harness",
      harness: {
        type: "pi",
        model: "openrouter/deepseek/deepseek-v4.1-flash",
        reasoningLevel: "medium",
        auth: { source: "environment" },
      },
    });
    expect(compiled.factory.coordinator).toEqual({
      defaultDispatch: "worker",
      workers: ["builder", "reviewer"],
      boardColumns: ["queued", "in_progress", "needs_you", "in_review", "done"],
    });
  });
});
