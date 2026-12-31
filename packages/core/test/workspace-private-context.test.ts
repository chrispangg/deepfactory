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
  ControlPlaneEventBus,
  CoordinatorLoop,
  createControlPlaneHandler,
  DirectCoordinatorTurnRunner,
  type CoordinatorTurnInput,
  type CoordinatorTurnRunner,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildServer(opts: { seed?: Array<{ name: string; email?: string; role?: "admin" | "member" | "viewer" | "operator"; key: string }> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-private-context-"));
  tempDirs.push(dir);
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const eventBus = new ControlPlaneEventBus();
  const seeded = new Map<string, string>();
  if (opts.seed) {
    seedTestAccounts(stateStore, opts.seed);
    for (const entry of opts.seed) {
      const user = (stateStore as unknown as { sqlite: { query: (sql: string) => { get: (...args: unknown[]) => any } } })
        .sqlite.query("SELECT id FROM auth_users WHERE email = ?")
        .get((entry.email ?? `${entry.name}@example.com`).toLowerCase());
      if (user?.id) seeded.set(entry.name, String(user.id));
    }
  }
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    sandboxProvider: new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") }),
    secretProvider: new EnvSecretProvider({ env: {} }),
    harnesses: { mock: new MockHarnessAdapter() },
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore: new LocalFsArtifactStore(join(dir, "artifacts")),
    orchestrator,
    secretProvider: new EnvSecretProvider({ env: {} }),
    eventBus,
    auth: { enabled: true, sessionSecret: "test-secret-private-context" },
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
    return { status: res.status, body, raw: text, res };
  };
  const close = () => stateStore.close();
  return { stateStore, handler, request, close, seeded, eventBus };
}

async function bootstrapAdmin(ctx: ReturnType<typeof buildServer>) {
  const signup = await ctx.request("/api/auth/sign-up/email", {
    method: "POST",
    body: JSON.stringify({ email: "ada@example.com", password: "password123", name: "Ada" }),
  });
  expect(signup.status).toBe(200);
  return { cookie: signup.res.headers.get("set-cookie")!.split(";")[0]!, userId: String(signup.body.user.id) };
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
    cookie: signedUp.res.headers.get("set-cookie")!.split(";")[0]!,
    userId: String(signedUp.body.user.id),
  };
}

async function readSseUntil(
  reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
  predicate: (text: string) => boolean,
  timeoutMs = 4_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let collected = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(collected)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out reading SSE. Collected: ${collected}`);
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out reading SSE. Collected: ${collected}`)), remaining),
      ),
    ]);
    if (next.done) break;
    if (next.value) collected += decoder.decode(next.value);
  }
  return collected;
}

