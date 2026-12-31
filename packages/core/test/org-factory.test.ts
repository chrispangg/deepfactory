import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { FactorySourceFile, RunRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  compileFactoryConfigFiles,
  createControlPlaneHandler,
  RepoFactoryRefusedError,
  type FactoryChoice,
  type RepoFactories,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function miniFactoryFiles(name: string): Record<string, string> {
  return {
    "factory.yaml": `schemaVersion: "0.2.0"
name: ${name}
description: ${name} test factory
repositories:
  - owner: acme
    name: shop
workerDefaults:
  harness:
    type: claude-code
    model: claude-sonnet-4-6
`,
    "workers/lead/worker.md": `---
workerRole: foreman
---
Lead the ${name} work.
`,
  };
}

function fakeRepoFactories(name = "repo-factory"): RepoFactories {
  const files = miniFactoryFiles(name);
  const compiled = compileFactoryConfigFiles(files);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const sourceFiles: FactorySourceFile[] = compiled.sourceFiles;
  const fake = {
    withSignIn() {
      return fake;
    },
    async choose(
      spec: { owner?: string; name?: string; [key: string]: unknown } | undefined,
      choice: FactoryChoice | undefined,
    ) {
      if (!spec) {
        if (choice === "repo") throw new RepoFactoryRefusedError("Choose a repo to use its own factory.");
        return {};
      }
      const repo = { ...spec, baseBranch: "main" };
      if (choice === "server") return { repo };
      return {
        repo,
        factory: compiled.compiled,
        factoryFiles: sourceFiles,
        factorySource: {
          codeForge: "github",
          owner: spec.owner ?? "acme",
          name: spec.name ?? "shop",
          branch: "main",
          commit: "a".repeat(40),
        },
      };
    },
  };
  return fake as unknown as RepoFactories;
}

function buildServer(opts: { repoFactories?: RepoFactories } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-org-factory-test-"));
  tempDirs.push(dir);
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const engineOptions = {
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock" as const,
    factory: compiled.factory,
  };
  const runEngine = new CloudAgentRunEngine(engineOptions);
  const orchestrator = new BlueprintOrchestrator({ ...engineOptions, runEngine });
  seedTestAccounts(stateStore, [
    { name: "alice", email: "alice@example.com", role: "admin", key: "alice-admin-key" },
    { name: "bob", email: "bob@example.com", role: "member", key: "bob-org-admin-key" },
    { name: "carol", email: "carol@example.com", role: "member", key: "carol-team-admin-key" },
    { name: "dave", email: "dave@example.com", role: "member", key: "dave-member-key" },
    { name: "eve", email: "eve@example.com", role: "member", key: "eve-outsider-key" },
  ]);
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    ...(opts.repoFactories ? { repoFactories: opts.repoFactories } : {}),
    auth: { enabled: true, sessionSecret: "test-secret-org-factory" },
  });
  const request = async (path: string, init: RequestInit = {}) => {
    const res = await handler(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      }),
    );
    const text = await res.text();
    let body: Record<string, any> = {};
    try {
      body = text.trim() ? (JSON.parse(text) as Record<string, any>) : {};
    } catch {
      body = { text };
    }
    return { status: res.status, body, raw: text };
  };
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  return { stateStore, handler, request, auth, close: () => stateStore.close() };
}

async function createOrgTeamWorkspace(ctx: ReturnType<typeof buildServer>) {
  // Any authenticated request bootstraps the default tenancy rows first.
  expect((await ctx.request("/api/v1/workspaces", { headers: ctx.auth("alice-admin-key") })).status).toBe(200);
  const orgRes = await ctx.request("/api/v1/organizations", {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({ name: "Factory Org" }),
  });
  expect(orgRes.status).toBe(201);
  const orgId = String(orgRes.body.organization.id);

  const addBob = await ctx.request(`/api/v1/organizations/${orgId}/members`, {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({ email: "bob@example.com", role: "admin" }),
  });
  expect(addBob.status).toBe(201);
  for (const email of ["carol@example.com", "dave@example.com"]) {
    const added = await ctx.request(`/api/v1/organizations/${orgId}/members`, {
      method: "POST",
      headers: ctx.auth("alice-admin-key"),
      body: JSON.stringify({ email, role: "member" }),
    });
    expect(added.status).toBe(201);
  }
  const teamRes = await ctx.request(`/api/v1/organizations/${orgId}/teams`, {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({ name: "Platform" }),
  });
  expect(teamRes.status).toBe(201);
  const teamId = String(teamRes.body.team.id);
  for (const [email, role] of [
    ["carol@example.com", "admin"],
    ["dave@example.com", "member"],
  ] as const) {
    const added = await ctx.request(`/api/v1/teams/${teamId}/members`, {
      method: "POST",
      headers: ctx.auth("alice-admin-key"),
      body: JSON.stringify({ email, role }),
    });
    expect(added.status).toBe(201);
  }
  const wsRes = await ctx.request("/api/v1/workspaces", {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({
      name: "Shared Factory Workspace",
      organizationId: orgId,
      teamId,
    }),
  });
  expect(wsRes.status).toBe(201);
  const workspaceId = String(wsRes.body.workspace.id);
  return { orgId, teamId, workspaceId };
}

