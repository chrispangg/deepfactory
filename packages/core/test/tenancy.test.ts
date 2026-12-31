import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  createControlPlaneHandler,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_TEAM_ID,
  DEFAULT_WORKSPACE_ID,
  type ControlPlaneAuthConfig,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildServer(opts: { auth?: ControlPlaneAuthConfig; env?: Record<string, string | undefined> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-tenancy-test-"));
  tempDirs.push(dir);
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: opts.env ?? {} });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    auth: opts.auth ?? { enabled: true, sessionSecret: "test-secret-tenancy" },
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
    return {
      status: res.status,
      body,
      setCookie: res.headers.get("set-cookie"),
      cookie: res.headers.get("set-cookie")?.split(";")[0],
    };
  };
  return { stateStore, handler, request, close: () => stateStore.close() };
}

async function bootstrapAdmin(ctx: ReturnType<typeof buildServer>, email = "admin@example.com") {
  const signup = await ctx.request("/api/auth/sign-up/email", {
    method: "POST",
    body: JSON.stringify({ email, password: "password123", name: "Admin" }),
  });
  expect(signup.status).toBe(200);
  return { cookie: signup.cookie!, userId: String(signup.body.user?.id ?? "") };
}

async function inviteAndSignup(
  ctx: ReturnType<typeof buildServer>,
  inviterCookie: string,
  inviteBody: Record<string, unknown>,
  signup: { email: string; name: string },
) {
  const created = await ctx.request("/api/v1/invitations", {
    method: "POST",
    headers: { cookie: inviterCookie },
    body: JSON.stringify(inviteBody),
  });
  expect(created.status).toBe(201);
  const token = String(created.body.token);
  const signedUp = await ctx.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { cookie: `df_invite=${encodeURIComponent(token)}` },
    body: JSON.stringify({ email: signup.email, password: "password123", name: signup.name }),
  });
  expect(signedUp.status).toBe(200);
  return {
    token,
    invitationId: String(created.body.invitation.id),
    cookie: signedUp.cookie!,
    userId: String(signedUp.body.user?.id ?? ""),
  };
}

