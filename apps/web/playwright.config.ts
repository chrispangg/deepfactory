import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { AUTH_URL, OPEN_URL, OPERATOR_KEY, VIEWER_KEY } from "./e2e/servers";

const repoRoot = resolve(import.meta.dirname, "../..");

function serve(url: string, apiKeys: string) {
  const state = mkdtempSync(join(tmpdir(), "specfoundry-e2e-"));
  return {
    command: [
      "bun run apps/cli/src/index.ts serve examples/sample-factory",
      `--host 127.0.0.1 --port ${new URL(url).port}`,
      "--harness mock --sandbox local --web-dir apps/web/out",
      `--db "${join(state, "state.db")}" --artifacts "${join(state, "artifacts")}"`,
    ].join(" "),
    cwd: repoRoot,
    env: { SPECFOUNDRY_API_KEYS: apiKeys },
    url: `${url}/api/health`,
    reuseExistingServer: false,
  };
}

const launchOptions = process.env.PLAYWRIGHT_CHROMIUM_PATH
  ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
  : {};

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL: OPEN_URL, launchOptions, trace: "retain-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    { name: "phone", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } } },
  ],
  webServer: [serve(OPEN_URL, ""), serve(AUTH_URL, `vera:viewer:${VIEWER_KEY},omar:operator:${OPERATOR_KEY}`)],
});