describe("organization default factories, team overrides and resolution", () => {
  test("enforces permissions and validates/saves/clears org default factory snapshots", async () => {
    const ctx = buildServer();
    try {
      const { orgId } = await createOrgTeamWorkspace(ctx);

      // Initial defaults: override off, no default factory, effective instance.
      const initial = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        headers: ctx.auth("bob-org-admin-key"),
      });
      expect(initial.status).toBe(200);
      expect(initial.body.allowTeamFactoryOverride).toBe(false);
      expect(initial.body.defaultFactory).toBeNull();
      expect(initial.body.effectiveFactory.source).toBe("instance");
      expect(initial.body.canManage).toBe(true);

      // Non-member cannot read; org member can read but not edit; org admin can edit.
      expect(
        (await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
          headers: ctx.auth("eve-outsider-key"),
        })).status,
      ).toBe(403);
      const memberRead = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        headers: ctx.auth("dave-member-key"),
      });
      expect(memberRead.status).toBe(200);
      expect(memberRead.body.canManage).toBe(false);
      expect(
        (await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
          method: "PUT",
          headers: ctx.auth("dave-member-key"),
          body: JSON.stringify({ files: miniFactoryFiles("org-factory") }),
        })).status,
      ).toBe(403);

      // Invalid Open Factory Spec files are rejected with diagnostics and nothing is saved.
      const invalid = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: { "factory.yaml": 'schemaVersion: "0.2.0"\n' } }),
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body.diagnostics.length).toBeGreaterThan(0);
      expect(invalid.body.code).toBe("INVALID_FACTORY");

      // validateOnly compiles and previews without saving or creating a snapshot.
      const orgFiles = miniFactoryFiles("org-factory");
      const validated = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: orgFiles, validateOnly: true }),
      });
      expect(validated.status).toBe(200);
      expect(validated.body.ok).toBe(true);
      expect(validated.body.saved).toBe(false);
      expect(validated.body.summary.name).toBe("org-factory");
      expect(validated.body.summary.workers).toEqual(["lead"]);
      expect(validated.body.defaultFactory).toBeNull();

      // Saving compiles, stores files + canonical snapshot id, and updates effective resolution.
      const saved = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: orgFiles }),
      });
      expect(saved.status).toBe(200);
      expect(saved.body.ok).toBe(true);
      expect(saved.body.saved).toBe(true);
      expect(saved.body.defaultFactory.factoryName).toBe("org-factory");
      expect(saved.body.defaultFactory.files).toEqual(orgFiles);
      expect(saved.body.defaultFactory.snapshotId).toMatch(/^snap-/);
      expect(saved.body.effectiveFactory.source).toBe("organization");
      expect(saved.body.effectiveFactory.factoryName).toBe("org-factory");
      expect(saved.body.effectiveFactory.reason.toLowerCase()).toContain("organization default");

      const snapshot = await ctx.stateStore.getSnapshot(saved.body.defaultFactory.snapshotId);
      expect(snapshot?.compiledIr.name).toBe("org-factory");
      expect(snapshot?.files?.map((file) => file.path)).toContain("factory.yaml");
      expect(snapshot?.files?.map((file) => file.path)).toContain("workers/lead/worker.md");

      // Clearing returns to the instance default.
      const cleared = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: null }),
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.defaultFactory).toBeNull();
      expect(cleared.body.effectiveFactory.source).toBe("instance");
    } finally {
      ctx.close();
    }
  });

  test("org toggle defaults off, refuses team overrides while off, and only team admins edit when on", async () => {
    const ctx = buildServer();
    try {
      const { orgId, teamId } = await createOrgTeamWorkspace(ctx);
      const teamFiles = miniFactoryFiles("team-factory");

      // Toggle defaults off. Team admin refused, member refused.
      const offRead = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        headers: ctx.auth("carol-team-admin-key"),
      });
      expect(offRead.status).toBe(200);
      expect(offRead.body.allowTeamFactoryOverride).toBe(false);
      expect(offRead.body.canManage).toBe(false);
      const refused = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: teamFiles }),
      });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe("TEAM_OVERRIDE_DISABLED");

      // Enable toggle as org admin. Non-team-admin (dave) cannot edit, team admin carol can.
      const toggleOn = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamFactoryOverride: true }),
      });
      expect(toggleOn.status).toBe(200);
      expect(toggleOn.body.allowTeamFactoryOverride).toBe(true);
      expect(
        (await ctx.request(`/api/v1/teams/${teamId}/factory`, {
          method: "PUT",
          headers: ctx.auth("dave-member-key"),
          body: JSON.stringify({ files: teamFiles }),
        })).status,
      ).toBe(403);

      const saved = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: teamFiles }),
      });
      expect(saved.status).toBe(200);
      expect(saved.body.ok).toBe(true);
      expect(saved.body.saved).toBe(true);
      expect(saved.body.factoryOverride.factoryName).toBe("team-factory");
      expect(saved.body.effectiveFactory.source).toBe("team");
      expect(saved.body.effectiveFactory.factoryName).toBe("team-factory");
      expect(saved.body.effectiveFactory.reason).toContain("team override");

      // Clearing the override while enabled falls back.
      const cleared = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: null }),
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.factoryOverride).toBeNull();
      expect(cleared.body.effectiveFactory.source).toBe("instance");
    } finally {
      ctx.close();
    }
  });

  test("resolves repo > workspace choice > team override > org default > instance and pins task/run snapshots", async () => {
    const ctx = buildServer({ repoFactories: fakeRepoFactories() });
    try {
      const { orgId, teamId, workspaceId } = await createOrgTeamWorkspace(ctx);
      const orgFiles = miniFactoryFiles("org-factory");
      const teamFiles = miniFactoryFiles("team-factory");

      // 1. Instance fallback when no org default/team override is configured.
      const initialEffective = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(initialEffective.status).toBe(200);
      expect(initialEffective.body.effectiveFactory.source).toBe("instance");
      expect(initialEffective.body.effectiveFactory.reason).toContain("No team override or organization default");

      // 2. Org default wins over instance.
      expect((await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: orgFiles }),
      })).status).toBe(200);
      const orgEffective = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(orgEffective.body.effectiveFactory.source).toBe("organization");
      expect(orgEffective.body.effectiveFactory.factoryName).toBe("org-factory");

      // 3. Team override (saved while enabled) wins over org default; turning the toggle off
      // ignores the saved override and falls back to the org default.
      expect((await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamFactoryOverride: true }),
      })).status).toBe(200);
      expect((await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: teamFiles }),
      })).status).toBe(200);
      const teamEffective = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(teamEffective.body.effectiveFactory.source).toBe("team");
      expect(teamEffective.body.effectiveFactory.factoryName).toBe("team-factory");

      // Task in team/org workspace pins the team override snapshot.
      const teamTaskRes = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ prompt: "Pinned team task", workspaceId }),
      });
      expect(teamTaskRes.status).toBe(201);
      const teamTask = teamTaskRes.body.task as TaskRecord;
      expect(teamTask.factoryResolution?.source).toBe("team");
      expect(teamTask.factoryResolution?.factoryName).toBe("team-factory");
      expect(teamTask.factoryResolution?.factorySnapshotId).toBe(teamTask.snapshotId);
      const teamSnapshot = await ctx.stateStore.getSnapshot(teamTask.snapshotId);
      expect(teamSnapshot?.compiledIr.name).toBe("team-factory");
      expect(teamSnapshot?.files?.length).toBeGreaterThan(0);

      // Standalone run pins the team override too.
      const teamRunRes = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ prompt: "Pinned team run", workspaceId }),
      });
      expect(teamRunRes.status).toBe(202);
      const teamRun = teamRunRes.body.run as RunRecord;
      expect(teamRun.factoryResolution?.source).toBe("team");
      expect(teamRun.factoryResolution?.factorySnapshotId).toBe(teamRun.factorySnapshotId);
      const runSnapshot = await ctx.stateStore.getSnapshot(teamRun.factorySnapshotId!);
      expect(runSnapshot?.compiledIr.name).toBe("team-factory");

      // Run detail API exposes the pinned resolution.
      const runDetail = await ctx.request(`/api/v1/runs/${teamRun.id}`, {
        headers: ctx.auth("alice-admin-key"),
      });
      expect(runDetail.status).toBe(200);
      expect(runDetail.body.factoryResolution).toMatchObject({
        source: "team",
        factoryName: "team-factory",
      });

      // Toggle off ignores saved team override.
      expect((await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamFactoryOverride: false }),
      })).status).toBe(200);
      const ignoredEffective = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(ignoredEffective.body.effectiveFactory.source).toBe("organization");
      expect(ignoredEffective.body.effectiveFactory.teamOverrideIgnored).toBe(true);
      expect(ignoredEffective.body.effectiveFactory.reason).toContain("allowTeamFactoryOverride is off");

      const orgTaskRes = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ prompt: "Pinned org task", workspaceId }),
      });
      expect(orgTaskRes.status).toBe(201);
      const orgTask = orgTaskRes.body.task as TaskRecord;
      expect(orgTask.factoryResolution?.source).toBe("organization");
      expect(orgTask.factoryResolution?.teamOverrideIgnored).toBe(true);
      expect(orgTask.factoryResolution?.factorySnapshotId).toBe(orgTask.snapshotId);
      expect((await ctx.stateStore.getSnapshot(orgTask.snapshotId))?.compiledIr.name).toBe(
        "org-factory",
      );

      // 4. Repo factory wins for auto workspaces when a repo factory exists.
      const repoTaskRes = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          prompt: "Repo factory task",
          workspaceId,
          repo: { codeForge: "github", owner: "acme", name: "shop" },
        }),
      });
      expect(repoTaskRes.status).toBe(201);
      const repoTask = repoTaskRes.body.task as TaskRecord;
      expect(repoTask.factorySource).toMatchObject({ owner: "acme", name: "shop" });
      expect(repoTask.factoryResolution?.source).toBe("repo");
      expect(repoTask.factoryResolution?.factoryName).toBe("repo-factory");
      expect((await ctx.stateStore.getSnapshot(repoTask.snapshotId))?.compiledIr.name).toBe(
        "repo-factory",
      );

      // Explicit workspace factoryChoice=server skips the repo, while repo-only requires a repo.
      const patchServer = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        method: "PATCH",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ factoryChoice: "server" }),
      });
      expect(patchServer.status).toBe(200);
      const serverTaskRes = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          prompt: "Workspace server choice",
          workspaceId,
          repo: { codeForge: "github", owner: "acme", name: "shop" },
        }),
      });
      expect(serverTaskRes.status).toBe(201);
      const serverTask = serverTaskRes.body.task as TaskRecord;
      expect(serverTask.factoryResolution?.source).toBe("organization");
      expect(serverTask.factoryResolution?.workspaceChoice).toBe("server");

      const patchRepo = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        method: "PATCH",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ factoryChoice: "repo" }),
      });
      expect(patchRepo.status).toBe(200);
      const repoChoiceEffective = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(repoChoiceEffective.body.effectiveFactory.source).toBe("workspace");
      expect(repoChoiceEffective.body.effectiveFactory.workspaceChoice).toBe("repo");
      const refusedRepoOnly = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ prompt: "Needs a repo", workspaceId }),
      });
      expect(refusedRepoOnly.status).toBe(400);
      expect(refusedRepoOnly.body.code).toBe("REPO_FACTORY_REFUSED");

      // 5. Personal spaces always resolve to the instance default, even with org/team overrides.
      const personalList = await ctx.request("/api/v1/workspaces?kind=personal", {
        headers: ctx.auth("alice-admin-key"),
      });
      expect(personalList.status).toBe(200);
      const personalId = String(personalList.body.workspaces[0].workspace.id);
      const personalEffective = await ctx.request(
        `/api/v1/workspaces/${personalId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(personalEffective.body.effectiveFactory.source).toBe("instance");
      expect(personalEffective.body.effectiveFactory.reason).toContain("Personal spaces");
      const personalTaskRes = await ctx.request("/api/tasks?sync=false", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ prompt: "Personal task", workspaceId: personalId }),
      });
      expect(personalTaskRes.status).toBe(201);
      const personalTask = personalTaskRes.body.task as TaskRecord;
      expect(personalTask.factoryResolution?.source).toBe("instance");
      expect(personalTask.factoryResolution?.factoryName).toBe("acme-engineering");
    } finally {
      ctx.close();
    }
  });

  test("team effective-factory and org effective-factory endpoints expose resolution reasons", async () => {
    const ctx = buildServer();
    try {
      const { orgId, teamId } = await createOrgTeamWorkspace(ctx);
      const orgFiles = miniFactoryFiles("org-factory");
      expect((await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: orgFiles }),
      })).status).toBe(200);
      const orgEffective = await ctx.request(
        `/api/v1/organizations/${orgId}/effective-factory`,
        { headers: ctx.auth("dave-member-key") },
      );
      expect(orgEffective.status).toBe(200);
      expect(orgEffective.body.effectiveFactory.source).toBe("organization");
      expect(orgEffective.body.effectiveFactory.reason).toContain("Factory Org");

      const teamEffective = await ctx.request(
        `/api/v1/teams/${teamId}/effective-factory`,
        { headers: ctx.auth("carol-team-admin-key") },
      );
      expect(teamEffective.status).toBe(200);
      expect(teamEffective.body.effectiveFactory.source).toBe("organization");
      expect(teamEffective.body.effectiveFactory.reason).toContain("Factory Org");
      expect(
        (await ctx.request(`/api/v1/teams/${teamId}/effective-factory`, {
          headers: ctx.auth("eve-outsider-key"),
        })).status,
      ).toBe(403);
    } finally {
      ctx.close();
    }
  });
});
