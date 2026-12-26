import { describe, expect, test } from "bun:test";
import { formatPrefixed, runAllTypechecks, runStep } from "../scripts/typecheck.ts";

describe("scripts/typecheck.ts", () => {
  test("prefixes every output line with the target name", () => {
    expect(formatPrefixed("root", "line one\nline two\n")).toBe("[root] line one\n[root] line two");
    expect(formatPrefixed("demo", "")).toBe("");
  });

  test("runs independent targets concurrently and reports prefixed errors on failure", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const start = performance.now();

    const { passed, results } = await runAllTypechecks(
      [
        () =>
          runStep({
            name: "fast-pass",
            command: [process.execPath, "-e", "await Bun.sleep(120);"],
            cwd: process.cwd(),
          }),
        () =>
          runStep({
            name: "slow-fail",
            command: [
              process.execPath,
              "-e",
              'await Bun.sleep(120); console.error("TS2322: bad type"); process.exit(2);',
            ],
            cwd: process.cwd(),
          }),
      ],
      {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      },
    );

    const elapsed = performance.now() - start;
    expect(passed).toBe(false);
    expect(results.map((r) => [r.name, r.exitCode])).toEqual([
      ["fast-pass", 0],
      ["slow-fail", 2],
    ]);
    // Both 120ms tasks ran concurrently rather than 240ms+ serially.
    expect(elapsed).toBeLessThan(230);
    expect(stdout.join("")).toContain("✓ fast-pass");
    expect(stderr.join("")).toContain("[slow-fail] TS2322: bad type");
    expect(stderr.join("")).toContain("[slow-fail] failed with exit code 2");
  });
});
