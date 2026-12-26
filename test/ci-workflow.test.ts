import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = resolve(import.meta.dir, "..");
const WORKFLOW_PATH = join(REPO, ".github/workflows/ci.yml");

interface OriginJob {
  name: string;
  timeout?: string;
  env?: Record<string, string>;
  steps?: string[];
}

interface WorkflowStep {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
}

interface WorkflowJob {
  name: string;
  needs?: string | string[];
  "runs-on": string;
  "timeout-minutes"?: number;
  env?: Record<string, string>;
  services?: Record<
    string,
    { image: string; command?: string; ports?: string[]; env?: Record<string, string>; options?: string }
  >;
  steps: WorkflowStep[];
}

interface Workflow {
  name: string;
  on: Record<string, unknown>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  permissions: Record<string, string>;
  env: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

const ORIGIN_ONLY_STEP =
  /^(npm install --prefix \/tmp\/bun|echo \/tmp\/bun|cd \/tmp\/bun\/node_modules\/bun|apk add |mkdir -p \/run\/postgresql|sysctl -w )/;

function parseMinutes(timeout: string | undefined): number | undefined {
  if (!timeout) return undefined;
  const match = /^(\d+)m$/.exec(timeout);
  if (!match) throw new Error(`Unsupported timeout format in origin.ci.ts: ${timeout}`);
  return Number(match[1]);
}

function loadWorkflow(): Workflow {
  return Bun.YAML.parse(readFileSync(WORKFLOW_PATH, "utf8")) as Workflow;
}

let originPrJobsPromise: Promise<Record<string, OriginJob>> | undefined;

function loadOriginPrJobs(): Promise<Record<string, OriginJob>> {
  originPrJobsPromise ??= (async () => {
    let config: ((ctx: { event: string; branch: string }) => { jobs: Record<string, OriginJob> }) | undefined;
    mock.module("@origin/ci", () => ({ origin: (fn: typeof config) => (config = fn) }));
    const url = `${pathToFileURL(join(REPO, "origin.ci.ts")).href}?ci-workflow`;
    await import(url);
    if (!config) throw new Error("origin.ci.ts did not register a configuration callback");
    return config({ event: "pull_request", branch: "feature" }).jobs;
  })();
  return originPrJobsPromise;
}

describe(".github/workflows/ci.yml", () => {
  test("triggers strictly on pull_request targeting main with least-privilege permissions and concurrency", () => {
    const workflow = loadWorkflow();
    expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
    expect(workflow.on.pull_request).toEqual({ branches: ["main"] });
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.concurrency).toEqual({
      group: "${{ github.workflow }}-${{ github.ref }}",
      "cancel-in-progress": true,
    });
  });

  test("pins the same Bun version as origin.ci.ts and install.sh", () => {
    const workflow = loadWorkflow();
    const originBun = /const BUN_VERSION = "([^"]+)"/.exec(readFileSync(join(REPO, "origin.ci.ts"), "utf8"))?.[1];
    const installBun = /^BUN_VERSION=(\S+)$/m.exec(
      readFileSync(join(REPO, ".cursor/cloud-agent/install.sh"), "utf8"),
    )?.[1];
    expect(originBun).toBeDefined();
    expect(workflow.env.BUN_VERSION).toBe(originBun);
    expect(installBun).toBe(originBun);
    expect(workflow.env.NEXT_TELEMETRY_DISABLED).toBe("1");
  });

  test("mirrors every pull-request job, timeout, and command from origin.ci.ts 1:1", async () => {
    const workflow = loadWorkflow();
    const originJobs = await loadOriginPrJobs();

    expect(Object.keys(workflow.jobs).sort()).toEqual(Object.keys(originJobs).sort());
    expect(workflow.jobs).not.toHaveProperty("github-sync");

    for (const [id, originJob] of Object.entries(originJobs)) {
      const ghJob = workflow.jobs[id]!;
      expect(ghJob.name).toBe(originJob.name);
      expect(ghJob["timeout-minutes"]).toBe(parseMinutes(originJob.timeout));

      const runs = ghJob.steps.map((step) => step.run ?? "");
      for (const step of originJob.steps ?? []) {
        if (ORIGIN_ONLY_STEP.test(step)) continue;
        if (step === "cd apps/web && bunx playwright install chromium") {
          expect(runs.some((run) => run.includes("playwright install") && run.includes("chromium"))).toBe(true);
          continue;
        }
        expect(runs.some((run) => run.includes(step))).toBe(true);
      }
    }
  });

  test("checks out full history for docs-changed and passes built outputs from build to browser", () => {
    const workflow = loadWorkflow();
    const docsChanged = workflow.jobs["docs-changed"]!;
    const checkout = docsChanged.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
    expect(docsChanged.steps.some((step) => step.run === "node apps/web/scripts/check-docs-changed.mjs HEAD^1")).toBe(
      true,
    );

    const buildUploads = workflow.jobs.build!.steps
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .map((step) => ({ name: step.with?.name, path: step.with?.path }));
    const browserDownloads = workflow.jobs.browser!.steps
      .filter((step) => step.uses?.startsWith("actions/download-artifact@"))
      .map((step) => ({ name: step.with?.name, path: step.with?.path }));

    const needs = Array.isArray(workflow.jobs.browser!.needs)
      ? workflow.jobs.browser!.needs
      : [workflow.jobs.browser!.needs];
    expect(needs).toContain("build");
    expect(buildUploads).toEqual([
      { name: "web-out", path: "apps/web/out" },
      { name: "demo-out", path: "apps/web/out-demo" },
      { name: "site-out", path: "apps/site/out" },
    ]);
    expect(browserDownloads).toEqual(buildUploads);
  });

  test("configures PostgreSQL 17 and Docker test image for the services job", async () => {
    const workflow = loadWorkflow();
    const originJobs = await loadOriginPrJobs();
    const services = workflow.jobs.services!;

    expect(services.env).toEqual(originJobs.services!.env);
    expect(services.services?.postgres?.image).toMatch(/^postgres:17\b/);
    expect(services.services?.postgres?.command).toContain("-c fsync=off");
    expect(services.services?.postgres?.command).toContain("-c synchronous_commit=off");
    expect(services.services?.postgres?.command).toContain("-c max_connections=300");
    expect(services.services?.postgres?.ports).toContain("5432:5432");
    expect(
      services.steps.some((step) => step.run?.includes('docker tag "$DEEPFACTORY_TEST_DOCKER_IMAGE" deepfactory-agents:2')),
    ).toBe(true);
    const testStep = services.steps.find((step) => step.run?.includes("packages/adapter-sandbox-docker"))?.run ?? "";
    expect(testStep).toContain("bun test --parallel=4 packages/adapter-sandbox-docker");
    expect(testStep).toContain("apps/cli/test/docker-blueprint.test.ts");
    expect(testStep).toContain("apps/cli/test/docker-parallel.test.ts");
    expect(testStep).toContain("apps/cli/test/docker-recovery.test.ts");
    expect(testStep).toContain("bun test --parallel=4 packages/adapter-store-drizzle apps/cli/test -t postgres");
    expect(workflow.jobs.unit!.steps.some((step) => step.run === "bun test --parallel=4")).toBe(true);
  });
});
