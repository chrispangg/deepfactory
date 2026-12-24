import { origin, type JobSpec } from "@origin/ci";

const BUN_VERSION = "1.5.0";
const NPM = "registry.npmjs.org";

const installBun = [
  `npm install --prefix /tmp/bun --no-audit --no-fund bun@${BUN_VERSION}`,
  'echo /tmp/bun/node_modules/.bin >> "$ORIGIN_CI_PATH"',
];

/** A job on the whole repository, with Bun and the packages from bun.lock installed. */
function bunJob(name: string, steps: string[], options: Partial<JobSpec> = {}): JobSpec {
  return {
    name,
    timeout: "20m",
    egress: { allow: [NPM] },
    env: { NEXT_TELEMETRY_DISABLED: "1" },
    ...options,
    steps: [...installBun, "bun install --frozen-lockfile", ...steps],
  };
}

origin({
  on: { pull_request: true, push: { branches: ["main"] } },
  jobs: {
    types: bunJob("Types", ["bun run typecheck"]),
    unit: bunJob("Unit tests", ["bun test"]),
    build: bunJob("Web build", ["bun run build:web"], { outputs: ["apps/web/out/**"] }),
    docs: bunJob("Docs check", ["bun run docs:check"]),
    imports: {
      name: "Web import check",
      timeout: "5m",
      selectOn: ["**"],
      inputs: ["apps/web/src/**", "apps/web/scripts/check-imports.mjs"],
      egress: { allow: [] },
      checkout: { git: false },
      steps: ["node apps/web/scripts/check-imports.mjs"],
    },
    sample: bunJob("Sample factory", ["bun run validate:sample", "bun run run:sample:mock"]),
    browser: bunJob(
      "Browser tests",
      [
        "cd apps/web && bunx playwright install chromium",
        "bun run test:web",
      ],
      {
        // The web app that the build job made, so it isn't built twice.
        inputs: ["**", { from: "build" }],
        // Playwright's CDN redirects the Chromium download to the second host.
        egress: { allow: [NPM, "cdn.playwright.dev", "storage.googleapis.com"] },
      },
    ),
  },
});
