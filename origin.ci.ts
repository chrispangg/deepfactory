import { origin, type JobSpec } from "@origin/ci";

const BUN_VERSION = "1.5.0";
const NPM = "registry.npmjs.org";
const LIGHT_PLATFORM = { cpu: 1, memory: "1Gi", disk: "8Gi" };

/** Workspace manifests required by `bun install --frozen-lockfile`. */
const WORKSPACE_MANIFESTS = [
  "package.json",
  "bun.lock",
  "packages/*/package.json",
  "apps/*/package.json",
];

/** Backend package and CLI source, plus the pure-TS files `@deepagentsdk/factory-web` exports to the CLI. */
const CORE_SRC = [
  "packages/*/src/**",
  "packages/adapter-store-drizzle/drizzle/**",
  "packages/spec/schemas/**",
  "apps/cli/src/**",
  "apps/web/src/features/chat/utils/**",
  "apps/web/src/lib/**",
  "apps/web/src/types/**",
];

/** Paths whose changes select the unit test suite (general docs MDX pages are omitted so docs-only PRs skip it). */
const UNIT_SELECT_ON = [
  ...WORKSPACE_MANIFESTS,
  "bunfig.toml",
  "tsconfig.json",
  "test/**",
  "packages/**",
  "apps/cli/**",
  "apps/site/**",
  "apps/web/src/**",
  "apps/web/test/**",
  "apps/web/scripts/**",
  "apps/web/next.config.mjs",
  "apps/web/tsconfig.json",
  "apps/web/tsconfig.test.json",
  "apps/web/content/docs/developers/contributing.mdx",
  "apps/web/content/docs/self-hosting/security-and-networking.mdx",
  "demo/**",
  "factory/**",
  "examples/**",
  "scripts/github-sync.sh",
  "scripts/typecheck.ts",
  "AGENTS.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "Dockerfile",
  "docker-compose.yml",
  "docker-compose.dind.yml",
  ".env.example",
  "deploy/docker/entrypoint.sh",
  "deploy/dokploy/docker-compose.azure-aca.yml",
  "deploy/azure-aca/main.bicep",
  "origin.ci.ts",
  ".github/workflows/ci.yml",
  ".cursor/cloud-agent/install.sh",
];

/** Where `main` is copied after each merge. The contributing guide says how to set it up. */
const GITHUB_COPY = {
  repo: "chrispangg/deepfactory",
  // The repository is public. This passes --allow-public so github-sync.sh accepts HTTP 200 from its
  // pre-flight check; without it, the script refuses to copy to a public repository.
  allowPublic: true,
  // Whether the GITHUB_SYNC_KEY secret exists. Without it, set this to false and the job only says that it
  // skipped, because Origin fails a job that names a missing secret before the job can check for it.
  hasKey: true,
};

const installBun = [
  `npm install --prefix /tmp/bun --no-audit --no-fund bun@${BUN_VERSION}`,
  'echo /tmp/bun/node_modules/.bin >> "$ORIGIN_CI_PATH"',
];

/** A cacheable job with Bun and the packages from bun.lock installed. */
function bunJob(name: string, steps: string[], options: Partial<JobSpec> = {}): JobSpec {
  const { env, ...rest } = options;
  return {
    name,
    timeout: "20m",
    egress: { allow: [NPM], reproducible: true },
    checkout: { git: false },
    reportWhenUnselected: "skipped",
    ...rest,
    env: { NEXT_TELEMETRY_DISABLED: "1", ...env },
    steps: [...installBun, "bun install --frozen-lockfile", ...steps],
  };
}

