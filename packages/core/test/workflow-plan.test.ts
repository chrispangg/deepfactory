import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import type { WorkflowPlanGraph } from "@deepagentsdk/factory-protocol";
import {
  DEFAULT_WORKFLOW_CONFIG,
  MAX_WORKFLOW_ARGS_BYTES,
  computeWorkflowCallHash,
  parseWorkflowConfig,
  resolveWorkflowConfig,
  validateWorkflowAgentCall,
  validateWorkflowPlan,
  type ResolvedWorkflowConfig,
} from "../src/index.ts";

function sampleFactory(): CompiledFactory {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  return compiled.factory;
}

const factory = sampleFactory();
const baseConfig: ResolvedWorkflowConfig = { ...DEFAULT_WORKFLOW_CONFIG };
const ctx = {
  config: baseConfig,
  factory,
  harnesses: ["claude-code", "capture", "alt"],
  parentRun: { harnessType: "claude-code", model: "root-model", reasoningLevel: "low" },
};

function validWorker(name = "reviewer", extra: Record<string, unknown> = {}) {
  return {
    name,
    systemPrompt: `You are the ${name} worker.`,
    role: "review",
    ...extra,
  };
}

function validPlan(extra: Record<string, unknown> = {}) {
  return {
    workers: [validWorker()],
    code: "return await agent({ worker: 'reviewer', prompt: 'Review it' });",
    ...extra,
  };
}

describe("workflow config parsing and defaults", () => {
  test("defaults match spec §4.6", () => {
    expect(DEFAULT_WORKFLOW_CONFIG).toEqual({
      maxAgentsPerRun: 50,
      maxPlansPerRun: 8,
      maxWorkersPerPlan: 12,
      maxParallel: 4,
      maxStepsPerPlan: 50,
      maxScriptBytes: 65_536,
      schemaMaxRetries: 2,
    });
    expect(resolveWorkflowConfig(undefined)).toEqual(DEFAULT_WORKFLOW_CONFIG);
  });

  test("strict runtime.yaml parsing rejects unknown keys and invalid values", () => {
    expect(parseWorkflowConfig({ maxParallel: "2", schemaMaxRetries: 3 })).toEqual({
      maxParallel: 2,
      schemaMaxRetries: 3,
    });
    for (const bad of [
      { nope: 1 },
      { maxParallel: 0 },
      { maxParallel: -1 },
      { maxParallel: 1.5 },
      { maxParallel: "two" },
      { schemaMaxRetries: 0 },
      { maxScriptBytes: true },
      "not-an-object",
      [],
    ]) {
      expect(() => parseWorkflowConfig(bad)).toThrow();
    }
  });
});

