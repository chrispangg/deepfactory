import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileFactory, deepMergeExtends } from "../src/index.ts";

const tempDirs: string[] = [];

function createFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-extends-test-"));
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

describe("packages/spec local extends resolution", () => {
  test("resolves factory.yaml local extends with scalar override, map merge, and additive lists", () => {
    const dir = createFixture({
      "shared/base-factory.yaml": `schemaVersion: "0.2.0"
name: base-factory
description: Base description
codeForges:
  - github
repositories:
  - owner: acme
    name: core
  - owner: acme
    name: infra
    deferred: true
secrets:
  - BASE_SECRET
  - SHARED_SECRET
mcpServers:
  linear:
    url: https://mcp.linear.app/sse
    headers:
      X-Base: "1"
  local-tools:
    command: npx
    args:
      - "-y"
      - "@acme/tools"
    env:
      BASE_ENV: "from-base"
      OVERRIDE_ENV: "from-base"
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
    reasoningLevel: medium
`,
      "factory.yaml": `extends: ./shared/base-factory.yaml
name: child-factory
secrets:
  - SHARED_SECRET
  - CHILD_SECRET
mcpServers:
  local-tools:
    command: npx
    args:
      - "-y"
      - "@acme/tools"
    env:
      OVERRIDE_ENV: "from-child"
      CHILD_ENV: "only-child"
  github:
    url: https://mcp.github.example/sse
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
You are the foreman.
`,
    });

    const result = compileFactory(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { factory } = result;
    // Scalar override + inherited description
    expect(factory.name).toBe("child-factory");
    expect(factory.description).toBe("Base description");

    // Additive deduplicated list
    expect(factory.secrets).toEqual(["BASE_SECRET", "SHARED_SECRET", "CHILD_SECRET"]);

    // Map merge for mcpServers and nested env
    expect(Object.keys(factory.mcpServers).sort()).toEqual(["github", "linear", "local-tools"]);
    expect(factory.mcpServers["local-tools"]?.env).toEqual({
      BASE_ENV: "from-base",
      CHILD_ENV: "only-child",
      OVERRIDE_ENV: "from-child",
    });
    expect(factory.mcpServers.linear?.url).toBe("https://mcp.linear.app/sse");
    expect(factory.mcpServers.github?.url).toBe("https://mcp.github.example/sse");
  });

  test("resolves multi-level and array extends for workers/<name>/worker.md frontmatter", () => {
    const dir = createFixture({
      "factory.yaml": `schemaVersion: "0.2.0"
name: worker-extends-factory
codeForges:
  - github
repositories:
  - owner: acme
    name: core
  - owner: acme
    name: infra
    deferred: true
  - owner: acme
    name: docs
    deferred: true
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
`,
      "templates/base-worker.md": `---
description: Base worker template
secrets:
  - BASE_TOKEN
  - COMMON_TOKEN
mcpServers:
  linear:
    url: https://mcp.linear.app/sse
  tooling:
    command: tool-cli
    env:
      TOOL_MODE: base
      KEEP_ME: yes
requiredRepos:
  - owner: acme
    name: infra
---
Inherited base worker instructions.
`,
      "templates/overlay.yaml": `secrets:
  - OVERLAY_TOKEN
mcpServers:
  tooling:
    command: tool-cli
    env:
      TOOL_MODE: overlay
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman prompt.
`,
      "workers/implementer/worker.md": `---
extends:
  - ../../templates/base-worker.md
  - ../../templates/overlay.yaml
workerRole: implement
description: Specialized implementer
harness:
  model: claude-opus-4-6
secrets:
  - COMMON_TOKEN
  - IMPL_TOKEN
mcpServers:
  github:
    url: https://mcp.github.example/sse
requiredRepos:
  - owner: acme
    name: infra
  - owner: acme
    name: docs
---
`,
    });

    const closed = compileFactory(dir);
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.diagnostics.some((d) => d.code === "UNSUPPORTED_MULTI_REPO")).toBe(true);
    }

    const result = compileFactory(dir, { allowUnsupportedFeatures: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const impl = result.factory.workers.implementer!;
    expect(impl.description).toBe("Specialized implementer");
    // Empty child markdown body inherits parent body
    expect(impl.prompt).toBe("Inherited base worker instructions.");
    expect(impl.execution).toEqual({
      kind: "harness",
      harness: {
        type: "claude-code",
        model: "claude-opus-4-6",
      },
    });
    expect(impl.secrets).toEqual(["BASE_TOKEN", "COMMON_TOKEN", "OVERLAY_TOKEN", "IMPL_TOKEN"]);
    expect(impl.mcpServers.linear?.url).toBe("https://mcp.linear.app/sse");
    expect(impl.mcpServers.github?.url).toBe("https://mcp.github.example/sse");
    expect(impl.mcpServers.tooling?.env).toEqual({
      KEEP_ME: "yes",
      TOOL_MODE: "overlay",
    });
    expect(impl.requiredRepos.map((r) => `${r.owner}/${r.name}`)).toEqual([
      "acme/core",
      "acme/docs",
      "acme/infra",
    ]);
  });

  test("allows diamond local extends without false cycle errors", () => {
    const dir = createFixture({
      "shared/root.yaml": `schemaVersion: "0.2.0"
name: root
repositories:
  - owner: acme
    name: core
secrets:
  - ROOT_SECRET
workerDefaults:
  model: claude-sonnet-4-6
`,
      "shared/left.yaml": `extends: ./root.yaml
secrets:
  - LEFT_SECRET
`,
      "shared/right.yaml": `extends: ./root.yaml
secrets:
  - RIGHT_SECRET
`,
      "factory.yaml": `extends:
  - ./shared/left.yaml
  - ./shared/right.yaml
name: diamond-factory
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
    });

    const result = compileFactory(dir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.factory.secrets).toEqual(["ROOT_SECRET", "LEFT_SECRET", "RIGHT_SECRET"]);
  });

  test("detects cyclic extends in factory.yaml and worker.md and returns CYCLIC_EXTENDS", () => {
    const factoryCycleDir = createFixture({
      "factory.yaml": `extends: ./a.yaml
schemaVersion: "0.2.0"
name: cyclic
repositories: []
workerDefaults:
  model: claude-sonnet-4-6
`,
      "a.yaml": `extends: ./b.yaml
description: file a
`,
      "b.yaml": `extends: ./a.yaml
description: file b
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
    });

    const res1 = compileFactory(factoryCycleDir);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.diagnostics.some((d) => d.code === "CYCLIC_EXTENDS")).toBe(true);
    }

    const workerCycleDir = createFixture({
      "factory.yaml": `schemaVersion: "0.2.0"
name: worker-cyclic
repositories:
  - owner: acme
    name: core
workerDefaults:
  model: claude-sonnet-4-6
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
      "workers/a/worker.md": `---
extends: ../b/worker.md
---
A
`,
      "workers/b/worker.md": `---
extends: ../a/worker.md
---
B
`,
    });

    const res2 = compileFactory(workerCycleDir);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.diagnostics.some((d) => d.code === "CYCLIC_EXTENDS")).toBe(true);
    }
  });

  test("rejects path traversal and symlinks in local extends", () => {
    const escapeDir = createFixture({
      "factory.yaml": `extends: ../../etc/passwd
schemaVersion: "0.2.0"
name: escape
repositories: []
workerDefaults:
  model: claude-sonnet-4-6
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
    });

    const escapeRes = compileFactory(escapeDir);
    expect(escapeRes.ok).toBe(false);
    if (!escapeRes.ok) {
      expect(escapeRes.diagnostics.some((d) => d.code === "EXTENDS_PATH_ESCAPE")).toBe(true);
    }

    const symlinkDir = createFixture({
      "shared/real-base.yaml": `schemaVersion: "0.2.0"
name: real-base
repositories:
  - owner: acme
    name: core
workerDefaults:
  model: claude-sonnet-4-6
`,
      "factory.yaml": `extends: ./shared/link-base.yaml
name: linked
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
    });
    symlinkSync(
      join(symlinkDir, "shared/real-base.yaml"),
      join(symlinkDir, "shared/link-base.yaml"),
    );

    const symRes = compileFactory(symlinkDir);
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) {
      expect(symRes.diagnostics.some((d) => d.code === "SYMLINK_DISALLOWED")).toBe(true);
    }
  });

  test("preserves fail-closed UNSUPPORTED_EXTENDS for unresolved remote/package imports", () => {
    const dir = createFixture({
      "factory.yaml": `schemaVersion: "0.2.0"
name: remote-extends
extends: platform/standard-settings
repositories:
  - owner: acme
    name: core
workerDefaults:
  model: claude-sonnet-4-6
`,
      "workers/foreman/worker.md": `---
workerRole: foreman
---
Foreman.
`,
    });

    const closed = compileFactory(dir);
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.diagnostics.some((d) => d.code === "UNSUPPORTED_EXTENDS")).toBe(true);
    }

    const allowed = compileFactory(dir, { allowUnsupportedExtends: true });
    expect(allowed.ok).toBe(true);
  });

  test("deepMergeExtends helper merges maps, additive lists, and scalar overrides deterministically", () => {
    const merged = deepMergeExtends(
      {
        name: "parent",
        secrets: ["A", "B"],
        requiredRepos: [{ owner: "acme", name: "core" }],
        mcpServers: {
          a: { command: "cmd-a", env: { K1: "1", K2: "old" } },
        },
      },
      {
        name: "child",
        secrets: ["B", "C"],
        requiredRepos: [
          { owner: "acme", name: "core" },
          { owner: "acme", name: "infra" },
        ],
        mcpServers: {
          a: { command: "cmd-a", env: { K2: "new", K3: "3" } },
          b: { url: "https://mcp.example/sse" },
        },
      },
    );

    expect(merged).toEqual({
      name: "child",
      secrets: ["A", "B", "C"],
      requiredRepos: [
        { owner: "acme", name: "core" },
        { owner: "acme", name: "infra" },
      ],
      mcpServers: {
        a: { command: "cmd-a", env: { K1: "1", K2: "new", K3: "3" } },
        b: { url: "https://mcp.example/sse" },
      },
    });
  });
});
