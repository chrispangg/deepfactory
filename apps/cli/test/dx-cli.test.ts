import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

function captureCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  return runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  }).then((code) => ({ code, stdout, stderr }));
}

describe("CLI developer experience", () => {
  test("--help starts with the local start path", async () => {
    const res = await captureCli(["--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Start here:");
    expect(res.stdout).toContain("deepfactory start");
    expect(res.stdout).toContain("deepfactory help [command]");
  });

  test("help <command> and <command> --help show command details", async () => {
    const viaHelp = await captureCli(["help", "start"]);
    const viaFlag = await captureCli(["start", "--help"]);
    expect(viaHelp.code).toBe(0);
    expect(viaFlag.code).toBe(0);
    expect(viaHelp.stdout).toContain("deepfactory start — Start the local Control Plane in one step");
    expect(viaFlag.stdout).toBe(viaHelp.stdout);

    const agentRun = await captureCli(["agent", "run", "--help"]);
    expect(agentRun.code).toBe(0);
    expect(agentRun.stdout).toContain("deepfactory agent run");
    expect(agentRun.stdout).toContain("--repo <target>");

    const agentRunViaHelp = await captureCli(["help", "agent", "run"]);
    expect(agentRunViaHelp.code).toBe(0);
    expect(agentRunViaHelp.stdout).toBe(agentRun.stdout);
  });

  test("unknown commands suggest the closest command", async () => {
    const top = await captureCli(["valdate"]);
    expect(top.code).toBe(1);
    expect(top.stderr).toContain("Unknown command 'valdate'. Did you mean 'validate'?");
    expect(top.stderr).toContain("deepfactory help <command>");

    const topic = await captureCli(["help", "agnt"]);
    expect(topic.code).toBe(1);
    expect(topic.stderr).toContain("Did you mean 'agent'?");
  });

  test("start explains what to do when no factory is found", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-dx-empty-"));
    try {
      const res = await captureCli(["start", dir]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`No factory.yaml found in ${dir}.`);
      expect(res.stderr).toContain("deepfactory start examples/sample-factory --harness mock --sandbox local");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("validate prints next steps after a valid factory", async () => {
    const res = await captureCli(["validate", SAMPLE_FACTORY]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Valid Open Factory Spec v0.2.0");
    expect(res.stdout).toContain("Next steps:");
    expect(res.stdout).toContain(`deepfactory inspect ${SAMPLE_FACTORY}`);
    expect(res.stdout).toContain(`deepfactory start ${SAMPLE_FACTORY}`);
  });

  test("work commands have their own --help without contacting a server", async () => {
    const res = await captureCli(["send", "--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('deepfactory send "<what to do>"');
    expect(res.stdout).toContain("Next:");
  });
});
