import { describe, expect, test } from "bun:test";
import { resolveRunAgent } from "../../../packages/core/src/harness-launch";
import {
  describeAgent,
  describeAgentPlan,
  describeOwnAgent,
  describeStagePlans,
  getAgentModel,
  getAgentName,
  planAgent,
  summarizeAgents,
} from "../src/lib/agents";
import { getSampleTaskDetail, SAMPLE_FACTORY, SAMPLE_TASKS } from "../src/lib/sample-data";
import type { FactoryInfo, WorkerSummary } from "../src/types/api";

const claude = { harnessType: "claude-code", model: "claude-opus-4-6" };
const sonnet = { harnessType: "claude-code", model: "claude-sonnet-4-6" };
const codex = { harnessType: "codex", model: "gpt-5-codex" };

describe("an agent's name", () => {
  test("is the product's, or the one runtime.yaml gives it", () => {
    expect(["claude-code", "codex", "opencode", "gemini-cli", "pi", "mock"].map(getAgentName)).toEqual([
      "Claude Code",
      "Codex",
      "OpenCode",
      "Gemini CLI",
      "Pi",
      "Practice agent",
    ]);
    expect(getAgentName("our-agent")).toBe("our-agent");
    expect(getAgentName("constructor")).toBe("constructor");
    expect(getAgentName("")).toBe("Unknown agent");
  });

  test("comes with the model it said it used, before the one asked for", () => {
    expect(describeAgent(claude)).toBe("Claude Code, claude-opus-4-6");
    expect(describeAgent({ ...claude, reportedModel: "claude-opus-4-6-20260205" })).toBe(
      "Claude Code, claude-opus-4-6-20260205",
    );
    expect(describeAgent({ harnessType: "codex" })).toBe("Codex");
  });

  test("never comes with a model for the practice agent, though earlier versions saved one", () => {
    expect(getAgentModel({ harnessType: "mock", model: "claude-opus-4-6" })).toBeUndefined();
  });
});

describe("a group of runs", () => {
  const describeAll = (agents: Parameters<typeof summarizeAgents>[0]) => {
    const summary = summarizeAgents(agents);
    return [summary?.label, ...agents.map((agent) => describeOwnAgent(agent, summary))];
  };

  test("says once what they share", () => {
    expect(describeAll([claude, claude])).toEqual([
      "Claude Code, claude-opus-4-6",
      undefined,
      undefined,
    ]);
    expect(summarizeAgents([])).toBeUndefined();
  });

  test("leaves out work that no agent did", () => {
    const merge = { ...codex, inputs: { hasNoAgent: true } };
    expect(describeAll([claude, merge])).toEqual(["Claude Code, claude-opus-4-6", undefined, undefined]);
    expect(describeAll([claude, sonnet, merge]).at(-1)).toBeUndefined();
  });

  test("doesn't set a stage apart only because it hasn't named its model yet", () => {
    const started = { ...claude, reportedModel: "claude-opus-4-6-20260205" };
    expect(summarizeAgents([started, claude])).toEqual({
      label: "Claude Code, claude-opus-4-6-20260205",
    });
    expect(summarizeAgents([started, sonnet])?.differsBy).toBe("model");
    expect(summarizeAgents([started, { harnessType: "claude-code" }])?.differsBy).toBe("model");
  });

  test("leaves only what differs to each run", () => {
    expect(describeAll([claude, codex])).toEqual([
      "Claude Code and Codex",
      "Claude Code, claude-opus-4-6",
      "Codex, gpt-5-codex",
    ]);
    expect(describeAll([claude, sonnet, { harnessType: "claude-code" }])).toEqual([
      "Claude Code",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "Model not known",
    ]);
  });
});

