import { describe, expect, test } from "bun:test";
import {
  runWorkflowScript,
  WorkflowScriptCancelledError,
  type WorkflowScriptHost,
} from "../src/index.ts";

function host(overrides: Partial<WorkflowScriptHost> = {}): WorkflowScriptHost {
  return {
    onAgent: async (call, ordinal) => ({ call, ordinal }),
    onPhase: () => {},
    onLog: () => {},
    ...overrides,
  };
}

async function run(
  code: string,
  options: {
    args?: unknown;
    maxParallel?: number;
    maxSteps?: number;
    host?: WorkflowScriptHost;
    limits?: Parameters<typeof runWorkflowScript>[0]["limits"];
    signal?: AbortSignal;
  } = {},
) {
  return runWorkflowScript({
    code,
    args: options.args ?? {},
    maxParallel: options.maxParallel ?? 4,
    maxSteps: options.maxSteps ?? 20,
    host: options.host ?? host(),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

describe("workflow script runtime contract", () => {
  test("supports top-level await/return and JSON result, immutably exposing args", async () => {
    const result = await run(
      `
      const r = await agent({ prompt: "hello" });
      return { r, doubled: args.n + r.ordinal };
      `,
      { args: { n: 40, nested: { ok: true } } },
    );
    expect(result).toEqual({
      r: { call: { prompt: "hello" }, ordinal: 0 },
      doubled: 40,
    });

    // args is a deep-frozen copy: mutation throws and nothing leaks between runs.
    await expect(run(`args.n = 1; return args;`, { args: { n: 1 } })).rejects.toThrow(
      "read-only",
    );
    await expect(run(`args.nested.ok = false; return 1;`, { args: { nested: { ok: true } } })).rejects.toThrow(
      "read-only",
    );
    const ret = await run(`return args;`, { args: { nested: { ok: true } } });
    expect(ret).toEqual({ nested: { ok: true } });
  });

  test("agent() assigns ordinals in invocation order and parallel/pipeline keep input order", async () => {
    const started: string[] = [];
    const active = { current: 0, max: 0 };
    const custom = host({
      onAgent: async (call, ordinal) => {
        const prompt = (call as { prompt: string }).prompt;
        started.push(prompt);
        active.current++;
        active.max = Math.max(active.max, active.current);
        await Bun.sleep(prompt === "a" ? 25 : 5);
        active.current--;
        return { prompt, ordinal };
      },
    });
    const result = await run(
      `
      const first = agent({ prompt: "a" });
      const second = agent({ prompt: "b" });
      const both = await parallel([first, () => second]);
      const piped = await pipeline(["x", "y", "z"], async (item, index) => {
        const r = await agent({ prompt: item });
        return r.ordinal + ":" + index + ":" + item;
      });
      return { both, piped };
      `,
      { host: custom, maxParallel: 2 },
    ) as { both: Array<{ prompt: string; ordinal: number }>; piped: string[] };
    expect(result.both.map((entry) => entry.ordinal)).toEqual([0, 1]);
    expect(result.both.map((entry) => entry.prompt)).toEqual(["a", "b"]);
    expect(result.piped).toEqual(["2:0:x", "3:1:y", "4:2:z"]);
    // Host queue bounds concurrent child calls to maxParallel.
    expect(active.max).toBeLessThanOrEqual(2);
    expect(started).toContain("a");
    expect(started).toContain("z");
  });

  test("phase() and log() reach the host and are clamped", async () => {
    const phases: unknown[] = [];
    const logs: unknown[] = [];
    await run(
      `phase("analyze"); log("hello " + args.name); log("x".repeat(3000)); return null;`,
      {
        args: { name: "bob" },
        host: host({
          onPhase: (value) => phases.push(value),
          onLog: (value) => logs.push(value),
        }),
      },
    );
    expect(phases).toEqual(["analyze"]);
    expect(String(logs[0])).toBe("hello bob");
    expect(String(logs[1]).length).toBe(3000);
  });

  test("agent() errors reject into the script and can be caught", async () => {
    const custom = host({
      onAgent: async (call, ordinal) => {
        if (ordinal === 0) throw new Error("first failed");
        return "ok";
      },
    });
    const result = await run(
      `
      let caught = null;
      try { await agent({ prompt: "bad" }); } catch (err) { caught = err.message; }
      const next = await agent({ prompt: "good" });
      return { caught, next };
      `,
      { host: custom },
    );
    expect(result).toEqual({ caught: "first failed", next: "ok" });
    await expect(run(`await agent({ prompt: "bad" }); return 1;`, { host: custom })).rejects.toThrow(
      "first failed",
    );
  });

  test("enforces maxSteps on extra agent() calls", async () => {
    await expect(
      run(`await agent({ prompt: "1" }); await agent({ prompt: "2" }); return 1;`, { maxSteps: 1 }),
    ).rejects.toThrow("Workflow step limit reached");
  });

  test("only JSON values cross the host bridge", async () => {
    const bad = host({ onAgent: async () => 10n as unknown });
    await expect(run(`return await agent({ prompt: "x" });`, { host: bad })).rejects.toThrow(
      "not JSON-serializable",
    );
    await expect(run(`return () => 1;`)).rejects.toThrow("not JSON-serializable");
    await expect(run(`return await agent(() => 1);`)).rejects.toThrow("agent() argument");
  });
});

describe("workflow script determinism and sandbox", () => {
  const forbidden: Array<[string, string]> = [
    ["Date.now()", "Date"],
    ["new Date()", "Date"],
    ["Math.random()", "Math.random"],
    ["console.log('x')", "console"],
    ["process.env", "process"],
    ["fetch('https://example.com')", "fetch"],
    ["setTimeout(() => {}, 1)", "setTimeout"],
    ["require('node:fs')", "require"],
    ["import('node:fs')", "could not load module"],
    ["Bun.version", "Bun"],
  ];
  for (const [code, expected] of forbidden) {
    test(`rejects ${code}`, async () => {
      await expect(run(`return ${code};`)).rejects.toThrow(expected);
    });
  }

  test("syntax and runtime errors fail cleanly with a clear message", async () => {
    await expect(run(`return (;`)).rejects.toThrow("SyntaxError");
    await expect(run(`const x = 1; return x.y.z;`)).rejects.toThrow();
    await expect(run(`throw new Error("boom");`)).rejects.toThrow("boom");
  });

  test("interrupts infinite loops and enforces memory limits", async () => {
    await expect(
      run(`while (true) {}`, { limits: { maxSyncCpuMs: 100, maxCpuMs: 300 } }),
    ).rejects.toThrow("CPU time limit");
    await expect(
      run(`const a = []; while (true) { a.push("x".repeat(100000)); }`, {
        limits: { memoryLimitBytes: 1024 * 1024, maxSyncCpuMs: 2000, maxCpuMs: 5000 },
      }),
    ).rejects.toThrow();
  });

  test("honours cancellation while waiting on a host call", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const custom = host({
      onAgent: async () => {
        started.resolve();
        await Bun.sleep(5_000);
        return "late";
      },
    });
    const execution = run(`return await agent({ prompt: "slow" });`, {
      host: custom,
      signal: controller.signal,
    });
    await started.promise;
    controller.abort(new WorkflowScriptCancelledError("cancelled by test"));
    await expect(execution).rejects.toThrow("cancelled by test");
  });
});
