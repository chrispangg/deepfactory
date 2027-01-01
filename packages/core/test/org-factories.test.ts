import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { FactoryRecord, FactorySourceFile, RunRecord, TaskRecord } from "@deepagentsdk/factory-protocol";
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
    offReason: undefined,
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
        definitionSource: {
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
  const seeded = seedTestAccounts(stateStore, [
    { name: "alice", email: "alice@example.com", role: "admin", key: "alice-admin-key" },
    { name: "bob", email: "bob@example.com", role: "member", key: "bob-org-admin-key" },
    { name: "carol", email: "carol@example.com", role: "member", key: "carol-team-admin-key" },
    { name: "dave", email: "dave@example.com", role: "member", key: "dave-member-key" },
    { name: "eve", email: "eve@example.com", role: "member", key: "eve-outsider-key" },
  ]);
  const users = {
    alice: seeded[0]!,
    bob: seeded[1]!,
    carol: seeded[2]!,
    dave: seeded[3]!,
    eve: seeded[4]!,
  };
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
  return { stateStore, handler, request, auth, users, close: () => stateStore.close() };
}

async function createOrgTeamFactory(ctx: ReturnType<typeof buildServer>) {
  const orgRes = await ctx.request("/api/v1/organizations", {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({ name: "Factory Org" }),
  });
  expect(orgRes.status, orgRes.raw).toBe(201);
  const orgId = String(orgRes.body.organization.id);

  await ctx.stateStore.tenancy!.upsertOrganizationMember(orgId, ctx.users.bob!.userId, "admin");
  for (const name of ["carol", "dave"] as const) {
    await ctx.stateStore.tenancy!.upsertOrganizationMember(
      orgId,
      ctx.users[name]!.userId,
      "member",
    );
  }
  const teamRes = await ctx.request(`/api/v1/organizations/${orgId}/teams`, {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({ name: "Platform" }),
  });
  expect(teamRes.status, teamRes.raw).toBe(201);
  const teamId = String(teamRes.body.team.id);
  await ctx.stateStore.tenancy!.upsertTeamMember(
    teamId,
    ctx.users.carol!.userId,
    "admin",
  );
  await ctx.stateStore.tenancy!.upsertTeamMember(teamId, ctx.users.dave!.userId, "member");
  const factoryRes = await ctx.request("/api/v1/factories", {
    method: "POST",
    headers: ctx.auth("alice-admin-key"),
    body: JSON.stringify({
      name: "Shared Factory",
      organizationId: orgId,
      teamId,
    }),
  });
  expect(factoryRes.status, factoryRes.raw).toBe(201);
  const factoryId = String(factoryRes.body.factory.id);
  return { orgId, teamId, factoryId };
}

