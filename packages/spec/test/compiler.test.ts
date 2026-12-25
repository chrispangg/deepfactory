import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileFactory, computeRunnerHash } from "../src/index.ts";

const tempDirs: string[] = [];

function createFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-spec-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function baseMinimalFactory(): Record<string, string> {
  return {
    "factory.yaml": `schemaVersion: "0.2.0"
name: test-factory
codeForges:
  - github
repositories:
  - owner: acme
    name: core
    deferred: true
  - owner: acme
    name: infra
    deferred: true
secrets:
  - FACTORY_SECRET
mcpServers:
  linear:
    url: https://mcp.linear.app/sse
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
    reasoningLevel: medium
    auth:
      source: environment
  runner: linux-standard
scorerDefaults:
  model: claude-haiku-4-5
  runner: linux-standard
`,
    "runners/linux-standard.yaml": `description: Default Linux runner
platform:
  os: linux
  arch: x86_64
  linux:
    dockerImage: node:22-bookworm
setupCommands:
  - corepack enable
`,
    "workers/foreman/worker.md": `---
workerRole: foreman
---
You are the foreman.
`,
    "workers/implementer/worker.md": `---
workerRole: implement
harness:
  model: claude-opus-4-6
  reasoningLevel: null
  auth: null
secrets:
  - IMPL_ONLY_SECRET
mcpServers: {}
requiredRepos:
  - owner: acme
    name: infra
---
You implement changes.
`,
    "skills/shared-skill/SKILL.md": `---
name: git-hygiene
---
Factory git hygiene skill.
`,
    "workers/implementer/skills/override-skill/SKILL.md": `---
name: git-hygiene
---
Implementer-specific git hygiene override.
`,
  };
}