describe("validateWorkflowPlan", () => {
  test("accepts a valid plan and applies clamped defaults", () => {
    const result = validateWorkflowPlan(validPlan(), ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.workers).toHaveLength(1);
    expect(result.plan.workers[0]).toMatchObject({
      name: "reviewer",
      role: "review",
      skills: [],
      applyChanges: false,
    });
    expect(result.plan.args).toEqual({});
    expect(result.plan.limits).toEqual({
      maxAgents: baseConfig.maxStepsPerPlan,
      maxParallel: baseConfig.maxParallel,
    });
  });

  test("clamps per-plan limits to server caps and remaining root-run budget", () => {
    const result = validateWorkflowPlan(
      validPlan({ limits: { maxAgents: 500, maxParallel: 99 } }),
      { ...ctx, existingAgentCount: 47 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // remaining = 50 - 47 = 3, maxStepsPerPlan = 50
    expect(result.plan.limits).toEqual({ maxAgents: 3, maxParallel: 4 });

    const smaller = validateWorkflowPlan(validPlan({ limits: { maxAgents: 2, maxParallel: 1 } }), ctx);
    expect(smaller.ok && smaller.plan.limits).toEqual({ maxAgents: 2, maxParallel: 1 });
  });

  test("rejects malformed plans with readable problems", () => {
    const cases: Array<[unknown, string]> = [
      [null, "must be an object"],
      [{ ...validPlan(), extra: true }, "Unknown workflow plan field 'extra'"],
      [{ workers: [], code: "return 1" }, "at least 1 worker"],
      [{ workers: [validWorker()], code: "" }, "code"],
      [{ workers: [validWorker()], code: "x".repeat(baseConfig.maxScriptBytes + 1) }, "maxScriptBytes"],
      [{ workers: [validWorker(), validWorker()], code: "return 1" }, "duplicate worker name"],
      [{ workers: [validWorker("foreman")], code: "return 1" }, "foreman"],
      [{ workers: [{ ...validWorker(), secrets: ["NPM_READ_TOKEN"] }], code: "return 1" }, "secrets"],
      [{ workers: [{ ...validWorker(), systemPrompt: "" }], code: "return 1" }, "systemPrompt"],
      [{ workers: [{ ...validWorker(), skills: ["missing-skill"] }], code: "return 1" }, "isn't in the factory snapshot"],
      [{ workers: [{ ...validWorker(), harness: "not-configured" }], code: "return 1" }, "isn't configured"],
      [{ workers: [{ ...validWorker(), role: "foreman" }], code: "return 1" }, "foreman"],
      [{ workers: Array.from({ length: baseConfig.maxWorkersPerPlan + 1 }, (_, i) => validWorker(`w${i}`)), code: "return 1" }, "maxWorkersPerPlan"],
      [validPlan({ limits: { maxAgents: 0 } }), "limits.maxAgents"],
      [validPlan({ limits: { maxAgents: 1.5 } }), "limits.maxAgents"],
      [validPlan({ limits: { maxParallel: -2 } }), "limits.maxParallel"],
      [validPlan({ limits: { nope: 1 } }), "Unknown workflow plan limit 'nope'"],
      [validPlan({ limits: "nope" }), "limits' must be an object"],
    ];
    for (const [input, expected] of cases) {
      const result = validateWorkflowPlan(input, ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(expected);
    }
  });

  test("rejects args that are not JSON-serializable or over 64 KiB", () => {
    const big = { text: "x".repeat(MAX_WORKFLOW_ARGS_BYTES) };
    const tooBig = validateWorkflowPlan(validPlan({ args: big }), ctx);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.problems.join(" ")).toContain("64 KiB");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const args of [circular, { fn: () => 1 }, 10n]) {
      const result = validateWorkflowPlan(validPlan({ args }), ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain("JSON-serializable");
    }
  });

  test("enforces per-root-run job and total agent caps", () => {
    const tooManyJobs = validateWorkflowPlan(validPlan(), {
      ...ctx,
      existingJobCount: baseConfig.maxPlansPerRun,
    });
    expect(tooManyJobs.ok).toBe(false);
    if (!tooManyJobs.ok) expect(tooManyJobs.problems.join(" ")).toContain("maxPlansPerRun");

    const exhausted = validateWorkflowPlan(validPlan(), {
      ...ctx,
      existingAgentCount: baseConfig.maxAgentsPerRun,
    });
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) expect(exhausted.problems.join(" ")).toContain("maxAgentsPerRun");
  });
});

describe("validateWorkflowAgentCall and call hash", () => {
  const workers = [
    {
      name: "reviewer",
      systemPrompt: "Review",
      role: "review" as const,
      skills: [],
      applyChanges: false,
    },
    {
      name: "implementer",
      systemPrompt: "Build",
      role: "implement" as const,
      skills: [],
      applyChanges: true,
    },
  ];

  test("normalizes defaults and applies worker applyChanges", () => {
    const plain = validateWorkflowAgentCall({ worker: "reviewer", prompt: "Check this" }, workers);
    expect(plain).toEqual({
      ok: true,
      call: { worker: "reviewer", prompt: "Check this", changes: "none" },
    });
    const apply = validateWorkflowAgentCall({ worker: "implementer", prompt: "Fix this" }, workers);
    expect(apply.ok && apply.call.changes).toBe("apply");
    const override = validateWorkflowAgentCall(
      { worker: "implementer", prompt: "Fix this", changes: "none", title: " Fix ", timeoutSec: 30 },
      workers,
    );
    expect(override).toEqual({
      ok: true,
      call: {
        worker: "implementer",
        prompt: "Fix this",
        title: "Fix",
        changes: "none",
        timeoutSec: 30,
      },
    });
  });

  test("rejects invalid calls", () => {
    const cases: Array<[unknown, string]> = [
      [null, "expects an object"],
      [{ worker: "reviewer" }, "prompt"],
      [{ worker: "missing", prompt: "x" }, "isn't in this plan"],
      [{ worker: "reviewer", prompt: "x".repeat(32_001) }, "32000"],
      [{ worker: "reviewer", prompt: "x", title: "t".repeat(121) }, "120"],
      [{ worker: "reviewer", prompt: "x", changes: "yes" }, "changes"],
      [{ worker: "reviewer", prompt: "x", timeoutSec: 4000 }, "timeoutSec"],
      [{ worker: "reviewer", prompt: "x", unknown: 1 }, "Unknown agent() field"],
      [{ worker: "reviewer", prompt: "x", schema: { type: "nope" } }, "Invalid response schema"],
    ];
    for (const [raw, expected] of cases) {
      const result = validateWorkflowAgentCall(raw, workers);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(expected);
    }
  });

  test("computes a stable call hash that changes with every field", () => {
    const base = {
      ordinal: 0,
      worker: "reviewer",
      prompt: "Review",
      title: "T",
      schema: { type: "object", properties: { a: { type: "string" } } },
      changes: "none" as const,
    };
    const hash = computeWorkflowCallHash(base);
    expect(hash).toHaveLength(64);
    // Schema key order doesn't change the hash.
    expect(
      computeWorkflowCallHash({
        ...base,
        schema: { properties: { a: { type: "string" } }, type: "object" },
      }),
    ).toBe(hash);
    expect(computeWorkflowCallHash({ ...base, ordinal: 1 })).not.toBe(hash);
    expect(computeWorkflowCallHash({ ...base, worker: "implementer" })).not.toBe(hash);
    expect(computeWorkflowCallHash({ ...base, prompt: "Review!" })).not.toBe(hash);
    expect(computeWorkflowCallHash({ ...base, title: "T2" })).not.toBe(hash);
    expect(computeWorkflowCallHash({ ...base, changes: "apply" })).not.toBe(hash);
    expect(
      computeWorkflowCallHash({ ...base, schema: { type: "object", properties: {} } }),
    ).not.toBe(hash);
  });
});


describe("workflow plan graph metadata", () => {
  const validGraph = (extra: Record<string, unknown> = {}): WorkflowPlanGraph => ({
    phases: [
      { id: "review", title: "Fan-out review" },
      { id: "apply", title: "Apply fix" },
    ],
    nodes: [
      { id: "review-a", worker: "reviewer", title: "Review A", phase: "review", kind: "agent" },
      { id: "review-b", worker: "reviewer", title: "Review B", phase: "review", kind: "agent", notes: "Second reviewer" },
      { id: "verify", worker: "verifier", title: "Verify", phase: "review", kind: "verify" },
      { id: "apply", worker: "fixer", title: "Apply", phase: "apply", kind: "revise" },
    ],
    edges: [
      { id: "a-apply", from: "review-a", to: "apply", kind: "next" },
      { id: "b-apply", from: "review-b", to: "apply", kind: "next" },
      { id: "verify-apply", from: "verify", to: "apply", kind: "revise", label: "confirmed" },
      { id: "apply-loop", from: "apply", to: "verify", kind: "loop" },
    ],
    ...extra,
  }) as WorkflowPlanGraph;
  const graphCtx = {
    ...ctx,
    factory: undefined,
    harnesses: ["claude-code", "mock"],
  };
  const graphPlan = (graph: unknown) => ({
    workers: [
      validWorker("reviewer", { role: "review" }),
      validWorker("verifier", { role: "verify" }),
      validWorker("fixer", { role: "implement" }),
    ],
    code: "return 1;",
    graph,
  });

  test("accepts valid declarative graph metadata and preserves it normalized", () => {
    const result = validateWorkflowPlan(graphPlan(validGraph()), graphCtx);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.graph).toEqual(validGraph());
  });

  test("rejects malformed, unsafe or unbounded graph metadata", () => {
    const cases: Array<[unknown, string]> = [
      ["not-an-object", "must be an object"],
      [validGraph({ extra: true }), "Unknown workflow graph field 'extra'"],
      [validGraph({ phases: [{ id: "review", title: "A" }, { id: "review", title: "B" }] }), "duplicated"],
      [validGraph({ phases: [{ id: "Bad ID", title: "A" }] }), ".id must match"],
      [validGraph({ phases: [{ id: "review", title: "" }] }), ".title"],
      [validGraph({ nodes: [] }), "at least 1 node"],
      [validGraph({ nodes: [{ id: "Bad ID", worker: "reviewer", title: "A" }] }), "nodes[0].id"],
      [validGraph({ nodes: [{ id: "a", worker: "reviewer", title: "A" }, { id: "a", worker: "fixer", title: "B" }] }), "duplicated"],
      [validGraph({ nodes: [{ id: "a", worker: "missing", title: "A" }] }), "unknown worker 'missing'"],
      [validGraph({ nodes: [{ id: "a", worker: "reviewer", title: "A", phase: "nope" }] }), "unknown phase 'nope'"],
      [validGraph({ nodes: [{ id: "a", worker: "reviewer", title: "A", kind: "bogus" }] }), ".kind"],
      [validGraph({ nodes: [{ id: "a", worker: "reviewer", title: "A", extra: true }] }), "Unknown graph node field 'extra'"],
      [validGraph({ nodes: [{ id: "a", worker: "reviewer", title: "A", notes: "x".repeat(241) }] }), ".notes"],
      [validGraph({ edges: [{ id: "e", from: "a", to: "a" }] }), "unknown node"],
      [validGraph({ edges: [
        { id: "e1", from: "review-a", to: "apply" },
        { id: "e1", from: "review-b", to: "apply" },
      ] }), "duplicated"],
      [validGraph({ edges: [{ id: "e1", from: "review-a", to: "missing" }] }), "unknown node 'missing'"],
      [validGraph({ edges: [{ id: "e1", from: "review-a", to: "verify", kind: "sideways" }] }), ".kind"],
      [validGraph({ edges: [{ id: "e1", from: "review-a", to: "apply", extra: true }] }), "Unknown graph edge field 'extra'"],
      [validGraph({ nodes: Array.from({ length: 49 }, (_, i) => ({ id: `n${i}`, worker: "reviewer", title: `Node ${i}` })) }), "over the 48-node limit"],
      [validGraph({
        phases: Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, title: "p".repeat(120) })),
        nodes: Array.from({ length: 48 }, (_, i) => ({ id: `n${i}`, worker: "reviewer", title: "x".repeat(120), notes: "y".repeat(240), phase: `p${i % 12}`, kind: "agent" })),
        edges: Array.from({ length: 96 }, (_, i) => ({ id: `e${i}`, from: "n0", to: "n1", label: "z".repeat(80), kind: "next" })),
      }), "byte"],
    ];
    for (const [graph, expected] of cases) {
      const result = validateWorkflowPlan(graphPlan(graph), graphCtx);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.problems.join("\n")).toContain(expected);
    }
  });

  test("accepts nodeId on agent() and checks it against graph nodes when supplied", () => {
    const workers = [
      { name: "reviewer", systemPrompt: "Review", role: "review" as const, skills: [], applyChanges: false },
    ] as unknown as Parameters<typeof validateWorkflowAgentCall>[1];
    const ok = validateWorkflowAgentCall(
      { worker: "reviewer", prompt: "Review it", nodeId: "review-a" },
      workers,
      new Set(["review-a"]),
    );
    expect(ok.ok && ok.call.nodeId).toBe("review-a");
    const missing = validateWorkflowAgentCall(
      { worker: "reviewer", prompt: "Review it", nodeId: "missing" },
      workers,
      new Set(["review-a"]),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.problems.join("\n")).toContain("isn't a node in this plan's graph");
    const bad = validateWorkflowAgentCall({ worker: "reviewer", prompt: "Review it", nodeId: "Bad ID" }, workers);
    expect(bad.ok).toBe(false);
  });
});
