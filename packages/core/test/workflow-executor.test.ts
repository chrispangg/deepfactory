import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory, type CompiledFactory } from "@deepagentsdk/factory-spec";
import type {
  CodeForgeAdapter,
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  NormalizedEvent,
} from "@deepagentsdk/factory-protocol";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  computeWorkflowCallHash,
  createRunScopedToken,
  MultiAgentMcpServer,
  RunWorkerPool,
  startControlPlaneServer,
  cancelWorkflowJob,
  WorkflowExecutor,
  workflowStepExternalRef,
  type ResolvedWorkflowConfig,
} from "../src/index.ts";

const SECRET = "workflow-secret-value-1234";
const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  cleanups.length = 0;
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function runGit(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const AGENT_SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const bridge = JSON.parse(fs.readFileSync(process.env.BRIDGE, "utf8"));
const prompt = process.env.PROMPT || "";
const controlDir = process.env.WORKFLOW_CONTROL_DIR;
const say = (value) => console.log(JSON.stringify({ kind: "assistant_text", text: value }));
const finish = (status, summary) => {
  if (summary !== undefined) say(summary);
  console.log(JSON.stringify({ kind: "run_completed", status, ...(summary !== undefined ? { summary } : {}) }));
};
const call = async (name, args = {}) => {
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...bridge.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const { result } = await res.json();
  return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
};
const readCounter = (key) => {
  if (!controlDir) return 0;
  const file = path.join(controlDir, "counter-" + key + ".txt");
  const value = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  const next = value + 1;
  fs.writeFileSync(file, String(next));
  return next;
};
const startTiming = (key) => {
  if (!controlDir) return null;
  const id = key + "-" + process.pid + "-" + Math.random().toString(36).slice(2);
  fs.writeFileSync(path.join(controlDir, "timing-start-" + id + ".json"), JSON.stringify({ key, id, at: Date.now() }));
  return id;
};
const endTiming = (id) => {
  if (!controlDir || !id) return;
  fs.writeFileSync(path.join(controlDir, "timing-end-" + id + ".json"), JSON.stringify({ id, at: Date.now() }));
};
(async () => {
  try {
    if (prompt.startsWith("ROOT_WORKFLOW ")) {
      const payload = JSON.parse(prompt.slice("ROOT_WORKFLOW ".length));
      const outputs = [];
      for (const plan of payload.plans) {
        const started = await call("run_workflow", plan);
        if (started.error) {
          outputs.push({ error: started.error });
          continue;
        }
        const waited = await call("wait_for_workflow", {
          jobId: started.jobId,
          timeoutSec: payload.timeoutSec ?? 30,
        });
        outputs.push({ started, waited });
      }
      let files = null;
      if (Array.isArray(payload.checkFiles)) {
        files = {};
        for (const file of payload.checkFiles) {
          files[file] = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        }
      }
      finish("succeeded", JSON.stringify({ outputs, files }));
      return;
    }

    let summary = "done";
    let sleepMs = 0;
    let timingId = null;
    let failNow = false;
    const writeFile = (relative, content) => {
      const target = path.resolve(process.cwd(), relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };

    const retrying = prompt.startsWith("Your previous final reply did not satisfy");
    if (retrying) {
      if (prompt.includes("SCHEMA_ALWAYS_BAD")) summary = "still not json";
      else summary = JSON.stringify({ verdict: "approve" });
    } else if (prompt.includes("SCHEMA_RETRY_OK")) {
      summary = "not json yet";
    } else if (prompt.includes("SCHEMA_ALWAYS_BAD")) {
      summary = "not json at all";
    }

    for (const line of prompt.split("\n")) {
      if (line.startsWith("SLEEP ")) sleepMs = Number(line.slice("SLEEP ".length));
      else if (line.startsWith("FILE ")) {
        const rest = line.slice("FILE ".length);
        const at = rest.indexOf("=");
        writeFile(rest.slice(0, at), rest.slice(at + 1));
      } else if (line.startsWith("RETURN ")) summary = line.slice("RETURN ".length);
      else if (line.startsWith("COUNTER ")) {
        const key = line.slice("COUNTER ".length).trim();
        summary = readCounter(key) >= 3 ? "pass" : "fail";
      } else if (line.startsWith("RECORD_TIMING ")) {
        const key = line.slice("RECORD_TIMING ".length).trim();
        timingId = startTiming(key);
        // Wait for the other parallel worker even on a slow sandbox host.
        const deadline = Date.now() + 5000;
        while (fs.readdirSync(controlDir).filter(name => name.startsWith("timing-start-" + key + "-")).length < 2) {
          if (Date.now() >= deadline) throw new Error("Second worker never started");
          await Bun.sleep(10);
        }
      } else if (line.startsWith("FAIL_NOW")) failNow = true;
    }
    if (sleepMs > 0) await Bun.sleep(sleepMs);
    endTiming(timingId);
    if (failNow) {
      finish("failed", "forced child failure");
      return;
    }
    finish("succeeded", summary);
  } catch (err) {
    finish("failed", "HARNESS_ERROR: " + (err && err.message ? err.message : String(err)));
  }
})();
`;

class WorkflowHarness implements HarnessAdapter {
  readonly type = "workflow-script";
  readonly sessionStatePaths: string[] = [];
  constructor(private readonly controlDir: string) {}

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const bridge = ctx.mcpServers["deepfactory-agents"];
    return {
      "/run/factory/workflow-script/bridge.json": JSON.stringify(bridge ?? {}),
    };
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    return {
      cmd: [process.execPath, "-e", AGENT_SCRIPT],
      env: {
        ...req.authEnv,
        PROMPT: req.prompt,
        BRIDGE: `${req.rootDir}/run/factory/workflow-script/bridge.json`,
        WORKFLOW_CONTROL_DIR: this.controlDir,
      },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as NormalizedEvent;
      return typeof parsed.kind === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
}

const REVIEWER = {
  name: "reviewer",
  systemPrompt: "You review changes carefully.",
  role: "review" as const,
  applyChanges: false,
};
const IMPLEMENTER = {
  name: "implementer",
  systemPrompt: "You implement changes carefully.",
  role: "implement" as const,
  applyChanges: true,
};
const CHECKER = {
  name: "checker",
  systemPrompt: "You check whether work is complete.",
  role: "verify" as const,
  applyChanges: false,
};

function rootPrompt(payload: Record<string, unknown>): string {
  return `ROOT_WORKFLOW ${JSON.stringify(payload)}`;
}

function sampleFactory(): CompiledFactory {
  const compiled = compileFactory(resolve(import.meta.dir, "../../../examples/sample-factory"));
  if (!compiled.ok) throw new Error("sample-factory failed to compile");
  return compiled.factory;
}

interface SetupOptions {
  concurrency?: number;
  workflowConfig?: Partial<ResolvedWorkflowConfig>;
  budgets?: Record<string, unknown>;
  /** Seed jobs/steps by hand before starting the worker pool + executor. */
  manual?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-workflow-exec-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const controlDir = join(dir, "control");
  mkdirSync(controlDir);

  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  mkdirSync(remote);
  mkdirSync(seed);
  runGit(remote, "init", "--bare", "--initial-branch=main");
  runGit(seed, "init", "--initial-branch=main");
  runGit(seed, "config", "user.name", "Fixture");
  runGit(seed, "config", "user.email", "fixture@example.com");
  writeFileSync(join(seed, "README.md"), "one\ntwo\nthree\n");
  runGit(seed, "add", ".");
  runGit(seed, "commit", "-m", "Initial commit");
  runGit(seed, "push", remote, "main");

  const factory = sampleFactory();
  for (const worker of Object.values(factory.workers)) {
    worker.secrets = ["NPM_READ_TOKEN"];
    worker.networkPolicy = null;
  }
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: { NPM_READ_TOKEN: SECRET } });
  const harness = new WorkflowHarness(controlDir);
  const harnesses = { "workflow-script": harness };
  const codeForge = {
    forge: "github",
    getCloneUrl: () => remote,
    resolveGitAuthHeaders: async () => ({}),
    createOrUpdatePullRequest: async () => ({
      number: 1,
      url: "https://example.com/pull/1",
      state: "draft",
      created: true,
    }),
  } as unknown as CodeForgeAdapter;

  const workflowConfig: ResolvedWorkflowConfig = {
    maxAgentsPerRun: 50,
    maxPlansPerRun: 8,
    maxWorkersPerPlan: 12,
    maxParallel: 4,
    maxStepsPerPlan: 50,
    maxScriptBytes: 65_536,
    schemaMaxRetries: 2,
    ...options.workflowConfig,
  };
  const live: Array<{ runId: string; event: NormalizedEvent; seq?: number }> = [];
  const engine = new CloudAgentRunEngine({
    onRunEvent: (runId, event, { seq }) => { live.push({ runId, event, seq }); },
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "workflow-script",
    codeForges: { github: codeForge },
    concurrency: options.concurrency ?? 4,
    leaseTtlMs: 5_000,
    ...(options.budgets ? { budgets: options.budgets as never } : {}),
    schemaMaxRetries: workflowConfig.schemaMaxRetries,
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    codeForges: { github: codeForge },
    runEngine: engine,
  });
  const workerPool = new RunWorkerPool({
    engine,
    stateStore,
    pollIntervalMs: 20,
    leaseTtlMs: 5_000,
  });
  const executor = new WorkflowExecutor({
    stateStore,
    runEngine: engine,
    config: workflowConfig,
    leaseTtlMs: 5_000,
    pollIntervalMs: 20,
    childPollIntervalMs: 20,
    scriptLimits: { maxSyncCpuMs: 2_000, maxCpuMs: 10_000 },
  });
  const server = startControlPlaneServer({
    factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine: engine,
    workerPool,
    workflowExecutor: executor,
    workflowConfig,
    secretProvider,
    enableCron: false,
    enableWorker: !options.manual,
    host: "127.0.0.1",
    port: 0,
    mcpTokenSecret: "workflow-test-secret",
  });
  cleanups.push(() => server.stop(true));

  const repo = {
    codeForge: "github" as const,
    owner: "acme",
    name: "app",
    baseBranch: "main",
    autoCreatePr: false,
  };

  const startRoot = async (payload: Record<string, unknown>) => {
    const { run } = await engine.enqueueRun({
      prompt: rootPrompt(payload),
      worker: "foreman",
      repo,
    });
    return run.id;
  };

  const settle = async (runId: string, timeoutMs = 30_000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const run = (await stateStore.getRun(runId))!;
      if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
        const events = await stateStore.listEvents({ runId });
        return { run, events };
      }
      await Bun.sleep(20);
    }
    throw new Error(`Run ${runId} did not settle in ${timeoutMs}ms`);
  };

  const runRoot = async (payload: Record<string, unknown>) => {
    const runId = await startRoot(payload);
    const settled = await settle(runId);
    const summary = settled.run.outputs?.summary;
    let parsed: any = null;
    try {
      parsed = typeof summary === "string" ? JSON.parse(summary) : null;
    } catch {
      parsed = null;
    }
    return { runId, ...settled, summary, parsed, base: `http://127.0.0.1:${server.port}` };
  };

  const timingConcurrency = (key: string): number => {
    const starts = readdirSync(controlDir)
      .filter((name) => name.startsWith(`timing-start-${key}-`))
      .map((name) => JSON.parse(readFileSync(join(controlDir, name), "utf8")) as { id: string; at: number });
    const ends = new Map(
      readdirSync(controlDir)
        .filter((name) => name.startsWith(`timing-end-${key}-`))
        .map((name) => JSON.parse(readFileSync(join(controlDir, name), "utf8")) as { id: string; at: number })
        .map((record) => [record.id, record.at] as const),
    );
    const points: Array<[number, number]> = [];
    for (const start of starts) {
      const end = ends.get(start.id);
      if (end !== undefined) points.push([start.at, 1], [end, -1]);
    }
    points.sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
    let current = 0;
    let max = 0;
    for (const [, delta] of points) {
      current += delta;
      max = Math.max(max, current);
    }
    return max;
  };

  const startWorkers = () => {
    workerPool.start();
    executor.start();
  };

  return {
    dir,
    live,
    controlDir,
    remote,
    factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    engine,
    orchestrator,
    workerPool,
    executor,
    server,
    repo,
    workflowConfig,
    startRoot,
    settle,
    runRoot,
    timingConcurrency,
    startWorkers,
  };
}

