import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = resolve(import.meta.dir, "..");
const WORKFLOW_PATH = join(REPO, ".github/workflows/ci.yml");

interface OriginJob {
  name: string;
  selectOn?: string[];
  timeout?: string;
  env?: Record<string, string>;
  steps?: string[];
}

interface WorkflowStep {
  id?: string;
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
        if (step === "cd apps/web && bunx playwright install --only-shell chromium") {
          expect(
            runs.some(
              (run) =>
                run.includes("playwright install") &&
                run.includes("--only-shell") &&
                run.includes("chromium"),
            ),
          ).toBe(true);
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

    const buildUploads = workflow.jobs.build!.steps.filter((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    const browserDownloads = workflow.jobs.browser!.steps.filter((step) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );

    const needs = Array.isArray(workflow.jobs.browser!.needs)
      ? workflow.jobs.browser!.needs
      : [workflow.jobs.browser!.needs];
    expect(needs).toContain("build");

    expect(buildUploads).toHaveLength(1);
    const upload = buildUploads[0]!;
    expect(upload.with?.name).toBe("build-outputs");
    expect(upload.with?.["compression-level"]).toBe(1);
    expect(upload.with?.["retention-days"]).toBe(1);
    expect(upload.with?.["if-no-files-found"]).toBe("error");
    const uploadPaths = String(upload.with?.path ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(uploadPaths).toEqual(["apps/web/out", "apps/web/out-demo", "apps/site/out"]);

    expect(browserDownloads).toHaveLength(1);
    expect(browserDownloads[0]!.with).toEqual({
      name: "build-outputs",
      path: "apps",
    });
  });

  test("uses ubuntu-slim for lightweight Node-only checks and ubuntu-latest for heavier jobs", () => {
    const workflow = loadWorkflow();
    const slimJobs = new Set(["imports", "docs-changed"]);
    for (const [id, job] of Object.entries(workflow.jobs)) {
      expect(job["runs-on"]).toBe(slimJobs.has(id) ? "ubuntu-slim" : "ubuntu-latest");
    }
  });

  test("caches Bun packages, Next.js build cache, and Playwright browsers with actions/cache@v4", () => {
    const workflow = loadWorkflow();

    for (const [id, job] of Object.entries(workflow.jobs)) {
      const installIndex = job.steps.findIndex((step) => step.run === "bun install --frozen-lockfile");
      if (installIndex === -1) continue;

      const bunCacheIndex = job.steps.findIndex(
        (step) => step.uses === "actions/cache@v4" && step.with?.path === "~/.bun/install/cache",
      );
      expect(bunCacheIndex, `${id} should cache ~/.bun/install/cache before bun install`).toBeGreaterThan(-1);
      expect(bunCacheIndex).toBeLessThan(installIndex);
      const bunCache = job.steps[bunCacheIndex]!;
      expect(String(bunCache.with?.key ?? "")).toContain("hashFiles('bun.lock')");
      expect(String(bunCache.with?.["restore-keys"] ?? "")).toContain("bun-${{ runner.os }}-");
    }

    const buildSteps = workflow.jobs.build!.steps;
    const nextCache = buildSteps.find(
      (step) => step.uses === "actions/cache@v4" && step.with?.path === "apps/web/.next/cache",
    );
    expect(nextCache).toBeDefined();
    expect(String(nextCache!.with?.key ?? "")).toContain("hashFiles('bun.lock')");
    expect(String(nextCache!.with?.key ?? "")).toContain("hashFiles('apps/web/src/**')");
    expect(String(nextCache!.with?.["restore-keys"] ?? "")).toContain("nextjs-${{ runner.os }}-");

    const browserSteps = workflow.jobs.browser!.steps;
    const versionStepIndex = browserSteps.findIndex((step) => step.id === "playwright-version");
    const playwrightCacheIndex = browserSteps.findIndex(
      (step) => step.uses === "actions/cache@v4" && step.with?.path === "~/.cache/ms-playwright",
    );
    const playwrightInstallIndex = browserSteps.findIndex(
      (step) => step.run?.includes("playwright install") && step.run.includes("chromium"),
    );

    expect(versionStepIndex).toBeGreaterThan(-1);
    expect(playwrightCacheIndex).toBeGreaterThan(versionStepIndex);
    expect(playwrightInstallIndex).toBeGreaterThan(playwrightCacheIndex);

    const versionStep = browserSteps[versionStepIndex]!;
    expect(versionStep.run).toContain("bun.lock");
    const lockfile = readFileSync(join(REPO, "bun.lock"), "utf8");
    expect(lockfile).toMatch(/"@playwright\/test@([^"]+)"/);

    const playwrightCache = browserSteps[playwrightCacheIndex]!;
    expect(String(playwrightCache.with?.key ?? "")).toContain("steps.playwright-version.outputs.version");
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
      services.steps.some((step) => step.run?.includes('docker tag "$DEEPFACTORY_TEST_DOCKER_IMAGE" deepfactory-agents:3')),
    ).toBe(true);
    const testStep = services.steps.find((step) => step.run?.includes("packages/adapter-sandbox-docker"))?.run ?? "";
    expect(testStep).toContain("bun test --parallel=2 packages/adapter-sandbox-docker");
    expect(testStep).toContain("apps/cli/test/docker-blueprint.test.ts");
    expect(testStep).toContain("apps/cli/test/docker-parallel.test.ts");
    expect(testStep).toContain("apps/cli/test/docker-recovery.test.ts");
    const postgres = testStep.split("\n").find((line) => line.includes("-t postgres")) ?? "";
    expect(postgres).toContain("bun test --parallel=4 packages/adapter-store-drizzle apps/cli/test");
    for (const suite of [
      "packages/core/test/task-creation-event-order.test.ts",
      "packages/core/test/task-run-sync.test.ts",
    ]) {
      expect(postgres).toContain(suite);
      expect(originJobs.services!.selectOn).toContain(suite);
    }
    expect(workflow.jobs.unit!.steps.some((step) => step.run === "bun test --parallel=4")).toBe(true);
  });

  test("skips redundant Next.js typecheck in CI build and builds web before CLI/demo", async () => {
    const workflow = loadWorkflow();
    const originJobs = await loadOriginPrJobs();

    expect(originJobs.build!.env).toEqual({
      NEXT_TELEMETRY_DISABLED: "1",
      DEEPFACTORY_SKIP_NEXT_TYPECHECK: "1",
    });
    expect(workflow.jobs.build!.env).toEqual({
      DEEPFACTORY_SKIP_NEXT_TYPECHECK: "1",
    });

    const buildRuns = workflow.jobs.build!.steps.map((step) => step.run ?? "");
    const webIndex = buildRuns.findIndex((run) => run.includes("bun run build:web"));
    const parallelIndex = buildRuns.findIndex(
      (run) => run.includes("bun run build:cli") && run.includes("bun run build:demo") && run.includes("bun run build:site"),
    );
    expect(webIndex).toBeGreaterThan(-1);
    expect(parallelIndex).toBeGreaterThan(webIndex);
  });
});
