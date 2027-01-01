import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import "../../test/setup";
import {
  APPROVALS_URL,
  AUTH_URL,
  DEMO_URL,
  OPEN_URL,
  PARALLEL_URL,
  SCRIPTED_URL,
  SITE_URL,
} from "./e2e/servers";

const repoRoot = resolve(import.meta.dirname, "../..");

function serve(
  url: string,
  {
    auth = false,
    agent = "mock",
    factory = "examples/sample-factory",
    concurrency = 4,
  } = {},
) {
  const state = mkdtempSync(join(tmpdir(), "deepfactory-e2e-"));
  const runtime = join(state, "runtime.yaml");
  writeFileSync(
    runtime,
    JSON.stringify({
      state: { provider: "sqlite", path: join(state, "state.db") },
      artifacts: { provider: "local-fs", root: join(state, "artifacts") },
      secrets: { provider: "env" },
      sandbox: { provider: "local" },
      repoFactories: { secretsDir: join(state, "repo-secrets") },
      // Keep provider credentials in this run's temp dir, never in the repo checkout or a dev's `.factory/`.
      providers: { credentialsFile: join(state, "provider-credentials.json") },
      notifications: {
        secretsDir: join(state, "notification-secrets"),
        allowPrivateTargets: true,
      },
      harnesses: {
        custom: [
          {
            type: "scripted",
            binary: "bun",
            argsTemplate: [resolve(import.meta.dirname, "e2e/scripted-agent.ts"), "{{prompt}}"],
          },
        ],
      },
    }),
  );
  const serveCommand = [
    `bun run apps/cli/src/index.ts serve ${factory}`,
    `--host 127.0.0.1 --port ${new URL(url).port} --runtime "${runtime}"`,
    `--harness ${agent} --web-dir apps/web/out`,
  ].join(" ");
  return {
    command: auth
      ? `bun packages/core/test/seed-web-e2e.ts "${join(state, "state.db")}" && ${serveCommand}`
      : serveCommand,
    cwd: repoRoot,
    env: {
      DEEPFACTORY_AUTH_ENABLED: auth ? "true" : "false",
      // The scripted stand-in agent doesn't speak the foreman's control tools; keep these browser
      // suites on the deterministic evaluator so they test the app, not foreman reply parsing.
      DEEPFACTORY_BLUEPRINT_FOREMAN: "rules",
      DEEPFACTORY_WORKER_CONCURRENCY: String(concurrency),
      // The sample factory's workers declare these, and only the mock agent runs without them.
      NPM_READ_TOKEN: "e2e",
      SENTRY_WEBHOOK_SECRET: "e2e",
      // No test may ask a real model to grade its runs.
      ANTHROPIC_API_KEY: "",
      OPENAI_API_KEY: "",
      // Onboarding reads every provider variable, so pin the rest empty too: a developer's own
      // keys must never reach the test servers or change which first-run UI they render.
      GEMINI_API_KEY: "",
      OPENROUTER_API_KEY: "",
      DEEPSEEK_API_KEY: "",
      GITHUB_TOKEN: "",
      DEEPFACTORY_CREDENTIALS_KEY: "",
    },
    url: `${url}/api/health`,
    reuseExistingServer: false,
  };
}

const launchOptions = {
  ...(process.env.PLAYWRIGHT_CHROMIUM_PATH && { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }),
  // The home page's 3D scene also has to draw on machines without a graphics card.
  args: ["--enable-unsafe-swiftshader"],
};

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // GitHub's runners have two CPUs and all the test servers share them. Two workers avoid starving
  // timing-sensitive live tests; a real failure still fails the retry too.
  retries: process.env.CI ? 1 : 0,
  workers: Number(process.env.PLAYWRIGHT_WORKERS) || (process.env.CI ? 2 : undefined),
  reporter: "list",
  use: { baseURL: OPEN_URL, launchOptions, trace: "retain-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [
    serve(OPEN_URL),
    serve(AUTH_URL, { auth: true }),
    serve(SCRIPTED_URL, { agent: "scripted" }),
    serve(APPROVALS_URL, { agent: "scripted", factory: "apps/web/e2e/approvals-factory" }),
    serve(PARALLEL_URL, { agent: "scripted", factory: "apps/web/e2e/parallel-factory", concurrency: 16 }),
    {
      command: "bun demo/serve.ts",
      cwd: repoRoot,
      env: { PORT: new URL(DEMO_URL).port },
      url: `${DEMO_URL}/demo`,
      reuseExistingServer: false,
    },
    {
      command: "bun apps/site/serve.ts",
      cwd: repoRoot,
      env: { PORT: new URL(SITE_URL).port },
      url: SITE_URL,
      reuseExistingServer: false,
    },
  ],
});