describe("Private Factory Manager context vs shared workspace content", () => {
  test("isolates private messages, context preferences, and SSE streams per user", async () => {
    const ctx = buildServer();
    try {
      const admin = await bootstrapAdmin(ctx);
      const bob = await inviteAndSignup(
        ctx,
        admin.cookie,
        { email: "bob@example.com", scope: "instance", role: "member" },
        { email: "bob@example.com", name: "Bob" },
      );
      const carol = await inviteAndSignup(
        ctx,
        admin.cookie,
        { email: "carol@example.com", scope: "instance", role: "member" },
        { email: "carol@example.com", name: "Carol" },
      );

      const wsRes = await ctx.request("/api/v1/workspaces", {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({
          name: "Shared Ops",
          goal: "SUPER_SECRET_GOAL_TEXT",
          instructions: "SUPER_SECRET_INSTRUCTION_TEXT",
        }),
      });
      expect(wsRes.status).toBe(201);
      const workspaceId = String(wsRes.body.workspace.id);
      const orgId = String(wsRes.body.workspace.organizationId);

      const addCarol = await ctx.request(`/api/v1/workspaces/${workspaceId}/members`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ email: "carol@example.com", role: "editor" }),
      });
      expect(addCarol.status).toBe(201);

      // Bob and Carol have separate private Factory Manager conversations in one shared workspace.
      const bobMsg = await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ content: "BOB_PRIVATE_PLAN_123" }),
      });
      expect(bobMsg.status).toBe(202);
      expect(bobMsg.body.message.userId).toBe(bob.userId);
      const carolMsg = await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ content: "CAROL_PRIVATE_NOTE_456" }),
      });
      expect(carolMsg.status).toBe(202);
      expect(carolMsg.body.message.userId).toBe(carol.userId);

      const bobDetail = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: bob.cookie },
      });
      expect(bobDetail.status).toBe(200);
      expect(bobDetail.body.role).toBe("owner");
      expect(bobDetail.body.messages.map((m: { content: string }) => m.content)).toEqual([
        "BOB_PRIVATE_PLAN_123",
      ]);
      expect(JSON.stringify(bobDetail.body)).not.toContain("CAROL_PRIVATE_NOTE_456");

      const carolDetail = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: carol.cookie },
      });
      expect(carolDetail.status).toBe(200);
      expect(carolDetail.body.role).toBe("editor");
      expect(carolDetail.body.messages.map((m: { content: string }) => m.content)).toEqual([
        "CAROL_PRIVATE_NOTE_456",
      ]);
      expect(JSON.stringify(carolDetail.body)).not.toContain("BOB_PRIVATE_PLAN_123");

      // Instance admin not in the workspace cannot read content or private context.
      expect(
        (await ctx.request(`/api/v1/workspaces/${workspaceId}`, { headers: { cookie: admin.cookie } }))
          .status,
      ).toBe(403);
      expect(
        (
          await ctx.request(`/api/v1/workspaces/${workspaceId}/context`, {
            headers: { cookie: admin.cookie },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await ctx.request(`/api/v1/workspaces/${workspaceId}/stream`, {
            headers: { cookie: admin.cookie },
          })
        ).status,
      ).toBe(403);

      // Admin metadata on the organization includes workspace names only, never content.
      const adminOrg = await ctx.request(`/api/v1/organizations/${orgId}`, {
        headers: { cookie: admin.cookie },
      });
      expect(adminOrg.status).toBe(200);
      expect(JSON.stringify(adminOrg.body)).toContain("Shared Ops");
      expect(JSON.stringify(adminOrg.body)).not.toContain("SUPER_SECRET_GOAL_TEXT");
      expect(JSON.stringify(adminOrg.body)).not.toContain("SUPER_SECRET_INSTRUCTION_TEXT");

      // Shared tasks/documents remain visible to every workspace member (including the admin-free content model).
      const sharedTask = await ctx.request(`/api/v1/workspaces/${workspaceId}/tasks`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ title: "Shared task visible to Carol" }),
      });
      expect(sharedTask.status).toBe(201);
      const carolTasks = await ctx.request(`/api/v1/workspaces/${workspaceId}/tasks`, {
        headers: { cookie: carol.cookie },
      });
      expect(carolTasks.status).toBe(200);
      expect(JSON.stringify(carolTasks.body)).toContain("Shared task visible to Carol");
      const carolDoc = await ctx.request(`/api/v1/workspaces/${workspaceId}/documents`, {
        method: "PUT",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: "# Shared memory\nAll members see this.",
          authorKind: "human",
        }),
      });
      expect(carolDoc.status).toBe(201);
      const bobDocs = await ctx.request(`/api/v1/workspaces/${workspaceId}/documents`, {
        headers: { cookie: bob.cookie },
      });
      expect(JSON.stringify(bobDocs.body)).toContain("MEMORY.md");

      // Private context preferences are isolated per user.
      const bobContextUpdate = await ctx.request(`/api/v1/workspaces/${workspaceId}/context`, {
        method: "PATCH",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({
          preferences: {
            privateInstructions: "BOB_ONLY_INSTRUCTION",
            includeSharedLibrary: false,
          },
        }),
      });
      expect(bobContextUpdate.status).toBe(200);
      expect(bobContextUpdate.body.context.preferences.privateInstructions).toBe("BOB_ONLY_INSTRUCTION");
      const bobContext = await ctx.request(`/api/v1/workspaces/${workspaceId}/context`, {
        headers: { cookie: bob.cookie },
      });
      expect(bobContext.body.context.preferences.includeSharedLibrary).toBe(false);
      const carolContext = await ctx.request(`/api/v1/workspaces/${workspaceId}/context`, {
        headers: { cookie: carol.cookie },
      });
      expect(carolContext.status).toBe(200);
      expect(carolContext.body.context.preferences).toEqual({});

      // Private session summaries are scoped to the user, not the shared workspace row.
      await ctx.stateStore.saveWorkspaceUserContext?.(workspaceId, bob.userId, {
        sessionSummary: "BOB_PRIVATE_SUMMARY",
      });
      const bobDetail2 = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: bob.cookie },
      });
      expect(bobDetail2.body.managerContext.sessionSummary).toBe("BOB_PRIVATE_SUMMARY");
      const carolDetail2 = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: carol.cookie },
      });
      expect(carolDetail2.body.managerContext.sessionSummary).toBeUndefined();
      expect(JSON.stringify(carolDetail2.body)).not.toContain("BOB_PRIVATE_SUMMARY");

      // Private manager questions are filtered from workspace detail and cannot be answered by others.
      await ctx.stateStore.createUserQuestion({
        id: "uq-private-bob",
        workspaceId,
        userId: bob.userId,
        questions: [
          {
            question: "BOB_PRIVATE_QUESTION?",
            options: [{ label: "Yes (Recommended)", recommended: true }, { label: "No" }],
          },
        ],
        status: "open",
        createdAt: new Date().toISOString(),
      });
      const bobQuestionDetail = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: bob.cookie },
      });
      expect(JSON.stringify(bobQuestionDetail.body.questions)).toContain("BOB_PRIVATE_QUESTION?");
      const carolQuestionDetail = await ctx.request(`/api/v1/workspaces/${workspaceId}`, {
        headers: { cookie: carol.cookie },
      });
      expect(JSON.stringify(carolQuestionDetail.body.questions)).not.toContain("BOB_PRIVATE_QUESTION?");
      const carolAnswer = await ctx.request("/api/questions/uq-private-bob/answer", {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ answers: [{ question: "BOB_PRIVATE_QUESTION?", selected: ["Yes (Recommended)"] }] }),
      });
      expect(carolAnswer.status).toBe(403);
      const carolQuestionList = await ctx.request("/api/questions?workspaceId=" + workspaceId, {
        headers: { cookie: carol.cookie },
      });
      expect(JSON.stringify(carolQuestionList.body)).not.toContain("BOB_PRIVATE_QUESTION?");

      // Workspace SSE stream: Carol never receives Bob's private message, backlog or live.
      const carolStreamRes = await ctx.handler(
        new Request(`http://localhost/api/v1/workspaces/${workspaceId}/stream`, {
          headers: { cookie: carol.cookie },
        }),
      );
      expect(carolStreamRes.status).toBe(200);
      const carolReader = carolStreamRes.body!.getReader();
      const initialCarol = await readSseUntil(carolReader, (text) => text.includes("event: connected"));
      expect(initialCarol).not.toContain("BOB_PRIVATE_PLAN_123");

      await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ content: "BOB_LIVE_SSE_SECRET_789" }),
      });
      await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ content: "CAROL_LIVE_SSE_OK_321" }),
      });
      const liveCarol = await readSseUntil(carolReader, (text) =>
        text.includes("CAROL_LIVE_SSE_OK_321"),
      );
      expect(liveCarol).not.toContain("BOB_LIVE_SSE_SECRET_789");
      await carolReader.cancel();

      // Global /api/events/stream applies the same private message filter.
      const carolGlobalRes = await ctx.handler(
        new Request(`http://localhost/api/events/stream?workspaceId=${workspaceId}`, {
          headers: { cookie: carol.cookie },
        }),
      );
      expect(carolGlobalRes.status).toBe(200);
      const carolGlobalReader = carolGlobalRes.body!.getReader();
      const initialGlobal = await readSseUntil(carolGlobalReader, (text) =>
        text.includes("event: connected"),
      );
      expect(initialGlobal).not.toContain("BOB_PRIVATE_PLAN_123");
      await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: bob.cookie },
        body: JSON.stringify({ content: "BOB_GLOBAL_SSE_SECRET_654" }),
      });
      await ctx.request(`/api/v1/workspaces/${workspaceId}/messages`, {
        method: "POST",
        headers: { cookie: carol.cookie },
        body: JSON.stringify({ content: "CAROL_GLOBAL_SSE_OK_987" }),
      });
      const liveGlobal = await readSseUntil(carolGlobalReader, (text) =>
        text.includes("CAROL_GLOBAL_SSE_OK_987"),
      );
      expect(liveGlobal).not.toContain("BOB_GLOBAL_SSE_SECRET_654");
      await carolGlobalReader.cancel();

      // Leaving: a member can remove themselves; the owner cannot remove themselves.
      const carolLeave = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/members/${carol.userId}`,
        { method: "DELETE", headers: { cookie: carol.cookie } },
      );
      expect(carolLeave.status).toBe(200);
      expect(
        (await ctx.request(`/api/v1/workspaces/${workspaceId}`, { headers: { cookie: carol.cookie } }))
          .status,
      ).toBe(403);
      const ownerLeave = await ctx.request(
        `/api/v1/workspaces/${workspaceId}/members/${bob.userId}`,
        { method: "DELETE", headers: { cookie: bob.cookie } },
      );
      expect(ownerLeave.status).toBe(400);
    } finally {
      ctx.close();
    }
  });

  test("migrates legacy workspace messages and session summary to the workspace owner on bootstrap", async () => {
    const ctx = buildServer({
      seed: [
        { name: "admin", email: "admin@legacy.test", role: "admin", key: "legacy-admin-key-1234" },
        { name: "member", email: "member@legacy.test", role: "member", key: "legacy-member-key-1234" },
      ],
    });
    try {
      const adminId = ctx.seeded.get("admin")!;
      const memberId = ctx.seeded.get("member")!;
      const now = new Date().toISOString();
      await ctx.stateStore.createWorkspace({
        id: "legacy-private-ws",
        name: "Legacy Shared",
        organizationId: undefined,
        ownerUserId: adminId,
        kind: "shared",
        factoryChoice: "auto",
        repos: [],
        status: "active",
        sessionSummary: "LEGACY_OWNER_SUMMARY",
        createdAt: now,
        updatedAt: now,
      });
      await ctx.stateStore.appendWorkspaceMessage({
        workspaceId: "legacy-private-ws",
        role: "user",
        content: "LEGACY_OWNER_MESSAGE",
        createdAt: now,
      });

      // First authenticated request runs idempotent tenancy bootstrap + migration.
      const detail = await ctx.request("/api/v1/workspaces/legacy-private-ws", {
        headers: { authorization: "Bearer legacy-admin-key-1234" },
      });
      expect(detail.status).toBe(200);
      expect(detail.body.messages.map((m: { content: string }) => m.content)).toEqual([
        "LEGACY_OWNER_MESSAGE",
      ]);
      expect(detail.body.messages[0].userId).toBe(adminId);
      expect(detail.body.managerContext.sessionSummary).toBe("LEGACY_OWNER_SUMMARY");
      expect(detail.body.workspace.sessionSummary).toBeUndefined();

      // Add the other user as a member; they must not see the owner's legacy private data.
      await ctx.request("/api/v1/workspaces/legacy-private-ws/members", {
        method: "POST",
        headers: { authorization: "Bearer legacy-admin-key-1234" },
        body: JSON.stringify({ userId: memberId, role: "editor" }),
      });
      const memberDetail = await ctx.request("/api/v1/workspaces/legacy-private-ws", {
        headers: { authorization: "Bearer legacy-member-key-1234" },
      });
      expect(memberDetail.status).toBe(200);
      expect(memberDetail.body.messages).toEqual([]);
      expect(memberDetail.body.managerContext.sessionSummary).toBeUndefined();
      expect(JSON.stringify(memberDetail.body)).not.toContain("LEGACY_OWNER_SUMMARY");

      // Org/team self-leave is allowed without admin rights.
      const org = await ctx.stateStore.tenancy!.createOrganization({ name: "Legacy Org", slug: "legacy-org" });
      await ctx.stateStore.tenancy!.addOrganizationMember(org.id, adminId, "owner");
      await ctx.stateStore.tenancy!.addOrganizationMember(org.id, memberId, "member");
      const team = await ctx.stateStore.tenancy!.createTeam({ name: "Legacy Team", organizationId: org.id });
      await ctx.stateStore.tenancy!.addTeamMember(team.id, adminId, "admin");
      await ctx.stateStore.tenancy!.addTeamMember(team.id, memberId, "member");
      const memberLeaveOrg = await ctx.request(
        `/api/v1/organizations/${org.id}/members/${memberId}`,
        { method: "DELETE", headers: { authorization: "Bearer legacy-member-key-1234" } },
      );
      expect(memberLeaveOrg.status).toBe(200);
      const memberLeaveTeam = await ctx.request(
        `/api/v1/teams/${team.id}/members/${memberId}`,
        { method: "DELETE", headers: { authorization: "Bearer legacy-member-key-1234" } },
      );
      expect(memberLeaveTeam.status).toBe(200);
    } finally {
      ctx.close();
    }
  });

  test("CoordinatorLoop groups events by private context user and saves per-user summaries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-private-coord-"));
    tempDirs.push(dir);
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    try {
      const now = new Date().toISOString();
      await stateStore.createWorkspace({
        id: "ws-private-coord",
        name: "Private Coord",
        ownerUserId: "usr_owner",
        kind: "shared",
        factoryChoice: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const bobMsg = await stateStore.appendWorkspaceMessage({
        workspaceId: "ws-private-coord",
        userId: "usr_bob",
        role: "user",
        content: "bob message",
        createdAt: now,
      });
      const carolMsg = await stateStore.appendWorkspaceMessage({
        workspaceId: "ws-private-coord",
        userId: "usr_carol",
        role: "user",
        content: "carol message",
        createdAt: now,
      });
      await stateStore.enqueueCoordinatorEvent({
        workspaceId: "ws-private-coord",
        kind: "user_message",
        userId: "usr_bob",
        payload: { messageId: bobMsg.id, content: bobMsg.content },
        createdAt: now,
      });
      await stateStore.enqueueCoordinatorEvent({
        workspaceId: "ws-private-coord",
        kind: "user_message",
        userId: "usr_carol",
        payload: { messageId: carolMsg.id, content: carolMsg.content },
        createdAt: now,
      });
      await stateStore.enqueueCoordinatorEvent({
        workspaceId: "ws-private-coord",
        kind: "child_run_finished",
        payload: { runId: "run-bg", status: "succeeded" },
        createdAt: now,
      });

      const turns: Array<{ userId?: string; kinds: string[] }> = [];
      const runner: CoordinatorTurnRunner = {
        async runTurn(input: CoordinatorTurnInput) {
          turns.push({ userId: input.userId, kinds: input.events.map((e) => e.kind) });
          return {
            sessionSummary: `summary for ${input.userId ?? "workspace"}`,
          };
        },
      };
      const loop = new CoordinatorLoop({
        stateStore,
        turnRunner: runner,
        pollIntervalMs: 10,
        leaseTtlMs: 5_000,
      });
      loop.start();
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const carolSummary = await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_carol");
        const bobSummary = await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_bob");
        const ownerSummary = await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_owner");
        if (bobSummary && carolSummary && ownerSummary) break;
        await Bun.sleep(20);
      }
      await loop.stop();

      expect(turns.map((turn) => turn.userId).sort()).toEqual(["usr_bob", "usr_carol", "usr_owner"]);
      expect(turns.find((turn) => turn.userId === "usr_bob")?.kinds).toEqual(["user_message"]);
      expect(turns.find((turn) => turn.userId === "usr_carol")?.kinds).toEqual(["user_message"]);
      expect(turns.find((turn) => turn.userId === "usr_owner")?.kinds).toEqual(["child_run_finished"]);
      expect((await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_bob"))?.sessionSummary).toBe(
        "summary for usr_bob",
      );
      expect((await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_carol"))?.sessionSummary).toBe(
        "summary for usr_carol",
      );
      expect((await stateStore.getWorkspaceUserContext?.("ws-private-coord", "usr_owner"))?.sessionSummary).toBe(
        "summary for usr_owner",
      );
      expect((await stateStore.getWorkspace("ws-private-coord"))?.sessionSummary).toBeUndefined();
    } finally {
      stateStore.close();
    }
  });

  test("DirectCoordinatorTurnRunner uses the caller's private transcript, preferences and summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-private-runner-"));
    tempDirs.push(dir);
    const stateStore = new SqliteStateStore(join(dir, "state.db"));
    try {
      const now = new Date().toISOString();
      await stateStore.createWorkspace({
        id: "ws-private-runner",
        name: "Private Runner",
        ownerUserId: "usr_owner",
        kind: "shared",
        factoryChoice: "auto",
        repos: [],
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      const bobMessage = await stateStore.appendWorkspaceMessage({
        workspaceId: "ws-private-runner",
        userId: "usr_bob",
        role: "user",
        content: "BOB_TRANSCRIPT_ONLY",
        createdAt: now,
      });
      await stateStore.appendWorkspaceMessage({
        workspaceId: "ws-private-runner",
        userId: "usr_carol",
        role: "user",
        content: "CAROL_TRANSCRIPT_SECRET",
        createdAt: now,
      });
      await stateStore.saveWorkspaceUserContext?.("ws-private-runner", "usr_bob", {
        preferences: { privateInstructions: "BOB_PRIVATE_INSTRUCTION", includeSharedLibrary: false },
        sessionSummary: "BOB_ROLLING_SUMMARY",
      });
      await stateStore.saveWorkspaceUserContext?.("ws-private-runner", "usr_carol", {
        preferences: { privateInstructions: "CAROL_PRIVATE_INSTRUCTION" },
        sessionSummary: "CAROL_ROLLING_SUMMARY",
      });
      const event = (await stateStore.enqueueCoordinatorEvent({
        workspaceId: "ws-private-runner",
        kind: "user_message",
        userId: "usr_bob",
        payload: { messageId: bobMessage.id, content: bobMessage.content },
        createdAt: now,
      }))!;
      let captured: { system: string; messages: Array<{ role: string; content: string }> } | null = null;
      const runner = new DirectCoordinatorTurnRunner({
        stateStore,
        runEngine: { getWorkspaceLibrary: () => ({}) } as never,
        orchestrator: {} as never,
        llmClient: {
          provider: "mock" as const,
          async chat(req) {
            captured = { system: req.system, messages: req.messages as Array<{ role: string; content: string }> };
            return { text: "PRIVATE_REPLY_TO_BOB", model: "mock-private", toolCalls: [], usage: { inputTokens: 5, outputTokens: 3 } };
          },
        },
        getFactory: () => undefined,
        summarizeWithLlm: false,
        workspaceLibrary: {
          readDocument: async () => ({ text: "SHARED_MEMORY_SHOULD_NOT_BE_INCLUDED" }),
        } as never,
      });
      const workspace = (await stateStore.getWorkspace("ws-private-runner"))!;
      const result = await runner.runTurn({
        workspace,
        events: [event],
        userId: "usr_bob",
        signal: new AbortController().signal,
        leaseOwner: "test-worker",
      });
      expect(captured).toBeTruthy();
      expect(captured!.system).toContain("BOB_PRIVATE_INSTRUCTION");
      expect(captured!.system).not.toContain("CAROL_PRIVATE_INSTRUCTION");
      expect(captured!.system).toContain("BOB_ROLLING_SUMMARY");
      expect(captured!.system).not.toContain("CAROL_ROLLING_SUMMARY");
      expect(captured!.system).not.toContain("SHARED_MEMORY_SHOULD_NOT_BE_INCLUDED");
      expect(JSON.stringify(captured!.messages)).toContain("BOB_TRANSCRIPT_ONLY");
      expect(JSON.stringify(captured!.messages)).not.toContain("CAROL_TRANSCRIPT_SECRET");
      expect(result.assistantMessage?.userId).toBe("usr_bob");
      expect(result.assistantMessage?.content).toContain("PRIVATE_REPLY_TO_BOB");
      expect(
        (await stateStore.listWorkspaceMessages("ws-private-runner", { userId: "usr_carol" })).map((m) => m.content),
      ).toEqual(["CAROL_TRANSCRIPT_SECRET"]);
    } finally {
      stateStore.close();
    }
  });
});