origin(({ event, branch }) => {
  // Post-merge pushes to `main` only copy the verified merge commit to GitHub, rather than
  // re-running the full PR check suite and occupying the repository's concurrency slots.
  if (event === "push" && branch === "main") {
    return {
      on: { pull_request: true, push: { branches: ["main"] } },
      jobs: {
        // A pull request could edit this condition, so the secret's own setting must also release it only to main.
        "github-sync": {
          name: "Copy main to GitHub",
          timeout: "5m",
          platform: LIGHT_PLATFORM,
          selectOn: ["**"],
          runOnEmptyPush: true,
          alwaysRun: true,
          // The checkout has the full Git history whatever this says.
          inputs: ["scripts/github-sync.sh"],
          // Origin refuses a job that has secrets unless it blocks all other hosts.
          egress: { mode: "block", allow: ["github.com"], tcp: ["github.com:22"] },
          ...(GITHUB_COPY.hasKey && { secrets: ["GITHUB_SYNC_KEY"] }),
          steps: [`sh scripts/github-sync.sh${GITHUB_COPY.allowPublic ? " --allow-public" : ""} ${GITHUB_COPY.repo}`],
        },
      },
    };
  }

  return {
    on: { pull_request: true, push: { branches: ["main"] } },
    jobs: {
      types: bunJob("Types", ["bun run typecheck"], {
        inputs: [
          ...WORKSPACE_MANIFESTS,
          "tsconfig.json",
          "scripts/**/*.ts",
          "test/**/*.ts",
          "packages/*/src/**",
          "packages/*/test/**",
          "packages/adapter-store-drizzle/drizzle/**",
          "packages/spec/schemas/**",
          "apps/cli/src/**",
          "apps/cli/test/**",
          "apps/cli/scripts/**",
          "demo/tsconfig.json",
          "demo/*.ts",
          "apps/site/tsconfig.json",
          "apps/site/**/*.ts",
          "apps/web/tsconfig.json",
          "apps/web/tsconfig.test.json",
          "apps/web/next.config.mjs",
          "apps/web/playwright.config.ts",
          "apps/web/src/**",
          "apps/web/test/**",
          "apps/web/e2e/**",
        ],
      }),
      // Most tests wait for servers and timers, so four files at a time fit on the job's two CPUs.
      unit: bunJob("Unit tests", ["bun test --parallel=4"], {
        selectOn: UNIT_SELECT_ON,
        // `apps/web/test/check-scripts.test.ts` checks that every docs page listed in AGENTS.md exists.
        inputs: [...UNIT_SELECT_ON, "apps/web/content/docs/**"],
      }),
      // Collect web licenses right after `build:web` (before `build:demo` rewrites `apps/web/.next`),
      // then compile the CLI in parallel with `build:demo && build:site`. `types` already checks TS.
      build: bunJob(
        "Web build",
        [
          "bun run build:web",
          [
            "bun apps/cli/scripts/build-file.ts --licenses-only dist/LICENSES.txt || exit $?",
            "bun run build:cli -- --licenses dist/LICENSES.txt & pid_cli=$!",
            "(bun run build:demo && bun run build:site) & pid_demo=$!",
            "status=0",
            'wait "$pid_cli" || status=$?',
            'wait "$pid_demo" || status=$?',
            'exit "$status"',
          ].join("\n"),
        ],
        {
          env: { DEEPFACTORY_SKIP_NEXT_TYPECHECK: "1" },
          inputs: [
            ...WORKSPACE_MANIFESTS,
            "tsconfig.json",
            ...CORE_SRC,
            "apps/cli/scripts/**",
            "apps/cli/licenses/**",
            "apps/web/next.config.mjs",
            "apps/web/postcss.config.mjs",
            "apps/web/tsconfig.json",
            "apps/web/components.json",
            "apps/web/src/**",
            "apps/web/content/docs/**",
            "demo/tsconfig.json",
            "demo/build.ts",
            "demo/recording.ts",
            "demo/recording.json",
            "demo/stand-in.ts",
            "apps/site/tsconfig.json",
            "apps/site/build.ts",
            "apps/site/config.ts",
            "apps/site/render.ts",
            "apps/site/runs.ts",
            "apps/site/src/**",
            "LICENSE",
            "THIRD_PARTY_NOTICES.md",
          ],
          outputs: ["apps/web/out/**", "apps/web/out-demo/**", "apps/site/out/**"],
        },
      ),
      docs: bunJob("Docs check", ["bun run docs:check"], {
        platform: LIGHT_PLATFORM,
        inputs: [
          ...WORKSPACE_MANIFESTS,
          "apps/web/content/docs/**",
          "apps/web/scripts/check-docs.mjs",
          "apps/web/src/app/**",
          "apps/web/next.config.mjs",
        ],
      }),
      imports: {
        name: "Web import check",
        timeout: "5m",
        platform: LIGHT_PLATFORM,
        selectOn: ["**"],
        inputs: ["apps/web/src/**", "apps/web/scripts/check-imports.mjs"],
        egress: { allow: [] },
        checkout: { git: false },
        steps: ["node apps/web/scripts/check-imports.mjs"],
      },
      // A pull request is tested as a merge, and its first parent is the base branch, so git history is required.
      ...(event === "pull_request" && {
        "docs-changed": {
          name: "Docs change check",
          timeout: "5m",
          platform: LIGHT_PLATFORM,
          egress: { allow: [] },
          steps: ["node apps/web/scripts/check-docs-changed.mjs HEAD^1"],
        },
      }),
      sample: bunJob(
        "Sample factory",
        [
          "bun run validate:factory",
          "bun run run:factory:mock",
          "bun run validate:sample",
          "bun run run:sample:mock",
        ],
        {
          platform: LIGHT_PLATFORM,
          inputs: [
            ...WORKSPACE_MANIFESTS,
            "tsconfig.json",
            ...CORE_SRC,
            "factory/**",
            "examples/sample-factory/**",
          ],
        },
      ),
      browser: bunJob(
        "Browser tests",
        [
          "cd apps/web && bunx playwright install --only-shell chromium",
          "bun run test:web",
        ],
        {
          // The web app, demo and website that the build job made, so they aren't built twice.
          inputs: [
            ...WORKSPACE_MANIFESTS,
            "tsconfig.json",
            "test/setup.ts",
            ...CORE_SRC,
            "apps/web/playwright.config.ts",
            "apps/web/tsconfig.json",
            "apps/web/tsconfig.test.json",
            "apps/web/e2e/**",
            "examples/sample-factory/**",
            "demo/serve.ts",
            "demo/recording.ts",
            "demo/recording.json",
            "apps/site/serve.ts",
            { from: "build" },
          ],
          // Playwright's CDN redirects the Chromium download to the second host.
          egress: { allow: [NPM, "cdn.playwright.dev", "storage.googleapis.com"], reproducible: true },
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
          "packages/core/test/task-creation-event-order.test.ts",
          "packages/core/test/task-run-sync.test.ts",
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
            'docker tag "$DEEPFACTORY_TEST_DOCKER_IMAGE" deepfactory-agents:3',
          ].join("\n"),
          // The Docker suite starts containers, so it and the PostgreSQL suite run one after the other:
          // on a two-CPU runner, overlapping them made the Docker tests miss their timeouts. Each suite
          // writes to its own log so both exit codes are reported, and the Docker suite runs two files
          // at a time because each one is mostly waiting on containers.
          [
            "log_dir=$(mktemp -d)",
            'docker_rc=0; bun test --parallel=2 packages/adapter-sandbox-docker packages/core/test/session-restore.test.ts apps/cli/test/docker-blueprint.test.ts apps/cli/test/docker-parallel.test.ts apps/cli/test/docker-recovery.test.ts --timeout 30000 >"$log_dir/docker.log" 2>&1 || docker_rc=$?',
            // The unit tests check the same cases on SQLite.
            'postgres_rc=0; bun test --parallel=4 packages/adapter-store-drizzle apps/cli/test packages/core/test/task-creation-event-order.test.ts packages/core/test/task-run-sync.test.ts -t postgres --timeout 30000 >"$log_dir/postgres.log" 2>&1 || postgres_rc=$?',
            'echo "=== Docker tests (exit $docker_rc) ==="',
            'cat "$log_dir/docker.log"',
            'echo "=== PostgreSQL tests (exit $postgres_rc) ==="',
            'cat "$log_dir/postgres.log"',
            'rm -rf "$log_dir"',
            '[ "$docker_rc" -eq 0 ] && [ "$postgres_rc" -eq 0 ]',
          ].join("\n"),
        ],
      },
    },
  };
});