describe("workflow executor integration", () => {
  test("foreman run_workflow fans out separate child runs, persists steps, emits events and exposes workflowJobs", async () => {
    const env = await setup();
    const plan = {
      workers: [REVIEWER, CHECKER],
      code: `
        phase("review");
        log("starting reviews");
        const reviews = await parallel([
          agent({ worker: "reviewer", prompt: "RETURN ok-a", title: "Review A", nodeId: "review-a" }),
          agent({ worker: "reviewer", prompt: "RETURN ok-b", title: "Review B", nodeId: "review-b" }),
        ]);
        const verify = await agent({ worker: "checker", prompt: "RETURN verified", title: "Verify", nodeId: "verify" });
        return { reviews, verify };
      `,
      limits: { maxParallel: 2 },
      graph: {
        phases: [{ id: "review", title: "Fan-out review" }],
        nodes: [
          { id: "review-a", worker: "reviewer", title: "Review A", phase: "review" },
          { id: "review-b", worker: "reviewer", title: "Review B", phase: "review" },
          { id: "verify", worker: "checker", title: "Verify", phase: "review", kind: "verify" },
        ],
        edges: [
          { id: "a-verify", from: "review-a", to: "verify" },
          { id: "b-verify", from: "review-b", to: "verify" },
        ],
      },
    };
    const result = await env.runRoot({ plans: [plan] });
    expect(result.run.status).toBe("succeeded");
    expect(result.parsed.outputs).toHaveLength(1);
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("completed");
    expect(waited.result).toEqual({ reviews: ["ok-a", "ok-b"], verify: "verified" });

    const jobs = await env.stateStore.listWorkflowJobsForRun(result.runId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ planRevision: 1, status: "completed" });
    expect(jobs[0]!.graph?.nodes.map((node) => node.id)).toEqual(["review-a", "review-b", "verify"]);
    const steps = await env.stateStore.listWorkflowSteps(jobs[0]!.id);
    expect(steps.map((step) => step.nodeId)).toEqual(["review-a", "review-b", "verify"]);
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(steps.map((step) => step.result)).toEqual(["ok-a", "ok-b", "verified"]);
    const childIds = steps.map((step) => step.childRunId!);
    expect(new Set(childIds).size).toBe(3);

    const children = await env.stateStore.listRuns({ parentRunId: result.runId, limit: 100 });
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.parentRunId).toBe(result.runId);
      expect(child.triggerSource).toBe(`workflow:${jobs[0]!.id}`);
      expect(child.inputs?.dynamicWorker).toMatchObject({ jobId: jobs[0]!.id });
      expect(child.status).toBe("succeeded");
    }

    // Event kinds persisted on the root run and exposed on the events API.
    const completion = ({ event }: { event: NormalizedEvent }) =>
      event.kind === "workflow_step_completed" || event.kind === "workflow_job_completed";
    const durable = result.events.filter(completion);
    expect(durable).toHaveLength(4);
    expect(env.live.filter(completion)).toEqual(durable.map(({ event, seq }) => ({ runId: result.runId, event, seq })));
    const kinds = new Set(
      result.events.map((record) => record.event.kind),
    );
    for (const kind of [
      "workflow_job_started",
      "workflow_phase",
      "workflow_log",
      "workflow_step_started",
      "workflow_step_completed",
      "workflow_job_completed",
    ]) {
      expect(kinds.has(kind as never)).toBe(true);
    }

    const detailRes = await fetch(`${result.base}/api/v1/runs/${result.runId}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as any;
    expect(detail.workflowJobs).toHaveLength(1);
    expect(detail.workflowJobs[0]).toMatchObject({
      id: jobs[0]!.id,
      planRevision: 1,
      status: "completed",
      script: plan.code,
      graph: plan.graph,
    });
    expect(detail.workflowJobs[0].workers).toHaveLength(2);
    expect(detail.workflowJobs[0].steps).toHaveLength(3);
    expect(detail.workflowJobs[0].steps[0]).toMatchObject({
      ordinal: 0,
      workerName: "reviewer",
      nodeId: "review-a",
      status: "succeeded",
    });

    // SSE stream replays the workflow events for the root run.
    const controller = new AbortController();
    const streamRes = await fetch(`${result.base}/api/v1/runs/${result.runId}/stream?schema=2`, {
      signal: controller.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !text.includes("workflow_job_completed")) {
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(200).then(() => null),
      ]);
      if (chunk && !chunk.done) text += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    expect(text).toContain("workflow_job_started");
    expect(text).toContain("workflow_job_completed");
  });

  test("the script observes a winning cancellation even when the child succeeded", async () => {
    const env = await setup();
    const commit = env.stateStore.commitWorkflowStep.bind(env.stateStore);
    env.stateStore.commitWorkflowStep = async (input) => {
      if (input.status === "succeeded") {
        // Interleave another writer after the child finishes but before the executor commits.
        await commit({ ...input, status: "cancelled", error: "cancelled first" });
      }
      return commit(input);
    };
    const result = await env.runRoot({ plans: [{
      workers: [REVIEWER],
      code: 'return await agent({ worker: "reviewer", prompt: "RETURN late" });',
    }] });
    const [job] = await env.stateStore.listWorkflowJobsForRun(result.runId);
    expect(job?.status).toBe("failed");
    expect(job?.error).toContain("cancelled first");
    expect(job?.result).toBeUndefined();
    expect(result.events.filter(({ event }) => event.kind === "workflow_step_completed")).toHaveLength(1);
  }, 30_000);

  test("wait_for_workflow lends the foreman's slot at worker concurrency 1", async () => {
    const env = await setup({ concurrency: 1 });
    const plan = {
      workers: [REVIEWER],
      code: `const a = await agent({ worker: "reviewer", prompt: "RETURN lent" }); return a;`,
    };
    const result = await env.runRoot({ plans: [plan] });
    expect(result.run.status).toBe("succeeded");
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("completed");
    expect(waited.result).toBe("lent");
    const children = await env.stateStore.listRuns({ parentRunId: result.runId, limit: 100 });
    expect(children).toHaveLength(1);
    expect(children[0]!.status).toBe("succeeded");
  });

  test("sequential apply merges child changes into the root workspace", async () => {
    const env = await setup();
    const plan = {
      workers: [IMPLEMENTER],
      code: `
        const a = await agent({ worker: "implementer", prompt: "FILE alpha.txt=one", title: "Alpha" });
        const b = await agent({ worker: "implementer", prompt: "FILE beta.txt=two", title: "Beta" });
        return { a, b };
      `,
      limits: { maxParallel: 1 },
    };
    const result = await env.runRoot({ plans: [plan], checkFiles: ["alpha.txt", "beta.txt"] });
    expect(result.run.status).toBe("succeeded");
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("completed");
    expect(waited.result).toEqual({ a: "done", b: "done" });
    expect(result.parsed.files).toEqual({ "alpha.txt": "one", "beta.txt": "two" });
    const jobs = await env.stateStore.listWorkflowJobsForRun(result.runId);
    const steps = await env.stateStore.listWorkflowSteps(jobs[0]!.id);
    expect(steps.map((step) => step.changes)).toEqual(["apply", "apply"]);
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
  });

  test("parallel applies are serialized by ordinal and a conflict fails the step with the file list", async () => {
    const env = await setup();
    const plan = {
      workers: [IMPLEMENTER],
      code: `
        const [a, b] = await parallel([
          agent({ worker: "implementer", prompt: "SLEEP 400\\nFILE shared.txt=A", title: "Slow A" }),
          agent({ worker: "implementer", prompt: "FILE shared.txt=B", title: "Fast B" }),
        ]);
        return { a, b };
      `,
      limits: { maxParallel: 2 },
    };
    const result = await env.runRoot({ plans: [plan], checkFiles: ["shared.txt"] });
    expect(result.run.status).toBe("succeeded");
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("failed");
    expect(waited.error).toContain("shared.txt");
    expect(waited.error).toContain("Nothing was applied");
    // Ordinal 0 applied first (A); ordinal 1 then conflicted, leaving A in place.
    expect(result.parsed.files["shared.txt"]).toBe("A");
    const jobs = await env.stateStore.listWorkflowJobsForRun(result.runId);
    const steps = await env.stateStore.listWorkflowSteps(jobs[0]!.id);
    expect(steps[0]).toMatchObject({ ordinal: 0, status: "succeeded" });
    expect(steps[1]!.status).toBe("failed");
    expect(steps[1]!.error).toContain("shared.txt");
  });

  test("loop-until-check-passes starts a new child run per attempt and returns the passing result", async () => {
    const env = await setup();
    const plan = {
      workers: [CHECKER],
      code: `
        let last = "fail";
        for (let attempt = 1; attempt <= 5; attempt++) {
          last = await agent({ worker: "checker", prompt: "COUNTER loop-until-pass" });
          if (last === "pass") return { attempts: attempt };
        }
        return { attempts: 0, last };
      `,
    };
    const result = await env.runRoot({ plans: [plan] });
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("completed");
    expect(waited.result).toEqual({ attempts: 3 });
    const children = await env.stateStore.listRuns({ parentRunId: result.runId, limit: 100 });
    expect(children).toHaveLength(3);
    const jobs = await env.stateStore.listWorkflowJobsForRun(result.runId);
    expect((await env.stateStore.listWorkflowSteps(jobs[0]!.id)).map((s) => s.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  });

  test("responseSchema retries the same child run then succeeds with structuredOutput", async () => {
    const env = await setup();
    const schema = {
      type: "object",
      required: ["verdict"],
      additionalProperties: false,
      properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
      title: "SCHEMA_RETRY_OK",
    };
    const plan = {
      workers: [REVIEWER],
      code: `
        const out = await agent({ worker: "reviewer", prompt: "SCHEMA_RETRY_OK", schema: ${JSON.stringify(schema)} });
        return out;
      `,
    };
    const result = await env.runRoot({ plans: [plan] });
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("completed");
    expect(waited.result).toEqual({ verdict: "approve" });
    const children = await env.stateStore.listRuns({ parentRunId: result.runId, limit: 100 });
    expect(children).toHaveLength(1);
    expect(children[0]!.outputs?.structuredOutput).toEqual({ verdict: "approve" });
    expect(children[0]!.inputs?.responseSchema).toEqual(schema);
    const messages = await env.stateStore.listRunMessages(children[0]!.id);
    expect(messages).toHaveLength(2);
  });

  test("responseSchema exhaustion fails the child with RESPONSE_SCHEMA_INVALID and the step/job fail", async () => {
    const env = await setup({ workflowConfig: { schemaMaxRetries: 1 } });
    const schema = {
      type: "object",
      required: ["verdict"],
      properties: { verdict: { type: "string" } },
      title: "SCHEMA_ALWAYS_BAD",
    };
    const plan = {
      workers: [REVIEWER],
      code: `
        const out = await agent({ worker: "reviewer", prompt: "SCHEMA_ALWAYS_BAD", schema: ${JSON.stringify(schema)} });
        return out;
      `,
    };
    const result = await env.runRoot({ plans: [plan] });
    const waited = result.parsed.outputs[0].waited;
    expect(waited.status).toBe("failed");
    expect(waited.error).toContain("RESPONSE_SCHEMA_INVALID");
    const children = await env.stateStore.listRuns({ parentRunId: result.runId, limit: 100 });
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ status: "failed", errorCode: "RESPONSE_SCHEMA_INVALID" });
    const jobs = await env.stateStore.listWorkflowJobsForRun(result.runId);
    expect(jobs[0]!.status).toBe("failed");
    expect(jobs[0]!.error).toContain("RESPONSE_SCHEMA_INVALID");
    const steps = await env.stateStore.listWorkflowSteps(jobs[0]!.id);
    expect(steps[0]!.status).toBe("failed");
    expect(steps[0]!.error).toContain("RESPONSE_SCHEMA_INVALID");
  });

  test("caps maxParallel, maxStepsPerPlan, plan maxAgents and maxAgentsPerRun", async () => {
    // maxParallel bounds concurrent child runs (4 parallel calls, server cap 2).
    const envParallel = await setup({ workflowConfig: { maxParallel: 2 } });
    const parallelPlan = {
      workers: [REVIEWER],
      code: `
        const results = await parallel([
          agent({ worker: "reviewer", prompt: "RECORD_TIMING mp\\nSLEEP 300\\nRETURN one" }),
          agent({ worker: "reviewer", prompt: "RECORD_TIMING mp\\nSLEEP 300\\nRETURN two" }),
          agent({ worker: "reviewer", prompt: "RECORD_TIMING mp\\nSLEEP 300\\nRETURN three" }),
          agent({ worker: "reviewer", prompt: "RECORD_TIMING mp\\nSLEEP 300\\nRETURN four" }),
        ]);
        return results;
      `,
      limits: { maxParallel: 10 },
    };
    const parallelResult = await envParallel.runRoot({ plans: [parallelPlan] });
    expect(parallelResult.parsed.outputs[0].waited.status).toBe("completed");
    expect(parallelResult.parsed.outputs[0].waited.result).toEqual(["one", "two", "three", "four"]);
    expect(envParallel.timingConcurrency("mp")).toBeLessThanOrEqual(2);
    expect(envParallel.timingConcurrency("mp")).toBeGreaterThanOrEqual(2);

    // maxStepsPerPlan rejects the third agent() call.
    const envSteps = await setup({ workflowConfig: { maxStepsPerPlan: 2 } });
    const stepsPlan = {
      workers: [REVIEWER],
      code: `
        await agent({ worker: "reviewer", prompt: "RETURN one" });
        await agent({ worker: "reviewer", prompt: "RETURN two" });
        await agent({ worker: "reviewer", prompt: "RETURN three" });
        return "ok";
      `,
    };
    const stepsResult = await envSteps.runRoot({ plans: [stepsPlan] });
    const stepsWaited = stepsResult.parsed.outputs[0].waited;
    expect(stepsWaited.status).toBe("failed");
    expect(stepsWaited.error).toContain("Workflow step limit reached");
    expect(
      await envSteps.stateStore.listRuns({ parentRunId: stepsResult.runId, limit: 100 }),
    ).toHaveLength(2);

    // Plan limits.maxAgents caps child runs in one job.
    const envAgents = await setup();
    const agentsPlan = {
      workers: [REVIEWER],
      code: `
        await agent({ worker: "reviewer", prompt: "RETURN one" });
        await agent({ worker: "reviewer", prompt: "RETURN two" });
        return "ok";
      `,
      limits: { maxAgents: 1 },
    };
    const agentsResult = await envAgents.runRoot({ plans: [agentsPlan] });
    const agentsWaited = agentsResult.parsed.outputs[0].waited;
    expect(agentsWaited.status).toBe("failed");
    expect(agentsWaited.error).toContain("limits.maxAgents");
    expect(
      await envAgents.stateStore.listRuns({ parentRunId: agentsResult.runId, limit: 100 }),
    ).toHaveLength(1);

    // maxAgentsPerRun refuses a second plan once the root run's budget is spent.
    const envRunCap = await setup({ workflowConfig: { maxAgentsPerRun: 2, maxPlansPerRun: 5 } });
    const twoAgents = {
      workers: [REVIEWER],
      code: `
        const a = await agent({ worker: "reviewer", prompt: "RETURN one" });
        const b = await agent({ worker: "reviewer", prompt: "RETURN two" });
        return [a, b];
      `,
    };
    const oneAgent = {
      workers: [REVIEWER],
      code: `return await agent({ worker: "reviewer", prompt: "RETURN three" });`,
    };
    const capResult = await envRunCap.runRoot({ plans: [twoAgents, oneAgent] });
    expect(capResult.parsed.outputs[0].waited.status).toBe("completed");
    expect(capResult.parsed.outputs[1].error).toContain("maxAgentsPerRun");
    expect(
      await envRunCap.stateStore.listRuns({ parentRunId: capResult.runId, limit: 100 }),
    ).toHaveLength(2);
  }, 60_000);

  test("budget limits refuse new children with the existing clear error", async () => {
    const env = await setup({ manual: true, budgets: { maxTaskCostUsd: 0.5 } });
    const now = new Date().toISOString();
    const rootId = "run-budget-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "succeeded",
      definitionSource: {
        codeForge: "github",
        owner: "acme",
        name: "app",
        branch: "main",
        commit: "abc123",
      },
      usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.75 },
      inputs: { prompt: "budget root" },
      startedAt: now,
      finishedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const jobId = "wfj_budget01";
    await env.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: rootId,
      planRevision: 1,
      script: `return await agent({ worker: "reviewer", prompt: "RETURN x" });`,
      limits: { maxAgents: 5, maxParallel: 1 },
      createdAt: now,
    });
    await env.stateStore.addWorkflowWorkers([
      {
        id: "wfw_budget1",
        jobId,
        parentRunId: rootId,
        name: "reviewer",
        spec: { ...REVIEWER, skills: [] },
        createdAt: now,
      },
    ]);
    env.startWorkers();
    const started = Date.now();
    let job = await env.stateStore.getWorkflowJob(jobId);
    while (Date.now() - started < 10_000 && (job?.status === "queued" || job?.status === "running")) {
      await Bun.sleep(20);
      job = await env.stateStore.getWorkflowJob(jobId);
    }
    expect(job?.status).toBe("failed");
    expect(job?.error).toContain("reached its limit of $0.50");
    expect(job?.error).toContain("No child runs can start any more");
    expect(await env.stateStore.listRuns({ parentRunId: rootId, limit: 100 })).toHaveLength(0);
    const steps = await env.stateStore.listWorkflowSteps(jobId);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe("failed");
  });

  test("root cancellation cancels its workflow job, running step child and emits events", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    const rootId = "run-cancel-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "running",
      inputs: { prompt: "cancel root" },
      startedAt: now,
      updatedAt: now,
    });
    const jobId = "wfj_cancel01";
    await env.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: rootId,
      planRevision: 1,
      script: `return await agent({ worker: "reviewer", prompt: "SLEEP 5000" });`,
      limits: { maxAgents: 5, maxParallel: 1 },
      createdAt: now,
    });
    const spawned = await env.engine.spawnChildRun(
      rootId,
      {
        prompt: "SLEEP 5000",
        worker: "reviewer",
        dynamicWorker: REVIEWER,
        triggerSource: `workflow:${jobId}`,
      },
      { deferWake: true },
    );
    await env.stateStore.updateRun(spawned.run.id, { status: "running", startedAt: now });
    await env.stateStore.updateWorkflowJob(jobId, {
      status: "running",
      leaseOwner: "exec-test",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      startedAt: now,
      updatedAt: now,
    });
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_cancel1",
      jobId,
      parentRunId: rootId,
      ordinal: 0,
      callHash: "hash",
      workerName: "reviewer",
      prompt: "SLEEP 5000",
      changes: "none",
      childRunId: spawned.run.id,
      status: "running",
      createdAt: now,
      startedAt: now,
    });
    await env.engine.cancelRun(rootId);
    expect(await env.stateStore.getWorkflowJob(jobId)).toMatchObject({ status: "cancelled" });
    expect((await env.stateStore.listWorkflowSteps(jobId))[0]).toMatchObject({ status: "cancelled" });
    const child = await env.stateStore.getRun(spawned.run.id);
    expect(child?.cancelRequestedAt).toBeDefined();
    expect(["cancelling", "cancelled"]).toContain(child?.status as string);
    const events = await env.stateStore.listEvents({ runId: rootId });
    expect(
      events.some(
        (record) =>
          record.event.kind === "workflow_job_completed" && record.event.status === "cancelled",
      ),
    ).toBe(true);
    expect(
      events.some(
        (record) =>
          record.event.kind === "workflow_step_completed" && record.event.status === "cancelled",
      ),
    ).toBe(true);
  });

  test("cancel_workflow cancels one job and its children while the root run and other jobs continue", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    const rootId = "run-cancel-job-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "running",
      inputs: { prompt: "cancel job root" },
      startedAt: now,
      updatedAt: now,
    });
    const makeJob = async (jobId: string, ordinal: number) => {
      await env.stateStore.createWorkflowJob({
        id: jobId,
        parentRunId: rootId,
        planRevision: ordinal + 1,
        script: `return await agent({ worker: "reviewer", prompt: "SLEEP 5000" });`,
        limits: { maxAgents: 5, maxParallel: 1 },
        createdAt: now,
      });
      const spawned = await env.engine.spawnChildRun(
        rootId,
        {
          prompt: "SLEEP 5000",
          worker: "reviewer",
          dynamicWorker: REVIEWER,
          triggerSource: `workflow:${jobId}`,
        },
        { deferWake: true },
      );
      await env.stateStore.updateRun(spawned.run.id, { status: "running", startedAt: now });
      await env.stateStore.updateWorkflowJob(jobId, {
        status: "running",
        leaseOwner: "exec-test",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        startedAt: now,
        updatedAt: now,
      });
      await env.stateStore.upsertWorkflowStep({
        id: `wfs_${jobId}`,
        jobId,
        parentRunId: rootId,
        ordinal: 0,
        callHash: "hash",
        workerName: "reviewer",
        prompt: "SLEEP 5000",
        changes: "none",
        childRunId: spawned.run.id,
        status: "running",
        createdAt: now,
        startedAt: now,
      });
      return spawned.run.id;
    };
    const child1 = await makeJob("wfj_canceljob1", 0);
    const child2 = await makeJob("wfj_canceljob2", 1);
    const cancelled = await cancelWorkflowJob({
      stateStore: env.stateStore,
      runEngine: env.engine,
      jobId: "wfj_canceljob1",
      reason: "Cancelled by the foreman.",
    });
    expect(cancelled?.status).toBe("cancelled");
    expect(await env.stateStore.getWorkflowJob("wfj_canceljob2")).toMatchObject({ status: "running" });
    expect((await env.stateStore.listWorkflowSteps("wfj_canceljob1"))[0]!.status).toBe("cancelled");
    expect((await env.stateStore.listWorkflowSteps("wfj_canceljob2"))[0]!.status).toBe("running");
    expect((await env.stateStore.getRun(child1))?.cancelRequestedAt).toBeDefined();
    expect((await env.stateStore.getRun(child2))?.cancelRequestedAt).toBeUndefined();
    expect((await env.stateStore.getRun(rootId))?.cancelRequestedAt).toBeUndefined();
    await env.engine.cancelRun(rootId);
  });

  test("failed job cancellation also cancels pending steps that never got a child run", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    const rootId = "run-pending-cancel-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "succeeded",
      inputs: { prompt: "pending cancel root" },
      startedAt: now,
      finishedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const jobId = "wfj_pending01";
    await env.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: rootId,
      planRevision: 1,
      script: `throw new Error("boom");`,
      limits: { maxAgents: 5, maxParallel: 1 },
      createdAt: now,
    });
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_pending1",
      jobId,
      parentRunId: rootId,
      ordinal: 0,
      callHash: "hash",
      workerName: "reviewer",
      prompt: "never started",
      changes: "none",
      status: "pending",
      createdAt: now,
    });
    env.startWorkers();
    const started = Date.now();
    let job = await env.stateStore.getWorkflowJob(jobId);
    while (Date.now() - started < 10_000 && (job?.status === "queued" || job?.status === "running")) {
      await Bun.sleep(20);
      job = await env.stateStore.getWorkflowJob(jobId);
    }
    expect(job?.status).toBe("failed");
    const steps = await env.stateStore.listWorkflowSteps(jobId);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ id: "wfs_pending1", status: "cancelled" });
    expect(steps[0]!.error).toContain("boom");
    const events = await env.stateStore.listEvents({ runId: rootId });
    const stepEvents = events.filter(
      (record) => record.event.kind === "workflow_step_completed",
    );
    expect(stepEvents).toHaveLength(1);
    expect(stepEvents[0]!.event).toMatchObject({
      kind: "workflow_step_completed",
      jobId,
      stepId: "wfs_pending1",
      ordinal: 0,
      worker: "reviewer",
      status: "cancelled",
    });
    const stepEvent = stepEvents[0]!.event;
    if (stepEvent.kind !== "workflow_step_completed") throw new Error("expected step event");
    expect(stepEvent.error).toContain("boom");
    expect(stepEvents[0]!.event).not.toHaveProperty("childRunId");
  });

  test("lease expiry resumes a running job, adopts its child and reuses completed steps without duplicates", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    const rootId = "run-resume-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "succeeded",
      inputs: { prompt: "resume root" },
      startedAt: now,
      finishedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const jobId = "wfj_resume01";
    const code = `
      const a = await agent({ worker: "reviewer", prompt: "RETURN first" });
      const b = await agent({ worker: "reviewer", prompt: "RETURN second" });
      return { a, b };
    `;
    await env.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: rootId,
      planRevision: 1,
      script: code,
      limits: { maxAgents: 5, maxParallel: 1 },
      createdAt: now,
    });
    const workerSpec = { ...REVIEWER, skills: [] };
    await env.stateStore.addWorkflowWorkers([
      { id: "wfw_resume1", jobId, parentRunId: rootId, name: "reviewer", spec: workerSpec, createdAt: now },
    ]);
    const hash0 = computeWorkflowCallHash({
      ordinal: 0,
      worker: "reviewer",
      prompt: "RETURN first",
      changes: "none",
    });
    const hash1 = computeWorkflowCallHash({
      ordinal: 1,
      worker: "reviewer",
      prompt: "RETURN second",
      changes: "none",
    });
    const child = await env.engine.spawnChildRun(
      rootId,
      {
        prompt: "RETURN second",
        worker: "reviewer",
        dynamicWorker: REVIEWER,
        triggerSource: `workflow:${jobId}`,
        externalRef: workflowStepExternalRef(jobId, 1, hash1),
      },
      { deferWake: true },
    );
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_resume0",
      jobId,
      parentRunId: rootId,
      ordinal: 0,
      callHash: hash0,
      workerName: "reviewer",
      prompt: "RETURN first",
      changes: "none",
      status: "succeeded",
      result: "saved-first",
      createdAt: now,
      startedAt: now,
      finishedAt: now,
    });
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_resume1",
      jobId,
      parentRunId: rootId,
      ordinal: 1,
      callHash: hash1,
      workerName: "reviewer",
      prompt: "RETURN second",
      changes: "none",
      childRunId: child.run.id,
      status: "running",
      createdAt: now,
      startedAt: now,
    });
    await env.stateStore.updateWorkflowJob(jobId, {
      status: "running",
      leaseOwner: "dead-worker",
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
      startedAt: now,
      updatedAt: now,
    });
    env.startWorkers();
    const started = Date.now();
    let job = await env.stateStore.getWorkflowJob(jobId);
    while (Date.now() - started < 15_000 && job?.status !== "completed" && job?.status !== "failed") {
      await Bun.sleep(20);
      job = await env.stateStore.getWorkflowJob(jobId);
    }
    expect(job?.status).toBe("completed");
    expect(job?.result).toEqual({ a: "saved-first", b: "second" });
    // Only the adopted step 1 child exists; step 0's completed result didn't spawn a child.
    const children = await env.stateStore.listRuns({ parentRunId: rootId, limit: 100 });
    expect(children).toHaveLength(1);
    expect(children[0]!.id).toBe(child.run.id);
    const steps = await env.stateStore.listWorkflowSteps(jobId);
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(steps[0]!.childRunId).toBeUndefined();
    expect(steps[1]!.childRunId).toBe(child.run.id);
  });

  test("a changed earlier call hash invalidates later cached steps on replay", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    const rootId = "run-invalidate-root";
    await env.stateStore.createRun({
      id: rootId,
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "succeeded",
      inputs: { prompt: "invalidate root" },
      startedAt: now,
      finishedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const jobId = "wfj_invalidate1";
    const code = `
      const a = await agent({ worker: "reviewer", prompt: "RETURN fresh-a" });
      const b = await agent({ worker: "reviewer", prompt: "RETURN fresh-b" });
      return { a, b };
    `;
    await env.stateStore.createWorkflowJob({
      id: jobId,
      parentRunId: rootId,
      planRevision: 1,
      script: code,
      limits: { maxAgents: 5, maxParallel: 1 },
      createdAt: now,
    });
    const workerSpec = { ...REVIEWER, skills: [] };
    await env.stateStore.addWorkflowWorkers([
      { id: "wfw_inv1", jobId, parentRunId: rootId, name: "reviewer", spec: workerSpec, createdAt: now },
    ]);
    // Stored step 0 has a stale call hash (different prompt); step 1 matches but must be invalidated.
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_inv0",
      jobId,
      parentRunId: rootId,
      ordinal: 0,
      callHash: "stale-hash-0",
      workerName: "reviewer",
      prompt: "old prompt",
      changes: "none",
      status: "succeeded",
      result: "stale-a",
      createdAt: now,
      startedAt: now,
      finishedAt: now,
    });
    const hash1 = computeWorkflowCallHash({
      ordinal: 1,
      worker: "reviewer",
      prompt: "RETURN fresh-b",
      changes: "none",
    });
    await env.stateStore.upsertWorkflowStep({
      id: "wfs_inv1",
      jobId,
      parentRunId: rootId,
      ordinal: 1,
      callHash: hash1,
      workerName: "reviewer",
      prompt: "RETURN fresh-b",
      changes: "none",
      status: "succeeded",
      result: "stale-b",
      createdAt: now,
      startedAt: now,
      finishedAt: now,
    });
    env.startWorkers();
    const started = Date.now();
    let job = await env.stateStore.getWorkflowJob(jobId);
    while (Date.now() - started < 15_000 && job?.status !== "completed" && job?.status !== "failed") {
      await Bun.sleep(20);
      job = await env.stateStore.getWorkflowJob(jobId);
    }
    expect(job?.status).toBe("completed");
    expect(job?.result).toEqual({ a: "fresh-a", b: "fresh-b" });
    const children = await env.stateStore.listRuns({ parentRunId: rootId, limit: 100 });
    expect(children).toHaveLength(2);
  });

  test("MCP workflow tools are foreman-only, validate plans, list/cancel owned jobs and clamp results", async () => {
    const env = await setup({ manual: true });
    const secret = "workflow-mcp-secret";
    const now = new Date().toISOString();
    const createRun = async (id: string, extra: Record<string, unknown> = {}) => {
      await env.stateStore.createRun({
        id,
        scopePath: [],
        workerName: "foreman",
        harnessType: "workflow-script",
        status: "running",
        inputs: { prompt: "mcp root" },
        startedAt: now,
        updatedAt: now,
        ...extra,
      });
    };
    await env.stateStore.saveSnapshot({
      id: "snap-mcp",
      factoryName: "MCP Factory",
      compiledIr: env.factory,
      createdAt: now,
    });
    await env.stateStore.createBlueprintRun({
      id: "bp_1",
      snapshotId: "snap-mcp",
      triggerSource: "api",
      prompt: "blueprint task",
      status: "running",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });
    await createRun("run-mcp-foreman");
    await createRun("run-mcp-foreman2");
    await createRun("run-mcp-implementer", { workerName: "implementer" });
    await createRun("run-mcp-blueprint", { blueprintRunId: "bp_1", stageName: "foreman" });
    await createRun("run-mcp-dynamic", { workerName: "reviewer", parentRunId: "run-mcp-foreman", inputs: { dynamicWorker: { workerName: "reviewer" } } });
    const factory = await env.stateStore.createFactory({
      id: "fac-mcp",
      name: "MCP Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await createRun("run-mcp-coordinator", { factoryId: factory.id });

    const mcp = new MultiAgentMcpServer({
      stateStore: env.stateStore,
      runEngine: env.engine,
      tokenSecret: secret,
      workflowConfig: env.workflowConfig,
      pollIntervalMs: 20,
      maxWaitMs: 1_000,
    });
    const post = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await mcp.handleHttpRequest(
        new Request("http://localhost/api/v1/mcp/multi-agent", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
        }),
      );
      return (await res.json()) as {
        result?: {
          tools?: Array<{ name: string }>;
          isError?: boolean;
          content?: Array<{ text: string }>;
        };
        error?: { message: string };
      };
    };
    const toolNames = async (token: string) =>
      (await post(token, "tools/list")).result!.tools!.map((tool) => tool.name);
    const callTool = async (token: string, name: string, args: Record<string, unknown> = {}) =>
      (await post(token, "tools/call", { name, arguments: args })).result!;

    const foremanToken = createRunScopedToken("run-mcp-foreman", secret);
    const foreman2Token = createRunScopedToken("run-mcp-foreman2", secret);
    const foremanTools = await toolNames(foremanToken);
    for (const name of ["run_workflow", "wait_for_workflow", "list_workflow_jobs", "cancel_workflow"]) {
      expect(foremanTools).toContain(name);
    }

    // Invalid plan is rejected with readable problems and creates nothing.
    const invalid = await callTool(foremanToken, "run_workflow", {
      workers: [{ ...REVIEWER, secrets: ["NPM_READ_TOKEN"] }],
      code: "return 1;",
      extra: true,
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.content![0]!.text).toContain("Workflow plan rejected");
    expect(invalid.content![0]!.text).toContain("Unknown workflow plan field 'extra'");
    expect(await env.stateStore.listWorkflowJobsForRun("run-mcp-foreman")).toHaveLength(0);

    const started = await callTool(foremanToken, "run_workflow", {
      workers: [REVIEWER],
      code: `return await agent({ worker: "reviewer", prompt: "RETURN " + "x".repeat(5000) });`,
      args: { n: 1 },
      limits: { maxAgents: 3, maxParallel: 2 },
    });
    expect(started.isError).toBe(false);
    const startedBody = JSON.parse(started.content![0]!.text) as {
      jobId: string;
      status: string;
      planRevision: number;
      workers: string[];
      limits: { maxAgents: number; maxParallel: number };
    };
    expect(startedBody).toMatchObject({
      status: "queued",
      planRevision: 1,
      workers: ["reviewer"],
      limits: { maxAgents: 3, maxParallel: 2 },
    });
    const job = await env.stateStore.getWorkflowJob(startedBody.jobId);
    expect(job?.status).toBe("queued");
    expect((await env.stateStore.listWorkflowWorkers(startedBody.jobId)).map((w) => w.name)).toEqual([
      "reviewer",
    ]);

    // wait_for_workflow times out cleanly and does not duplicate work; slot lending is used.
    const waited = await callTool(foremanToken, "wait_for_workflow", {
      jobId: startedBody.jobId,
      timeoutSec: 1,
    });
    expect(waited.isError).toBe(false);
    const waitedBody = JSON.parse(waited.content![0]!.text) as {
      jobId: string;
      status: string;
      completed: boolean;
      timedOut: boolean;
      steps: unknown[];
    };
    expect(waitedBody).toMatchObject({
      jobId: startedBody.jobId,
      status: "queued",
      completed: false,
      timedOut: true,
      steps: [],
    });
    expect(await env.stateStore.listWorkflowJobsForRun("run-mcp-foreman")).toHaveLength(1);

    const listed = await callTool(foremanToken, "list_workflow_jobs");
    const listBody = JSON.parse(listed.content![0]!.text) as {
      jobs: Array<Record<string, unknown>>;
    };
    expect(listBody.jobs).toHaveLength(1);
    expect(listBody.jobs[0]).toMatchObject({
      jobId: startedBody.jobId,
      planRevision: 1,
      status: "queued",
      workers: ["reviewer"],
      stepCount: 0,
    });
    expect(listBody.jobs[0]).not.toHaveProperty("script");
    expect(JSON.stringify(listBody.jobs[0])).not.toContain("You review changes carefully");

    // Ownership checks: another root foreman can't inspect or cancel this job.
    const otherWait = await callTool(foreman2Token, "wait_for_workflow", {
      jobId: startedBody.jobId,
      timeoutSec: 1,
    });
    expect(otherWait.isError).toBe(true);
    expect(otherWait.content![0]!.text).toContain("not owned");
    const otherCancel = await callTool(foreman2Token, "cancel_workflow", {
      jobId: startedBody.jobId,
    });
    expect(otherCancel.isError).toBe(true);
    expect(otherCancel.content![0]!.text).toContain("not owned");

    // Ineligible callers don't see or get workflow tools.
    const implementerToken = createRunScopedToken("run-mcp-implementer", secret);
    const implementerTools = await toolNames(implementerToken);
    expect(implementerTools).not.toContain("run_workflow");
    const implementerCall = await callTool(implementerToken, "run_workflow", { workers: [REVIEWER], code: "return 1;" });
    expect(implementerCall.isError).toBe(true);
    expect(implementerCall.content![0]!.text).toContain("run_workflow");

    const blueprintToken = createRunScopedToken("run-mcp-blueprint", secret);
    expect(await toolNames(blueprintToken)).not.toContain("run_workflow");
    const blueprintCall = await callTool(blueprintToken, "run_workflow", { workers: [REVIEWER], code: "return 1;" });
    expect(blueprintCall.isError).toBe(true);

    const dynamicToken = createRunScopedToken("run-mcp-dynamic", secret);
    expect(await toolNames(dynamicToken)).not.toContain("run_workflow");
    const dynamicCall = await callTool(dynamicToken, "run_workflow", { workers: [REVIEWER], code: "return 1;" });
    expect(dynamicCall.isError).toBe(true);
    expect(dynamicCall.content![0]!.text).toContain("run_workflow");

    const coordinatorToken = createRunScopedToken("run-mcp-coordinator", secret, 86_400, {
      role: "coordinator",
      factoryId: factory.id,
    });
    expect(await toolNames(coordinatorToken)).not.toContain("run_workflow");
    const coordinatorCall = await callTool(coordinatorToken, "run_workflow", { workers: [REVIEWER], code: "return 1;" });
    expect(coordinatorCall.isError).toBe(true);
    expect(coordinatorCall.content![0]!.text).toContain("run_workflow");

    const cancelled = await callTool(foremanToken, "cancel_workflow", { jobId: startedBody.jobId });
    expect(cancelled.isError).toBe(false);
    expect(JSON.parse(cancelled.content![0]!.text)).toMatchObject({
      jobId: startedBody.jobId,
      status: "cancelled",
      cancelled: true,
    });
  });

  test("run detail exposes an empty workflowJobs array when a run has no workflow jobs", async () => {
    const env = await setup({ manual: true });
    const now = new Date().toISOString();
    await env.stateStore.createRun({
      id: "run-plain-detail",
      scopePath: [],
      workerName: "foreman",
      harnessType: "workflow-script",
      status: "succeeded",
      inputs: { prompt: "plain" },
      startedAt: now,
      finishedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const res = await fetch(`http://127.0.0.1:${env.server.port}/api/v1/runs/run-plain-detail`);
    expect(res.status).toBe(200);
    const detail = (await res.json()) as { workflowJobs: unknown[] };
    expect(detail.workflowJobs).toEqual([]);
  });
});