describe("packages/spec compileFactory", () => {
  test("compiles valid factory and applies SPEC.md §4 inheritance rules accurately", () => {
    const dir = createFixture(baseMinimalFactory());
    const result = compileFactory(dir);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { factory } = result;
    expect(factory.name).toBe("test-factory");
    expect(factory.foreman).toBe("foreman");

    // Foreman inherits defaults
    const foreman = factory.workers.foreman!;
    expect(foreman.execution).toEqual({
      kind: "harness",
      harness: {
        type: "claude-code",
        model: "claude-sonnet-4-6",
        reasoningLevel: "medium",
        auth: { source: "environment" },
      },
    });
    expect(foreman.secrets).toEqual(["FACTORY_SECRET"]);
    expect(Object.keys(foreman.mcpServers)).toEqual(["linear"]);
    expect(foreman.requiredRepos).toEqual([]);
    expect(foreman.skills.find((s) => s.name === "git-hygiene")?.scope).toBe("factory");

    // Implementer overrides harness fields, clears reasoningLevel & auth via null,
    // replaces secrets & mcpServers, adds deferred repo, and overrides shared skill.
    const impl = factory.workers.implementer!;
    expect(impl.execution).toEqual({
      kind: "harness",
      harness: {
        type: "claude-code",
        model: "claude-opus-4-6",
      },
    });
    expect(impl.secrets).toEqual(["IMPL_ONLY_SECRET"]);
    expect(impl.mcpServers).toEqual({});
    expect(impl.requiredRepos.map((r) => `${r.owner}/${r.name}`)).toEqual(["acme/infra"]);
    expect(impl.skills.find((s) => s.name === "git-hygiene")?.scope).toBe("worker");
    expect(impl.spawnableBy).toEqual(["foreman"]);

    // Runner hash is deterministic
    expect(factory.runners["linux-standard"]!.runnerHash).toBe(
      computeRunnerHash({
        os: "linux",
        arch: "x86_64",
        dockerImage: "node:22-bookworm",
        setupCommands: ["corepack enable"],
      }),
    );
  });

  test("rejects duplicate YAML mapping keys per SPEC.md §3", () => {
    const files = baseMinimalFactory();
    files["runners/linux-standard.yaml"] = `description: First
description: Duplicate
platform:
  os: linux
  linux:
    dockerImage: node:22-bookworm
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "YAML_PARSE_ERROR")).toBe(true);
  });

  test("rejects symlinks inside factory tree per SPEC.md §2", () => {
    const dir = createFixture(baseMinimalFactory());
    symlinkSync(join(dir, "runners/linux-standard.yaml"), join(dir, "runners/linked.yaml"));
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "SYMLINK_DISALLOWED")).toBe(true);
  });

  test("requires exactly one effective foreman", () => {
    const files = baseMinimalFactory();
    files["workers/foreman/worker.md"] = `---
workerRole: triage
---
Not a foreman.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "MISSING_FOREMAN")).toBe(true);
  });

  test("enforces multi-forge codeForge disambiguation on repositories and requiredRepos", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `schemaVersion: "0.2.0"
name: multi-forge
codeForges:
  - github
  - gitlab
repositories:
  - owner: acme
    name: core
    codeForge: github
  - owner: acme
    name: core
    codeForge: gitlab
workerDefaults:
  model: claude-sonnet-4-6
`;
    files["workers/implementer/worker.md"] = `---
workerRole: implement
requiredRepos:
  - owner: acme
    name: core
---
Ambiguous repo ref.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "AMBIGUOUS_REPOSITORY")).toBe(true);
  });

  test("validates blueprint reachability, nested scopes, foreman rules, and spawnableBy prohibition", () => {
    const files = baseMinimalFactory();
    files["stages/spec.md"] = "Write a detailed technical spec.";
    files["factory.yaml"] = `${files["factory.yaml"]}
blueprint:
  worker: foreman
  start:
    to: triage
  stages:
    triage:
      worker: foreman
      prompt: Assess scope.
      to:
        - stage: build_loop
          when: Needs implementation.
    build_loop:
      worker: implementer
      start:
        to: spec
      stages:
        spec:
          worker: implementer
          prompt:
            file: stages/spec.md
          to: spec
      to: end
`;
    files["workers/implementer/worker.md"] = `---
workerRole: implement
spawnableBy:
  - foreman
---
Disallowed spawnableBy when blueprint exists.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some((d) => d.code === "SPAWNABLE_BY_DISALLOWED_WITH_BLUEPRINT"),
    ).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "UNREACHABLE_BLUEPRINT_END")).toBe(true);
  });

  test("detects cyclic worker containment and foreman staffed inside nested blueprint scope", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `${files["factory.yaml"]}
blueprint:
  worker: foreman
  start:
    to: outer
  stages:
    outer:
      worker: implementer
      start:
        to: inner
      stages:
        inner:
          worker: implementer
          start:
            to: bad_foreman_leaf
          stages:
            bad_foreman_leaf:
              worker: foreman
              prompt: Illegal nested foreman.
              to: end
          to: end
      to: end
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "CYCLIC_WORKER_CONTAINMENT")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "FOREMAN_IN_NESTED_SCOPE")).toBe(true);
  });

  test("fails closed on hooks and imports/extends by default per SPEC.md", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `${files["factory.yaml"]}
hooks:
  - format: cursor
    repository:
      owner: acme
      name: core
    path: .cursor
    strict: false
`;
    files["imports/platform.yaml"] = `source: github.com:acme/shared-components@v1.0.0
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_HOOKS")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_IMPORTS")).toBe(true);
  });

  test("validates webhook credential headers, scorer label bounds, and automation schedules", () => {
    const files = baseMinimalFactory();
    files["webhooks/sentry.yaml"] = `authMode: signature
signatureScheme: sentry
secretName: SENTRY_SECRET
deliveryIdHeader: Authorization
`;
    files["scorers/quality/scorer.md"] = `---
name: Quality
workers:
  - implementer
passingScore: 0.8
labels:
  - value: good
    score: 0.9
  - value: great
    score: 1.0
---
Judge the diff.
`;
    files["automations/nightly/automation.md"] = `---
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 2 * * *"
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 4 * * *"
---
Run nightly check.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "CREDENTIAL_HEADER_DISALLOWED")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "INVALID_SCORER_LABEL_BOUNDS")).toBe(true);
    expect(result.diagnostics.some((d) => d.code === "MULTIPLE_UNNAMED_SCHEDULES")).toBe(true);
  });

  test("validates benchmark suite 1:1 task file correspondence", () => {
    const files = baseMinimalFactory();
    files["benchmarks/core-bench/suite.yaml"] = `name: Core Bench
worker: implementer
configurations:
  - name: opus
    workers:
      - worker: implementer
        model: claude-opus-4-6
tasks:
  - task-a
`;
    files["benchmarks/core-bench/tasks/task-a.yaml"] = `title: Task A
prompt: Fix A.
successCriteria: Tests pass.
startingRepoRefs:
  - github.com:acme/core@4b825dc642cb6eb9a060e54bf8d69288fbee4904
`;
    files["benchmarks/core-bench/tasks/orphan.yaml"] = `title: Orphan
prompt: Fix orphan.
successCriteria: Tests pass.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "UNREFERENCED_BENCHMARK_TASK")).toBe(true);
  });

  test("rejects more than one non-deferred repository in factory.yaml", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `schemaVersion: "0.2.0"
name: multi-repo-factory
codeForges:
  - github
repositories:
  - owner: acme
    name: frontend
  - owner: acme
    name: backend
workerDefaults:
  model: claude-sonnet-4-6
`;
    files["workers/implementer/worker.md"] = `---
workerRole: implement
---
Implement.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_MULTI_REPO")).toBe(true);
  });

  test("rejects worker requiredRepos that require checking out more than one repository", () => {
    const files = baseMinimalFactory();
    files["workers/implementer/worker.md"] = `---
workerRole: implement
requiredRepos:
  - owner: acme
    name: core
  - owner: acme
    name: infra
---
Needs two repos.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) => d.code === "UNSUPPORTED_MULTI_REPO" && d.file === "workers/implementer/worker.md",
      ),
    ).toBe(true);
  });

  test("rejects combining one non-deferred factory repo with another worker requiredRepo", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = files["factory.yaml"]!.replace(
      "  - owner: acme\n    name: core\n    deferred: true",
      "  - owner: acme\n    name: core",
    );
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) => d.code === "UNSUPPORTED_MULTI_REPO" && d.file === "workers/implementer/worker.md",
      ),
    ).toBe(true);
  });

  test("rejects automation requiredRepos that require checking out more than one repository", () => {
    const files = baseMinimalFactory();
    files["automations/sync/automation.md"] = `---
worker: implementer
requiredRepos:
  - owner: acme
    name: core
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 2 * * *"
---
Sync core and infra.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) => d.code === "UNSUPPORTED_MULTI_REPO" && d.file === "automations/sync/automation.md",
      ),
    ).toBe(true);
  });

  test("rejects benchmark task with more than one startingRepoRefs entry", () => {
    const files = baseMinimalFactory();
    files["benchmarks/multi/suite.yaml"] = `name: Multi Repo Bench
worker: implementer
configurations:
  - name: sonnet
    workers:
      - worker: implementer
        model: claude-sonnet-4-6
tasks:
  - two-repos
`;
    files["benchmarks/multi/tasks/two-repos.yaml"] = `title: Two Repos
prompt: Change both repos.
successCriteria: Both pass.
startingRepoRefs:
  - github.com:acme/core@4b825dc642cb6eb9a060e54bf8d69288fbee4904
  - github.com:acme/infra@4b825dc642cb6eb9a060e54bf8d69288fbee4904
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) =>
          d.code === "UNSUPPORTED_MULTI_REPO" &&
          d.file === "benchmarks/multi/tasks/two-repos.yaml",
      ),
    ).toBe(true);
  });

  test("rejects integrations in factory.yaml", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `${files["factory.yaml"]}
integrations:
  - type: linear
  - type: slack
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_INTEGRATIONS")).toBe(true);
  });

  test("rejects cloudProviders in factory.yaml", () => {
    const files = baseMinimalFactory();
    files["factory.yaml"] = `${files["factory.yaml"]}
cloudProviders:
  aws:
    roleArn: arn:aws:iam::123456789012:role/worker
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics.some((d) => d.code === "UNSUPPORTED_CLOUD_PROVIDERS")).toBe(true);
  });

  test("rejects runner capabilities.computerUse: true", () => {
    const files = baseMinimalFactory();
    files["runners/linux-standard.yaml"] = `description: Runner with GUI
platform:
  os: linux
  linux:
    dockerImage: node:22-bookworm
capabilities:
  computerUse: true
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) => d.code === "UNSUPPORTED_COMPUTER_USE" && d.file === "runners/linux-standard.yaml",
      ),
    ).toBe(true);
  });

  test("rejects repository-hosted hooks even when hook format is supported", () => {
    const files = baseMinimalFactory();
    files["workers/implementer/worker.md"] = `---
workerRole: implement
hooks:
  - format: claude-code
    repository:
      owner: acme
      name: core
    path: .claude/hooks
    strict: false
---
Implementer with repo hook.
`;
    const dir = createFixture(files);
    const result = compileFactory(dir);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(
      result.diagnostics.some(
        (d) => d.code === "UNSUPPORTED_REPO_HOOKS" && d.file === "workers/implementer/worker.md",
      ),
    ).toBe(true);
  });

  test("compiles spawnableBy: [] as empty allowlist and derives blueprint spawnableBy from the graph", () => {
    // Non-blueprint factory: explicit [] stays [], omitted defaults to [foreman]
    const nonBpFiles = baseMinimalFactory();
    nonBpFiles["workers/isolated/worker.md"] = `---
workerRole: custom
spawnableBy: []
---
Cannot be spawned by any worker.
`;
    const nonBpRes = compileFactory(createFixture(nonBpFiles));
    expect(nonBpRes.ok).toBe(true);
    if (!nonBpRes.ok) return;
    expect(nonBpRes.factory.workers.isolated!.spawnableBy).toEqual([]);
    expect(nonBpRes.factory.workers.implementer!.spawnableBy).toEqual(["foreman"]);

    // Blueprint factory: spawnableBy derived from enclosing scope workers
    const bpFiles = baseMinimalFactory();
    bpFiles["workers/lead/worker.md"] = `---
workerRole: spec
---
Leads nested scope.
`;
    bpFiles["workers/unused/worker.md"] = `---
workerRole: custom
---
Not in blueprint.
`;
    bpFiles["factory.yaml"] = `${bpFiles["factory.yaml"]}
blueprint:
  worker: foreman
  start:
    to: build_loop
  stages:
    build_loop:
      worker: lead
      start:
        to: code
      stages:
        code:
          worker: implementer
          prompt: Write code.
          to: end
      to: end
`;
    const bpRes = compileFactory(createFixture(bpFiles));
    expect(bpRes.ok).toBe(true);
    if (!bpRes.ok) return;
    expect(bpRes.factory.workers.foreman!.spawnableBy).toEqual([]);
    expect(bpRes.factory.workers.lead!.spawnableBy).toEqual(["foreman"]);
    expect(bpRes.factory.workers.implementer!.spawnableBy).toEqual(["lead"]);
    expect(bpRes.factory.workers.unused!.spawnableBy).toEqual([]);
  });
});
