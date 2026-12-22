import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";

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
    const dir = mkdtempSync(join(tmpdir(), "specfoundry-cli-invalid-"));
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
    expect(worker.skills.map((s) => s.name)).toEqual(["git-hygiene", "test-evidence"]);
  });

  test("run executes a worker end-to-end in local sandbox with mock harness", async () => {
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

  test("doctor reports runtime and factory checks", async () => {
    const res = await captureCli(["doctor", SAMPLE_FACTORY]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("bun:");
    expect(res.stdout).toContain("factory-spec: acme-engineering");
    expect(res.stdout).toContain("secret:NPM_READ_TOKEN");
  });
});