describe("what a new run will use", () => {
  const runtime = { state: "", artifacts: "", secrets: "", sandbox: "", harnesses: [] };
  const execution: Record<string, WorkerSummary["execution"]> = {
    claude: { kind: "harness", harness: { type: "claude-code", model: "claude-opus-4-6" } },
    codex: { kind: "harness", harness: { type: "codex", model: "gpt-5-codex" } },
    direct: { kind: "model", model: "claude-sonnet-4-6" },
  };
  const factory = {
    ...SAMPLE_FACTORY.factory,
    foreman: "claude",
    workers: Object.fromEntries(
      Object.entries(execution).map(([name, value]) => [
        name,
        { ...SAMPLE_FACTORY.factory.workers.foreman!, name, execution: value },
      ]),
    ),
  } as FactoryInfo;

  test("is what the server decides", () => {
    for (const worker of [undefined, "claude", "codex", "direct"]) {
      for (const defaultHarnessOverride of [undefined, "codex", "mock"]) {
        for (const harness of [undefined, "claude-code", "codex", "mock", "our-agent"]) {
          for (const model of [undefined, "my-model"]) {
            const planned = planAgent({
              factory,
              runtime: { ...runtime, defaultHarnessOverride },
              worker,
              harness,
              model,
            })!;
            const { harnessType, model: actual } = resolveRunAgent(
              { harness, model },
              factory.workers[worker ?? "claude"] as unknown as Parameters<typeof resolveRunAgent>[1],
              defaultHarnessOverride,
            );
            expect({ worker, ...planned }).toEqual({ worker, harnessType, model: actual });
          }
        }
      }
    }
  });

  test("isn't guessed when the server doesn't say if it overrides the factory", () => {
    expect(planAgent({ factory, runtime: undefined })).toBeUndefined();
    expect(planAgent({ factory, runtime: undefined, harness: "codex" })?.harnessType).toBe("codex");
    expect(describeAgentPlan(undefined)).toBe("The server doesn't say which agent it will use.");
  });

  test("uses the admin's stored defaults when nothing else picks an agent", () => {
    // A factory whose workers don't pin an agent, so the stored default decides.
    const bare = {
      ...factory,
      workers: Object.fromEntries(
        Object.values(factory.workers).map(({ execution: _execution, ...worker }) => [
          worker.name,
          worker,
        ]),
      ),
    } as FactoryInfo;
    const deepseek = {
      harness: "pi",
      provider: "deepseek" as const,
      model: "deepseek-flash",
      modelString: "deepseek/deepseek-flash",
    };

    expect(planAgent({ factory: bare, runtime, providerDefaults: deepseek })).toEqual({
      harnessType: "pi",
      model: "deepseek/deepseek-flash",
    });
    // Also without runtime info: the stored defaults alone are enough to plan.
    expect(planAgent({ factory: bare, runtime: undefined, providerDefaults: deepseek })).toEqual({
      harnessType: "pi",
      model: "deepseek/deepseek-flash",
    });
    // A harness asked for by name or by the server's override still wins, with its own model.
    expect(planAgent({ factory: bare, runtime, harness: "codex", providerDefaults: deepseek })).toEqual({
      harnessType: "codex",
      model: undefined,
    });
    expect(
      planAgent({
        factory: bare,
        runtime: { ...runtime, defaultHarnessOverride: "mock" },
        providerDefaults: deepseek,
      }),
    ).toEqual({ harnessType: "mock", model: undefined });
    // A model asked for by name wins over the stored one.
    expect(planAgent({ factory: bare, runtime, model: "my-model", providerDefaults: deepseek })).toEqual({
      harnessType: "pi",
      model: "my-model",
    });
    // The stored model is only for the stored harness.
    expect(
      planAgent({
        factory: bare,
        runtime,
        harness: "pi",
        providerDefaults: { ...deepseek, harness: "opencode" },
      }),
    ).toEqual({ harnessType: "pi", model: undefined });
    // Practice agent defaults carry no model.
    expect(
      planAgent({
        factory: bare,
        runtime,
        providerDefaults: { harness: "mock", provider: null, model: null, modelString: null },
      }),
    ).toEqual({ harnessType: "mock", model: undefined });
  });

  test("reads as a sentence", () => {
    expect(describeAgentPlan(claude)).toBe("Uses Claude Code with claude-opus-4-6.");
    expect(describeAgentPlan({ harnessType: "codex" })).toBe("Uses Codex with its default model.");
    expect(describeAgentPlan({ harnessType: "our-agent" })).toBe("Uses our-agent.");
    expect(describeAgentPlan({ harnessType: "mock" })).toBe(
      "Uses the practice agent, a dry run that changes nothing.",
    );
  });

  test("says a Blueprint's agent once, or which stages it has", () => {
    const plan = (...agents: Array<typeof claude | undefined>) =>
      describeStagePlans(agents.map((agent, index) => ({ label: `S${index + 1}`, agent })));
    expect(plan(claude, claude)).toBe("Uses Claude Code with claude-opus-4-6.");
    expect(plan(claude, codex, claude)).toBe(
      "Uses Claude Code with claude-opus-4-6 for S1 and S3, and Codex with gpt-5-codex for S2.",
    );
    expect(plan(claude, codex, claude, claude, claude, claude, claude)).toBe(
      "Uses Claude Code and Codex.",
    );
    expect(plan(claude, sonnet, claude, claude, claude, claude, claude)).toBe(
      "Uses Claude Code with different models.",
    );
    expect(plan(claude, undefined)).toBe("The server doesn't say which agent it will use.");
  });
});

test("sample tasks list the agents of their runs", () => {
  for (const { task, agents } of SAMPLE_TASKS) {
    const { runs } = getSampleTaskDetail(task.id)!;
    expect(summarizeAgents(agents!), task.id).toEqual(summarizeAgents(runs));
  }
});
