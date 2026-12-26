import { origin, type JobSpec } from "@origin/ci";

const BUN_VERSION = "1.5.0";
const NPM = "registry.npmjs.org";

/** Where `main` is copied after each merge. The contributing guide says how to set it up. */
const GITHUB_COPY = {
  repo: "chrispangg/deepfactory",
  // Whether the GITHUB_SYNC_KEY secret exists. Without it, set this to false and the job only says that it
  // skipped, because Origin fails a job that names a missing secret before the job can check for it.
  hasKey: true,
};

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

origin(({ event, branch }) => ({
  on: { pull_request: true, push: { branches: ["main"] } },
  jobs: {
    types: bunJob("Types", ["bun run typecheck"]),
    // Most tests wait for servers and timers, so four files at a time fit on the job's two CPUs.
    unit: bunJob("Unit tests", ["bun test --parallel=4"]),
    // The command as one file takes its list of licenses from the web app's build, so it comes right after it.
    build: bunJob("Web build", ["bun run build:web", "bun run build:cli", "bun run build:demo", "bun run build:site"], {
      outputs: ["apps/web/out/**", "apps/web/out-demo/**", "apps/site/out/**"],
    }),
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
    // A push to main has no base to compare with, and the pull request was checked already.
    ...(event === "pull_request" && {
      "docs-changed": {
        name: "Docs change check",
        timeout: "5m",
        egress: { allow: [] },
        // A pull request is tested as a merge, and its first parent is the base branch.
        steps: ["node apps/web/scripts/check-docs-changed.mjs HEAD^1"],
      },
    }),
    sample: bunJob("Sample factory", [
      "bun run validate:factory",
      "bun run run:factory:mock",
      "bun run validate:sample",
      "bun run run:sample:mock",
    ]),
    browser: bunJob(
      "Browser tests",
      [
        "cd apps/web && bunx playwright install --only-shell chromium",
        "bun run test:web",
      ],
      {
        // The web app, demo and website that the build job made, so they aren't built twice.
        inputs: ["**", { from: "build" }],
        // Playwright's CDN redirects the Chromium download to the second host.
        egress: { allow: [NPM, "cdn.playwright.dev", "storage.googleapis.com"] },
      },
    ),
    services: {
      name: "Docker and PostgreSQL",
      // The default image has no Docker daemon.
      // This is docker:29.10.2-dind. Origin's digest format, `name@sha256:...`, has no tag.
      image: "docker@sha256:2e5afaf0dca61bfd7da2939d4d446772b9fdcd2f9da0d18a4613d4a454dfb30c",
      capabilities: ["docker"],
      timeout: "15m",
      selectOn: [
        "packages/{adapter-sandbox-docker,adapter-store-drizzle}/**",
        "packages/{core,protocol,spec}/src/**",
        "packages/core/test/session-restore.test.ts",
        "apps/cli/**",
        "package.json",
        "bun.lock",
      ],
      // Lets this be a required check: a pull request that doesn't need it counts as passing.
      reportWhenUnselected: "skipped",
      // The last two are for the tests of what a sandbox reaches.
      egress: { allow: [NPM, "cdn.alpinelinux.org", "github.com", "nodejs.org"] },
      env: {
        DEEPFACTORY_TEST_DOCKER_IMAGE: "deepfactory-test:1",
        DEEPFACTORY_TEST_POSTGRES_URL: "postgres://postgres@127.0.0.1:5432/postgres",
      },
      steps: [
        // `git-daemon` has the HTTP server that containers clone from.
        "apk add --no-cache curl git git-daemon libstdc++ nodejs npm postgresql17",
        ...installBun,
        // npm on this image doesn't run install scripts.
        "cd /tmp/bun/node_modules/bun && node install.js",
        "bun install --frozen-lockfile",
        [
          "mkdir -p /run/postgresql /tmp/postgres",
          "chown postgres /run/postgresql /tmp/postgres",
          'su postgres -c "initdb -D /tmp/postgres -A trust --no-sync"',
          'su postgres -c "pg_ctl -D /tmp/postgres -l /tmp/postgres/log -o \'-c fsync=off -c synchronous_commit=off -c max_connections=300\' -w start"',
        ].join("\n"),
        // This machine drops forwarded packets in the old iptables, where Docker's rules for its networks
        // aren't. Without this, that includes packets from one container to another.
        "sysctl -w net.bridge.bridge-nf-call-iptables=0",
        // Not pulled from Docker Hub, whose downloads come from hosts that change.
        [
          "apk add --no-cache --initdb --root /tmp/image --keys-dir /etc/apk/keys --repositories-file /etc/apk/repositories alpine-baselayout busybox curl git nodejs",
          'tar -C /tmp/image -c . | docker import - "$DEEPFACTORY_TEST_DOCKER_IMAGE"',
          // Stands in for the default image, which each sandbox's network forwarder runs on.
          'docker tag "$DEEPFACTORY_TEST_DOCKER_IMAGE" deepfactory-agents:2',
        ].join("\n"),
        // Docker and PostgreSQL tests use isolated containers and databases, so they overlap cleanly;
        // buffer each stream so logs stay readable and propagate both exit codes.
        [
          "log_dir=$(mktemp -d)",
          'bun test --parallel=4 packages/adapter-sandbox-docker packages/core/test/session-restore.test.ts apps/cli/test/docker-blueprint.test.ts apps/cli/test/docker-parallel.test.ts apps/cli/test/docker-recovery.test.ts >"$log_dir/docker.log" 2>&1 &',
          "docker_pid=$!",
          // The unit tests check the same cases on SQLite.
          'bun test --parallel=4 packages/adapter-store-drizzle apps/cli/test -t postgres >"$log_dir/postgres.log" 2>&1 &',
          "postgres_pid=$!",
          'docker_rc=0; wait "$docker_pid" || docker_rc=$?',
          'postgres_rc=0; wait "$postgres_pid" || postgres_rc=$?',
          'echo "=== Docker tests (exit $docker_rc) ==="',
          'cat "$log_dir/docker.log"',
          'echo "=== PostgreSQL tests (exit $postgres_rc) ==="',
          'cat "$log_dir/postgres.log"',
          'rm -rf "$log_dir"',
          '[ "$docker_rc" -eq 0 ] && [ "$postgres_rc" -eq 0 ]',
        ].join("\n"),
      ],
    },
    // A pull request could edit this condition, so the secret's own setting must also release it only to main.
    ...(event === "push" &&
      branch === "main" && {
        "github-sync": {
          name: "Copy main to GitHub",
          timeout: "5m",
          platform: { cpu: 1, memory: "1Gi", disk: "8Gi" },
          selectOn: ["**"],
          runOnEmptyPush: true,
          alwaysRun: true,
          // The checkout has the full Git history whatever this says.
          inputs: ["scripts/github-sync.sh"],
          // Runs last, so it doesn't take a machine from the checks, and doesn't fail the run.
          needs: ["unit", "browser"],
          afterNeeds: "finished",
          allowFailure: true,
          // Origin refuses a job that has secrets unless it blocks all other hosts.
          egress: { mode: "block", allow: ["github.com"], tcp: ["github.com:22"] },
          ...(GITHUB_COPY.hasKey && { secrets: ["GITHUB_SYNC_KEY"] }),
          steps: [`sh scripts/github-sync.sh ${GITHUB_COPY.repo}`],
        },
      }),
  },
}));
