import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertHarnessAdapterConformance } from "@deepagentsdk/factory-protocol";
import { MockHarnessAdapter } from "../src/index.ts";

describe("packages/adapter-harness-mock", () => {
  test("passes HarnessAdapter conformance suite and executes deterministically", async () => {
    const adapter = new MockHarnessAdapter();
    const lines = [
      JSON.stringify({ kind: "session_init", sessionId: "mock-session-1", harnessType: "mock" }),
      JSON.stringify({ kind: "assistant_text", text: "[mock] Completed: test" }),
      JSON.stringify({ kind: "run_completed", status: "succeeded", summary: "ok" }),
    ];
    await assertHarnessAdapterConformance(adapter, lines);

    const tmp = mkdtempSync(join(tmpdir(), "deepfactory-mock-harness-"));
    try {
      const spec = adapter.buildCommand({ prompt: "Run check", authEnv: {}, rootDir: tmp });
      const proc = Bun.spawnSync(spec.cmd, { cwd: tmp, stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      expect(existsSync(join(tmp, "run/factory/mock/session.json"))).toBe(true);

      const stdout = new TextDecoder().decode(proc.stdout);
      const parsed = stdout
        .split("\n")
        .map((l) => adapter.parseOutputLine(l))
        .filter((e) => e !== null);
      expect(parsed.some((e) => e.kind === "session_init")).toBe(true);
      expect(parsed.some((e) => e.kind === "run_completed")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