describe("organization default Factory definition, team override and resolution", () => {
  test("enforces permissions and validates/saves/clears org default Factory definition snapshots", async () => {
    const ctx = buildServer();
    try {
      const { orgId } = await createOrgTeamFactory(ctx);

      const initial = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        headers: ctx.auth("bob-org-admin-key"),
      });
      expect(initial.status).toBe(200);
      expect(initial.body.allowTeamDefinitionOverride).toBe(false);
      expect(initial.body.defaultFactoryDefinition).toBeNull();
      expect(initial.body.effectiveFactory.source).toBe("instance");
      expect(initial.body.canManage).toBe(true);

      expect(
        (
          await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
            headers: ctx.auth("eve-outsider-key"),
          })
        ).status,
      ).toBe(403);
      // Instance admin without org membership can manage settings.
      expect(
        (
          await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
            headers: ctx.auth("alice-admin-key"),
          })
        ).status,
      ).toBe(200);

      const memberRead = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        headers: ctx.auth("dave-member-key"),
      });
      expect(memberRead.status).toBe(200);
      expect(memberRead.body.canManage).toBe(false);
      expect(
        (
          await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
            method: "PUT",
            headers: ctx.auth("dave-member-key"),
            body: JSON.stringify({ files: miniFactoryFiles("org-factory") }),
          })
        ).status,
      ).toBe(403);

      const invalid = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: { "factory.yaml": 'schemaVersion: "0.2.0"\n' } }),
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body.diagnostics.length).toBeGreaterThan(0);
      expect(invalid.body.code).toBe("INVALID_FACTORY");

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
      expect(validated.body.defaultFactoryDefinition).toBeNull();

      const saved = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: orgFiles }),
      });
      expect(saved.status, saved.raw).toBe(200);
      expect(saved.body.ok).toBe(true);
      expect(saved.body.saved).toBe(true);
      expect(saved.body.defaultFactoryDefinition.factoryName).toBe("org-factory");
      expect(saved.body.defaultFactoryDefinition.files).toEqual(orgFiles);
      expect(saved.body.defaultFactoryDefinition.snapshotId).toMatch(/^snap-/);
      expect(saved.body.effectiveFactory.source).toBe("organization");
      expect(saved.body.effectiveFactory.factoryName).toBe("org-factory");

      const snapshot = await ctx.stateStore.getSnapshot(
        saved.body.defaultFactoryDefinition.snapshotId,
      );
      expect(snapshot?.compiledIr.name).toBe("org-factory");
      expect(snapshot?.files?.map((file) => file.path)).toContain("factory.yaml");

      const cleared = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PUT",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ files: null }),
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.defaultFactoryDefinition).toBeNull();
      expect(cleared.body.effectiveFactory.source).toBe("instance");
    } finally {
      ctx.close();
    }
  });

  test("org toggle defaults off, refuses team overrides while off, and only team admins edit when on", async () => {
    const ctx = buildServer();
    try {
      const { orgId, teamId } = await createOrgTeamFactory(ctx);
      const teamFiles = miniFactoryFiles("team-factory");

      const offRead = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        headers: ctx.auth("carol-team-admin-key"),
      });
      expect(offRead.status).toBe(200);
      expect(offRead.body.allowTeamDefinitionOverride).toBe(false);
      expect(offRead.body.canManage).toBe(false);
      const refused = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: teamFiles }),
      });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe("TEAM_OVERRIDE_DISABLED");

      const toggleOn = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: true }),
      });
      expect(toggleOn.status).toBe(200);
      expect(toggleOn.body.allowTeamDefinitionOverride).toBe(true);
      expect(
        (
          await ctx.request(`/api/v1/teams/${teamId}/factory`, {
            method: "PUT",
            headers: ctx.auth("dave-member-key"),
            body: JSON.stringify({ files: teamFiles }),
          })
        ).status,
      ).toBe(403);

      const saved = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "PUT",
        headers: ctx.auth("carol-team-admin-key"),
        body: JSON.stringify({ files: teamFiles }),
      });
      expect(saved.status, saved.raw).toBe(200);
      expect(saved.body.ok).toBe(true);
      expect(saved.body.saved).toBe(true);
      expect(saved.body.factoryDefinitionOverride.factoryName).toBe("team-factory");
      expect(saved.body.effectiveFactory.source).toBe("team");
      expect(saved.body.effectiveFactory.factoryName).toBe("team-factory");
      expect(saved.body.effectiveFactory.reason).toContain("team Factory definition override");

      // Stored override is preserved but ignored while the toggle is off.
      const toggleOff = await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: false }),
      });
      expect(toggleOff.status).toBe(200);
      const ignoredRead = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        headers: ctx.auth("carol-team-admin-key"),
      });
      expect(ignoredRead.status).toBe(200);
      expect(ignoredRead.body.overrideIgnored).toBe(true);
      expect(ignoredRead.body.effectiveFactory.source).toBe("instance");
      expect(
        (
          await ctx.request(`/api/v1/teams/${teamId}/factory`, {
            method: "DELETE",
            headers: ctx.auth("carol-team-admin-key"),
          })
        ).body.code,
      ).toBe("TEAM_OVERRIDE_DISABLED");

      await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: true }),
      });
      const deleted = await ctx.request(`/api/v1/teams/${teamId}/factory`, {
        method: "DELETE",
        headers: ctx.auth("carol-team-admin-key"),
      });
      expect(deleted.status).toBe(200);
      expect(deleted.body.factoryDefinitionOverride).toBeNull();
      expect(deleted.body.effectiveFactory.source).toBe("instance");
    } finally {
      ctx.close();
    }
  });

  test("resolves repo > Factory explicit > team override > org default > instance and pins Tasks/Runs", async () => {
    const ctx = buildServer({ repoFactories: fakeRepoFactories() });
    try {
      const { orgId, teamId, factoryId } = await createOrgTeamFactory(ctx);
      const orgFiles = miniFactoryFiles("org-factory");
      const teamFiles = miniFactoryFiles("team-factory");

      // 1. Instance fallback when no org default/team override is configured.
      const initialEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(initialEffective.status, initialEffective.raw).toBe(200);
      expect(initialEffective.body.effectiveFactory.source).toBe("instance");
      expect(initialEffective.body.effectiveFactory.reason).toContain(
        "No team override or organization default",
      );

      // 2. Org default wins over instance.
      expect(
        (
          await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
            method: "PUT",
            headers: ctx.auth("bob-org-admin-key"),
            body: JSON.stringify({ files: orgFiles }),
          })
        ).status,
      ).toBe(200);
      const orgEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(orgEffective.body.effectiveFactory.source).toBe("organization");
      expect(orgEffective.body.effectiveFactory.factoryName).toBe("org-factory");

      // 3. Team override (saved while enabled) wins over org default.
      await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: true }),
      });
      expect(
        (
          await ctx.request(`/api/v1/teams/${teamId}/factory`, {
            method: "PUT",
            headers: ctx.auth("carol-team-admin-key"),
            body: JSON.stringify({ files: teamFiles }),
          })
        ).status,
      ).toBe(200);
      const teamEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(teamEffective.body.effectiveFactory.source).toBe("team");
      expect(teamEffective.body.effectiveFactory.factoryName).toBe("team-factory");

      // Task creation without start pins the resolved team definition.
      const plainTaskRes = await ctx.request(`/api/v1/factories/${factoryId}/tasks`, {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ title: "Pinned team task" }),
      });
      expect(plainTaskRes.status, plainTaskRes.raw).toBe(201);
      const plainTask = plainTaskRes.body.task as TaskRecord;
      expect(plainTask.factoryResolution?.source).toBe("team");
      expect(plainTask.factoryResolution?.factoryName).toBe("team-factory");
      expect(plainTask.factoryResolution?.factorySnapshotId).toMatch(/^snap-/);

      // Atomic Task + Run pins the same team snapshot on both.
      const startedTaskRes = await ctx.request(
        `/api/v1/factories/${factoryId}/tasks?sync=false`,
        {
          method: "POST",
          headers: ctx.auth("alice-admin-key"),
          body: JSON.stringify({
            title: "Started team task",
            start: { kind: "agent", worker: "lead", prompt: "Pinned team task run" },
          }),
        },
      );
      expect(startedTaskRes.status, startedTaskRes.raw).toBe(201);
      const startedTask = startedTaskRes.body.task as TaskRecord;
      const teamRun = startedTaskRes.body.run as RunRecord;
      expect(startedTask.factoryResolution?.source).toBe("team");
      expect(teamRun.factoryResolution?.source).toBe("team");
      expect(teamRun.factoryResolution?.factoryName).toBe("team-factory");
      expect(teamRun.factoryResolution?.factorySnapshotId).toBe(
        teamRun.factorySnapshotId,
      );
      expect(teamRun.factorySnapshotId).toBe(startedTask.factoryResolution?.factorySnapshotId);
      expect(
        (await ctx.stateStore.getSnapshot(teamRun.factorySnapshotId!))?.compiledIr.name,
      ).toBe("team-factory");

      // Standalone run pins team override and run detail exposes it.
      const teamRunRes = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          factoryId,
          worker: "lead",
          prompt: "Pinned team run",
        }),
      });
      expect(teamRunRes.status, teamRunRes.raw).toBe(202);
      const standalone = teamRunRes.body.run as RunRecord;
      expect(standalone.factoryResolution?.source).toBe("team");
      expect(standalone.factoryResolution?.factorySnapshotId).toBe(standalone.factorySnapshotId);
      const runDetail = await ctx.request(`/api/v1/runs/${standalone.id}`, {
        headers: ctx.auth("alice-admin-key"),
      });
      expect(runDetail.status).toBe(200);
      expect(runDetail.body.run.factoryResolution).toMatchObject({
        source: "team",
        factoryName: "team-factory",
      });

      // Child run inherits the parent's pinned resolution.
      const childRes = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          factoryId,
          parentRunId: standalone.id,
          worker: "lead",
          prompt: "Child run inherits",
        }),
      });
      expect(childRes.status, childRes.raw).toBe(202);
      const child = childRes.body.run as RunRecord;
      expect(child.factoryResolution?.source).toBe("team");
      expect(child.factoryResolution?.factorySnapshotId).toBe(standalone.factorySnapshotId);

      // 4. Toggle off ignores saved team override and falls back to org default.
      await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: false }),
      });
      const ignoredEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(ignoredEffective.body.effectiveFactory.source).toBe("organization");
      expect(ignoredEffective.body.effectiveFactory.teamOverrideIgnored).toBe(true);
      expect(ignoredEffective.body.effectiveFactory.reason).toContain(
        "allowTeamDefinitionOverride is off",
      );

      const orgTaskRes = await ctx.request(
        `/api/v1/factories/${factoryId}/tasks?sync=false`,
        {
          method: "POST",
          headers: ctx.auth("alice-admin-key"),
          body: JSON.stringify({
            title: "Pinned org task",
            start: { kind: "agent", worker: "lead", prompt: "Pinned org task run" },
          }),
        },
      );
      expect(orgTaskRes.status, orgTaskRes.raw).toBe(201);
      expect(orgTaskRes.body.task.factoryResolution?.source).toBe("organization");
      expect(orgTaskRes.body.task.factoryResolution?.teamOverrideIgnored).toBe(true);
      expect(orgTaskRes.body.run.factoryResolution?.source).toBe("organization");

      // 5. Repo Factory definition wins in auto mode.
      const repoRunRes = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          factoryId,
          worker: "lead",
          prompt: "Repo factory run",
          repo: { codeForge: "github", owner: "acme", name: "shop" },
        }),
      });
      expect(repoRunRes.status, repoRunRes.raw).toBe(202);
      const repoRun = repoRunRes.body.run as RunRecord;
      expect(repoRun.factoryResolution?.source).toBe("repo");
      expect(repoRun.factoryResolution?.factoryName).toBe("repo-factory");
      expect(repoRun.definitionSource).toMatchObject({ owner: "acme", name: "shop" });
      expect(
        (await ctx.stateStore.getSnapshot(repoRun.factorySnapshotId!))?.compiledIr.name,
      ).toBe("repo-factory");

      // 6. Factory explicit definition beats team override and org default.
      await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
        method: "PATCH",
        headers: ctx.auth("bob-org-admin-key"),
        body: JSON.stringify({ allowTeamDefinitionOverride: true }),
      });
      const patched = await ctx.request(`/api/v1/factories/${factoryId}`, {
        method: "PATCH",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          definitionMode: "server",
          definitionName: "explicit-server-def",
        }),
      });
      expect(patched.status, patched.raw).toBe(200);
      const explicitEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(explicitEffective.body.effectiveFactory.source).toBe("factory");
      expect(explicitEffective.body.effectiveFactory.reason).toContain("explicit server definition");
      const explicitRun = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({
          factoryId,
          worker: "foreman",
          prompt: "Explicit Factory definition run",
        }),
      });
      expect(explicitRun.status, explicitRun.raw).toBe(202);
      expect(explicitRun.body.run.factoryResolution?.source).toBe("factory");

      // Repo-only Factory definition refuses runs without a repo.
      await ctx.request(`/api/v1/factories/${factoryId}`, {
        method: "PATCH",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ definitionMode: "repo" }),
      });
      const repoOnlyEffective = await ctx.request(
        `/api/v1/factories/${factoryId}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(repoOnlyEffective.body.effectiveFactory.source).toBe("repo");
      const refused = await ctx.request("/api/v1/runs", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ factoryId, worker: "foreman", prompt: "Needs a repo" }),
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe("REPO_FACTORY_REFUSED");

      // 7. Private standalone Factory resolves to the server default and works normally.
      const privateFactory = await ctx.request("/api/v1/factories", {
        method: "POST",
        headers: ctx.auth("alice-admin-key"),
        body: JSON.stringify({ name: "Standalone Private Factory" }),
      });
      expect(privateFactory.status, privateFactory.raw).toBe(201);
      expect(privateFactory.body.factory.kind).toBe("private");
      expect(privateFactory.body.factory.organizationId).toBeUndefined();
      expect(privateFactory.body.factory.teamId).toBeUndefined();
      const privateEffective = await ctx.request(
        `/api/v1/factories/${privateFactory.body.factory.id}/effective-factory`,
        { headers: ctx.auth("alice-admin-key") },
      );
      expect(privateEffective.status, privateEffective.raw).toBe(200);
      expect(privateEffective.body.effectiveFactory.source).toBe("instance");
      expect(privateEffective.body.effectiveFactory.reason).toContain(
        "No organization is associated with this Factory",
      );
      const privateTask = await ctx.request(
        `/api/v1/factories/${privateFactory.body.factory.id}/tasks?sync=false`,
        {
          method: "POST",
          headers: ctx.auth("alice-admin-key"),
          body: JSON.stringify({
            title: "Private task",
            start: { kind: "agent", worker: "foreman", prompt: "Private run" },
          }),
        },
      );
      expect(privateTask.status, privateTask.raw).toBe(201);
      expect(privateTask.body.task.factoryResolution?.source).toBe("instance");
      expect(privateTask.body.task.factoryResolution?.factoryName).toBe("acme-engineering");
    } finally {
      ctx.close();
    }
  });

  test("org and team effective-factory endpoints expose resolution reasons", async () => {
    const ctx = buildServer();
    try {
      const { orgId, teamId } = await createOrgTeamFactory(ctx);
      expect(
        (
          await ctx.request(`/api/v1/organizations/${orgId}/factory`, {
            method: "PUT",
            headers: ctx.auth("bob-org-admin-key"),
            body: JSON.stringify({ files: miniFactoryFiles("org-factory") }),
          })
        ).status,
      ).toBe(200);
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
        (
          await ctx.request(`/api/v1/teams/${teamId}/effective-factory`, {
            headers: ctx.auth("eve-outsider-key"),
          })
        ).status,
      ).toBe(403);
    } finally {
      ctx.close();
    }
  });
});