describe("Phase 2 tenancy, roles and authorization", () => {
  test("bootstraps default org/team/workspace and personal spaces, and migrates legacy rows", async () => {
    const ctx = buildServer();
    try {
      // Existing database from before tenancy: users seeded directly + legacy workspace/run/task.
      seedTestAccounts(ctx.stateStore, [
        { name: "admin", email: "admin@legacy.test", role: "admin", key: "legacy-admin-key-1234" },
        { name: "existing", email: "existing@legacy.test", role: "member", key: "legacy-member-key-1234" },
      ]);
      const now = new Date().toISOString();
      await ctx.stateStore.saveSnapshot({
        id: "snap-legacy",
        factoryName: "f",
        compiledIr: compileFactory(SAMPLE_FACTORY).ok
          ? (compileFactory(SAMPLE_FACTORY) as { ok: true; factory: any }).factory
          : (() => { throw new Error("compile"); })(),
        createdAt: now,
      });
      await ctx.stateStore.createWorkspace({
        id: "legacy-ws",
        name: "Legacy Workspace",
        factoryChoice: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.stateStore.createTask({
        id: "legacy-task",
        snapshotId: "snap-legacy",
        triggerSource: "api",
        prompt: "Legacy task",
        status: "completed",
        scopeStack: [],
        createdAt: now,
        updatedAt: now,
      });
      await ctx.stateStore.createRun({
        id: "legacy-run",
        scopePath: [],
        workerName: "implementer",
        harnessType: "mock",
        status: "succeeded",
        startedAt: now,
      });

      const res = await ctx.request("/api/v1/workspaces", {
        headers: { authorization: "Bearer legacy-admin-key-1234" },
      });
      expect(res.status).toBe(200);
      const tenancy = ctx.stateStore.tenancy!;
      const admin = await ctx.stateStore.auth!.getUserByEmail("admin@legacy.test");
      expect(admin).toBeTruthy();
      const existing = await ctx.stateStore.auth!.getUserByEmail("existing@legacy.test");
      expect(existing).toBeTruthy();

      const defaultOrg = await tenancy.getOrganization(DEFAULT_ORGANIZATION_ID);
      expect(defaultOrg).toBeTruthy();
      expect((await tenancy.getOrganizationMember(DEFAULT_ORGANIZATION_ID, admin!.id))?.role).toBe("owner");
      expect((await tenancy.getTeamMember(DEFAULT_TEAM_ID, admin!.id))?.role).toBe("admin");

      const legacyWs = await ctx.stateStore.getWorkspace("legacy-ws");
      expect(legacyWs?.organizationId).toBe(defaultOrg!.id);
      expect(legacyWs?.teamId).toBe(DEFAULT_TEAM_ID);
      expect(legacyWs?.ownerUserId).toBe(admin!.id);
      expect(legacyWs?.kind).toBe("shared");
      expect((await tenancy.getWorkspaceMember("legacy-ws", admin!.id))?.role).toBe("owner");

      const defaultWs = await ctx.stateStore.getWorkspace(DEFAULT_WORKSPACE_ID);
      expect(defaultWs?.ownerUserId).toBe(admin!.id);
      expect(defaultWs?.organizationId).toBe(defaultOrg!.id);
      expect((await ctx.stateStore.getRun("legacy-run"))?.workspaceId).toBe(DEFAULT_WORKSPACE_ID);
      expect((await ctx.stateStore.getRun("legacy-run"))?.ownerUserId).toBe(admin!.id);
      expect((await ctx.stateStore.getTask("legacy-task"))?.workspaceId).toBe(DEFAULT_WORKSPACE_ID);
      expect((await ctx.stateStore.getTask("legacy-task"))?.ownerUserId).toBe(admin!.id);

      const adminPersonal = await ctx.stateStore.listWorkspaces({ kind: "personal", ownerUserId: admin!.id });
      expect(adminPersonal).toHaveLength(1);
      const existingPersonal = await ctx.stateStore.listWorkspaces({ kind: "personal", ownerUserId: existing!.id });
      expect(existingPersonal).toHaveLength(1);
      expect((await tenancy.getWorkspaceMember(existingPersonal[0]!.id, existing!.id))?.role).toBe("owner");

      // Member sees only their personal space (not the default shared workspace).
      const memberList = await ctx.request("/api/v1/workspaces", {
        headers: { authorization: "Bearer legacy-member-key-1234" },
      });
      expect(memberList.status).toBe(200);
      expect((memberList.body.workspaces as Array<{ workspace: { id: string } }>).map((w) => w.workspace.id)).toEqual([
        existingPersonal[0]!.id,
      ]);
    } finally {
      ctx.close();
    }
  });

  test("scoped invitations respect email, one-time tokens, scope roles and existing-user acceptance", async () => {
    const ctx = buildServer();
    try {
      const admin = await bootstrapAdmin(ctx);
      const orgRes = await ctx.request("/api/v1/organizations", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ name: "Acme" }),
      });
      expect(orgRes.status).toBe(201);
      const orgId = String(orgRes.body.organization.id);

      const teamRes = await ctx.request(`/api/v1/organizations/${orgId}/teams`, {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ name: "Platform" }),
      });
      expect(teamRes.status).toBe(201);
      const teamId = String(teamRes.body.team.id);

      const wsRes = await ctx.request("/api/v1/workspaces", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ name: "Platform Workspace", organizationId: orgId, teamId }),
      });
      expect(wsRes.status).toBe(201);
      const workspaceId = String(wsRes.body.workspace.id);

      // Organization invitation.
      const orgInvite = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ email: "orgadmin@example.com", scope: "organization", organizationId: orgId, role: "admin" }),
      });
      expect(orgInvite.status).toBe(201);
      expect(orgInvite.body.invitation).toMatchObject({ scope: "organization", organizationId: orgId, role: "admin" });
      const orgToken = String(orgInvite.body.token);
      const wrongEmail = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(orgToken)}` },
        body: JSON.stringify({ email: "wrong@example.com", password: "password123", name: "Wrong" }),
      });
      expect(wrongEmail.status).toBe(403);
      const orgUser = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(orgToken)}` },
        body: JSON.stringify({ email: "orgadmin@example.com", password: "password123", name: "Org Admin" }),
      });
      expect(orgUser.status).toBe(200);
      const orgUserId = String(orgUser.body.user.id);
      expect(orgUser.body.user.role).toBe("member");
      expect((await ctx.stateStore.tenancy!.getOrganizationMember(orgId, orgUserId))?.role).toBe("admin");
      const orgUserCookie = orgUser.cookie!;
      const me = await ctx.request("/api/auth/me", { headers: { cookie: orgUserCookie } });
      expect(me.body.organizations).toEqual([expect.objectContaining({ organizationId: orgId, role: "admin" })]);

      // Reusing the same one-time token by another signup fails.
      const reuse = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(orgToken)}` },
        body: JSON.stringify({ email: "reuse@example.com", password: "password123", name: "Reuse" }),
      });
      expect(reuse.status).toBe(403);

      // Team invitation.
      const teamInvite = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ email: "teammate@example.com", scope: "team", teamId, role: "member" }),
      });
      expect(teamInvite.status).toBe(201);
      const teamUser = await ctx.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { cookie: `df_invite=${encodeURIComponent(String(teamInvite.body.token))}` },
        body: JSON.stringify({ email: "teammate@example.com", password: "password123", name: "Teammate" }),
      });
      expect(teamUser.status).toBe(200);
      const teamUserId = String(teamUser.body.user.id);
      expect((await ctx.stateStore.tenancy!.getTeamMember(teamId, teamUserId))?.role).toBe("member");
      expect((await ctx.stateStore.tenancy!.getOrganizationMember(orgId, teamUserId))?.role).toBe("member");

      // Workspace invitation accepted by an existing signed-in user (email matched, one-time).
      const wsInvite = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ email: "orgadmin@example.com", scope: "workspace", workspaceId, role: "editor" }),
      });
      expect(wsInvite.status).toBe(201);
      const wsToken = String(wsInvite.body.token);
      const wrongAccept = await ctx.request("/api/v1/invitations/accept", {
        method: "POST",
        headers: { cookie: teamUser.cookie! },
        body: JSON.stringify({ token: wsToken }),
      });
      expect(wrongAccept.status).toBe(403);
      const accept = await ctx.request("/api/v1/invitations/accept", {
        method: "POST",
        headers: { cookie: orgUserCookie },
        body: JSON.stringify({ token: wsToken }),
      });
      expect(accept.status).toBe(200);
      expect((await ctx.stateStore.tenancy!.getWorkspaceMember(workspaceId, orgUserId))?.role).toBe("editor");
      const reuseAccept = await ctx.request("/api/v1/invitations/accept", {
        method: "POST",
        headers: { cookie: orgUserCookie },
        body: JSON.stringify({ token: wsToken }),
      });
      expect(reuseAccept.status).toBe(409);

      // Invalid role/scope combinations and target checks fail without creating invites.
      const badRole = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ email: "bad@example.com", scope: "team", teamId, role: "owner" }),
      });
      expect(badRole.status).toBe(400);
      const nonAdminOrgInvite = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: orgUserCookie },
        body: JSON.stringify({ email: "nope@example.com", scope: "organization", organizationId: orgId, role: "member" }),
      });
      // orgadmin has organization admin role, so it is allowed to manage org invitations.
      expect(nonAdminOrgInvite.status).toBe(201);
      const plainMember = await ctx.request("/api/v1/invitations", {
        method: "POST",
        headers: { cookie: teamUser.cookie! },
        body: JSON.stringify({ email: "nope2@example.com", scope: "organization", organizationId: orgId, role: "member" }),
      });
      expect(plainMember.status).toBe(403);
    } finally {
      ctx.close();
    }
  });

  test("enforces workspace/personal isolation, roles, org/team administration, admin no-content-bypass and personal API keys", async () => {
    const ctx = buildServer();
    try {
      const admin = await bootstrapAdmin(ctx);
      const adminId = (await ctx.request("/api/auth/me", { headers: { cookie: admin.cookie } })).body.userId as string;

      const bob = await inviteAndSignup(
        ctx,
        admin.cookie,
        { email: "bob@example.com", role: "member" },
        { email: "bob@example.com", name: "Bob" },
      );
      const carol = await inviteAndSignup(
        ctx,
        admin.cookie,
        { email: "carol@example.com", role: "member" },
        { email: "carol@example.com", name: "Carol" },
      );
      const dave = await inviteAndSignup(
        ctx,
        admin.cookie,
        { email: "dave@example.com", role: "member" },
        { email: "dave@example.com", name: "Dave" },
      );

      // Each user gets a private personal space on signup.
      const bobPersonal = await ctx.stateStore.listWorkspaces({ kind: "personal", ownerUserId: bob.userId });
      expect(bobPersonal).toHaveLength(1);
      const bobPersonalId = bobPersonal[0]!.id;

      // Personal spaces are owner-only, even for instance admins.
      expect((await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, { headers: { cookie: bob.cookie } })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      expect((await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, { headers: { cookie: carol.cookie } })).status).toBe(403);
      const personalFactory = await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, {
        method: "PATCH",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ factoryChoice: "repo" }),
      });
      expect(personalFactory.status).toBe(400);

      // Bob creates a shared workspace in his own organization (auto-created as owner).
      const bobWsRes = await ctx.request("/api/v1/workspaces", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ name: "Bob Shared" }),
      });
      expect(bobWsRes.status).toBe(201);
      const bobWs = bobWsRes.body.workspace as { id: string; organizationId: string; ownerUserId: string; kind: string };
      expect(bobWs.kind).toBe("shared");
      expect(bobWs.ownerUserId).toBe(bob.userId);
      expect(bobWs.organizationId).toBeTruthy();
      const bobOrgId = bobWs.organizationId;

      // Admin has no content bypass into Bob's shared workspace; Carol is not a member yet.
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: carol.cookie } })).status).toBe(403);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}/stream`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      expect((await ctx.request(`/api/events/stream?workspaceId=${bobWs.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);

      // Instance admin can list/manage workspace memberships (metadata) without reading content.
      const adminMemberAdd = await ctx.request(`/api/v1/workspaces/${bobWs.id}/members`, {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ email: "carol@example.com", role: "viewer" }),
      });
      expect(adminMemberAdd.status).toBe(201);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);

      // Viewer reads but cannot mutate; owner can promote to editor.
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: carol.cookie } })).status).toBe(200);

      // Task runs inherit the task's shared workspace, so a viewer can open the task's chat/runs.
      const sharedTaskRes = await ctx.request("/api/tasks", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({
          prompt: "Add a database schema migration for shared run visibility",
          workspaceId: bobWs.id,
        }),
      });
      expect(sharedTaskRes.status).toBe(201);
      const sharedTaskId = String((sharedTaskRes.body.task as { id: string }).id);
      expect((sharedTaskRes.body.openGate as { id?: string } | undefined)?.id).toBeTruthy();
      const sharedTaskDetail = await ctx.request(`/api/tasks/${sharedTaskId}`, {
        headers: { cookie: carol.cookie },
      });
      expect(sharedTaskDetail.status).toBe(200);
      const sharedTaskRuns = sharedTaskDetail.body.runs as Array<{
        id: string;
        workspaceId?: string;
        ownerUserId?: string;
      }>;
      expect(sharedTaskRuns.length).toBeGreaterThan(0);
      for (const run of sharedTaskRuns) {
        expect(run.workspaceId).toBe(bobWs.id);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: carol.cookie } })).status).toBe(200);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: bob.cookie } })).status).toBe(200);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      }

      // Personal task runs inherit the creator's personal ownership instead of becoming unreadable.
      const personalTaskRes = await ctx.request("/api/tasks", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ prompt: "Add a database schema migration for personal run visibility" }),
      });
      expect(personalTaskRes.status).toBe(201);
      const personalTaskId = String((personalTaskRes.body.task as { id: string }).id);
      const personalTaskDetail = await ctx.request(`/api/tasks/${personalTaskId}`, {
        headers: { cookie: bob.cookie },
      });
      expect(personalTaskDetail.status).toBe(200);
      expect((personalTaskDetail.body.task as { ownerUserId?: string }).ownerUserId).toBe(bob.userId);
      const personalTaskRuns = personalTaskDetail.body.runs as Array<{
        id: string;
        workspaceId?: string;
        ownerUserId?: string;
      }>;
      expect(personalTaskRuns.length).toBeGreaterThan(0);
      for (const run of personalTaskRuns) {
        expect(run.workspaceId).toBeUndefined();
        expect(run.ownerUserId).toBe(bob.userId);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: bob.cookie } })).status).toBe(200);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: carol.cookie } })).status).toBe(403);
        expect((await ctx.request(`/api/v1/runs/${run.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      }

      for (const [method, path, body] of [
        ["PATCH", `/api/v1/workspaces/${bobWs.id}`, { name: "Viewer edit" }],
        ["POST", `/api/v1/workspaces/${bobWs.id}/messages`, { content: "Viewer message" }],
        ["POST", `/api/v1/workspaces/${bobWs.id}/tasks`, { title: "Viewer task" }],
        ["POST", `/api/v1/workspaces/${bobWs.id}/members`, { email: "admin@example.com", role: "viewer" }],
        ["DELETE", `/api/v1/workspaces/${bobWs.id}`, undefined],
      ] as const) {
        const res = await ctx.request(path, {
          method,
          headers: { cookie: carol.cookie },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status).toBe(403);
      }

      const promoteEditor = await ctx.request(`/api/v1/workspaces/${bobWs.id}/members/${carol.userId}`, {
        method: "PATCH",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ role: "editor" }),
      });
      expect(promoteEditor.status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, {
        method: "PATCH",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ name: "Edited by editor" }),
      })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}/messages`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ content: "Editor message" }),
      })).status).toBe(202);
      // Editor cannot manage members or delete the workspace.
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}/members`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ email: "admin@example.com", role: "viewer" }),
      })).status).toBe(403);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, {
        method: "DELETE",
        headers: { cookie: carol.cookie },
      })).status).toBe(403);

      // Personal space content: admin cannot read Bob's personal runs/tasks.
      const now = new Date().toISOString();
      await ctx.stateStore.createRun({
        id: "bob-personal-run",
        scopePath: [],
        workerName: "implementer",
        harnessType: "mock",
        status: "queued",
        startedAt: now,
        ownerUserId: bob.userId,
      });
      expect((await ctx.request("/api/v1/runs/bob-personal-run", { headers: { cookie: bob.cookie } })).status).toBe(200);
      expect((await ctx.request("/api/v1/runs/bob-personal-run", { headers: { cookie: admin.cookie } })).status).toBe(403);
      expect((await ctx.request("/api/v1/runs/bob-personal-run", { headers: { cookie: carol.cookie } })).status).toBe(403);
      expect((await ctx.request("/api/v1/runs/bob-personal-run/stream", { headers: { cookie: admin.cookie } })).status).toBe(403);
      const listAdminRuns = await ctx.request("/api/v1/runs", { headers: { cookie: admin.cookie } });
      expect((listAdminRuns.body.runs as Array<{ id: string }>).some((r) => r.id === "bob-personal-run")).toBe(false);
      const listBobRuns = await ctx.request("/api/v1/runs", { headers: { cookie: bob.cookie } });
      expect((listBobRuns.body.runs as Array<{ id: string }>).some((r) => r.id === "bob-personal-run")).toBe(true);

      // Standalone task owner-only.
      await ctx.stateStore.saveSnapshot({
        id: "snap-owner",
        factoryName: "f",
        compiledIr: (compileFactory(SAMPLE_FACTORY) as { ok: true; factory: any }).factory,
        createdAt: now,
      });
      await ctx.stateStore.createTask({
        id: "bob-personal-task",
        snapshotId: "snap-owner",
        triggerSource: "api",
        prompt: "private task",
        status: "queued",
        scopeStack: [],
        ownerUserId: bob.userId,
        createdAt: now,
        updatedAt: now,
      });
      expect((await ctx.request("/api/tasks/bob-personal-task", { headers: { cookie: bob.cookie } })).status).toBe(200);
      expect((await ctx.request("/api/tasks/bob-personal-task", { headers: { cookie: admin.cookie } })).status).toBe(403);
      const adminTasks = await ctx.request("/api/tasks", { headers: { cookie: admin.cookie } });
      expect(JSON.stringify(adminTasks.body)).not.toContain("bob-personal-task");

      // Organization administration: Bob is owner of his org, Carol can be added as admin.
      const addCarolOrgAdmin = await ctx.request(`/api/v1/organizations/${bobOrgId}/members`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ email: "carol@example.com", role: "admin" }),
      });
      expect(addCarolOrgAdmin.status).toBe(201);
      const carolOrgPatch = await ctx.request(`/api/v1/organizations/${bobOrgId}`, {
        method: "PATCH",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ name: "Bob Org Renamed" }),
      });
      expect(carolOrgPatch.status).toBe(200);
      // Org admin is not a workspace member, so still no content bypass.
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: carol.cookie } })).status).toBe(200);
      const bobSecondWs = await ctx.request("/api/v1/workspaces", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ name: "Private Org Workspace", organizationId: bobOrgId }),
      });
      expect(bobSecondWs.status).toBe(201);
      const secondWsId = String(bobSecondWs.body.workspace.id);
      expect((await ctx.request(`/api/v1/workspaces/${secondWsId}`, { headers: { cookie: carol.cookie } })).status).toBe(403);
      expect((await ctx.request(`/api/v1/workspaces/${secondWsId}`, { headers: { cookie: admin.cookie } })).status).toBe(403);

      const orgTeam = await ctx.request(`/api/v1/organizations/${bobOrgId}/teams`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ name: "Ops" }),
      });
      expect(orgTeam.status).toBe(201);
      const orgTeamId = String(orgTeam.body.team.id);
      // Team admin manages members; a plain team member cannot manage.
      expect((await ctx.request(`/api/v1/teams/${orgTeamId}/members`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ email: "bob@example.com", role: "admin" }),
      })).status).toBe(201);
      const teamMemberAdd = await ctx.request(`/api/v1/teams/${orgTeamId}/members`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ email: "carol@example.com", role: "member" }),
      });
      expect(teamMemberAdd.status).toBe(201);
      const teamPlainAdd = await ctx.request(`/api/v1/teams/${orgTeamId}/members`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ email: "dave@example.com", role: "member" }),
      });
      expect(teamPlainAdd.status).toBe(201);
      // Org admin Carol can also manage teams, but plain team member Dave cannot.
      expect((await ctx.request(`/api/v1/teams/${orgTeamId}/members`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ email: "admin@example.com", role: "member" }),
      })).status).toBe(201);
      expect((await ctx.request(`/api/v1/teams/${orgTeamId}/members`, {
        method: "POST",
        headers: { cookie: dave.cookie },
        body: JSON.stringify({ email: "admin@example.com", role: "member" }),
      })).status).toBe(403);

      // Instance admin can manage orgs/memberships/invites, but cannot read workspace content.
      expect((await ctx.request(`/api/v1/organizations/${bobOrgId}`, { headers: { cookie: admin.cookie } })).status).toBe(200);
      expect((await ctx.request("/api/v1/users", { headers: { cookie: admin.cookie } })).status).toBe(200);
      expect((await ctx.request("/api/v1/users", { headers: { cookie: bob.cookie } })).status).toBe(403);
      // Bob's personal API key inherits Bob's permissions.
      const keyRes = await ctx.request("/api/v1/account/api-keys", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ name: "Tenancy key" }),
      });
      expect(keyRes.status).toBe(201);
      const bobKey = String(keyRes.body.key);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { authorization: `Bearer ${bobKey}` } })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${bobKey}` },
        body: JSON.stringify({ content: "via personal key" }),
      })).status).toBe(202);
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { authorization: `Bearer ${bobKey}` } })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${secondWsId}`, { headers: { authorization: `Bearer ${bobKey}` } })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, { headers: { authorization: `Bearer ${bobKey}` } })).status).toBe(200);
      expect((await ctx.request("/api/v1/users", { headers: { authorization: `Bearer ${bobKey}` } })).status).toBe(403);
      // Admin personal key (admin session) cannot read Bob's workspace without membership.
      expect((await ctx.request(`/api/v1/workspaces/${bobWs.id}`, { headers: { cookie: admin.cookie } })).status).toBe(403);
      expect(adminId).toBeTruthy();

      // Deleting a shared workspace is owner-only; personal spaces cannot be deleted.
      expect((await ctx.request(`/api/v1/workspaces/${secondWsId}`, {
        method: "DELETE",
        headers: { cookie: bob.cookie },
      })).status).toBe(200);
      expect((await ctx.request(`/api/v1/workspaces/${bobPersonalId}`, {
        method: "DELETE",
        headers: { cookie: bob.cookie },
      })).status).toBe(400);
    } finally {
      ctx.close();
    }
  });

  test("Better Auth organization/team plugin endpoints use the shared tenancy tables", async () => {
    const ctx = buildServer();
    try {
      const admin = await bootstrapAdmin(ctx);
      const createOrg = await ctx.request("/api/auth/organization/create", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ name: "Plugin Org", slug: "plugin-org" }),
      });
      expect(createOrg.status).toBe(200);
      const pluginOrgId = String(createOrg.body.id);
      const org = await ctx.stateStore.tenancy!.getOrganization(pluginOrgId);
      expect(org?.slug).toBe("plugin-org");
      expect((await ctx.stateStore.tenancy!.getOrganizationMember(pluginOrgId, admin.userId === "" ? (await ctx.stateStore.auth!.getUserByEmail("admin@example.com"))!.id : admin.userId))?.role).toBe("owner");

      const createTeam = await ctx.request("/api/auth/organization/create-team", {
        method: "POST",
        headers: { cookie: admin.cookie },
        body: JSON.stringify({ name: "Core Team", organizationId: pluginOrgId }),
      });
      expect(createTeam.status).toBe(200);
      const teamId = String(createTeam.body.id);
      const team = await ctx.stateStore.tenancy!.getTeam(teamId);
      expect(team?.name).toBe("Core Team");
      expect(team?.organizationId).toBe(pluginOrgId);
    } finally {
      ctx.close();
    }
  });
});
