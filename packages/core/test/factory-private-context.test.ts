import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import {
  connectPgStateStore,
  LocalFsArtifactStore,
  SqliteStateStore,
} from "@deepagentsdk/factory-adapter-store-drizzle";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  CoordinatorLoop,
  createControlPlaneHandler,
  resolveTurnAudienceUserId,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function buildServer(opts: { store?: StateStore } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-context-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = opts.store ?? new SqliteStateStore(join(dir, "state.db"));
  if (!opts.store) cleanups.push(() => (stateStore as SqliteStateStore).close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: {} });
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
    auth: { enabled: true, sessionSecret: "private-context-test-secret" },
  });
  const call = async (
    path: string,
    opts: { method?: string; cookie?: string; body?: unknown } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: opts.method ?? "GET",
        headers,
        ...(body !== undefined ? { body } : {}),
      }),
    );
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    const setCookie = res.headers.get("set-cookie");
    return {
      status: res.status,
      json,
      text,
      res,
      cookie: setCookie?.split(";")[0],
    };
  };
  return { handler, eventBus, stateStore, call };
}

async function signup(
  ctx: ReturnType<typeof buildServer>,
  email: string,
  name: string,
  inviteToken?: string,
) {
  return ctx.call("/api/auth/sign-up/email", {
    method: "POST",
    ...(inviteToken ? { cookie: `df_invite=${encodeURIComponent(inviteToken)}` } : {}),
    body: { email, password: "password123", name },
  });
}

async function inviteMember(
  ctx: ReturnType<typeof buildServer>,
  adminCookie: string,
  email: string,
) {
  const invite = await ctx.call("/api/v1/invitations", {
    method: "POST",
    cookie: adminCookie,
    body: { email, role: "member" },
  });
  expect(invite.status, invite.text).toBe(201);
  const member = await signup(ctx, email, email.split("@")[0]!, invite.json.token as string);
  expect(member.status, member.text).toBe(200);
  return { cookie: member.cookie!, userId: member.json.user?.id as string };
}

describe("private per-(user, Factory) Factory Manager context", () => {
  test("two members in one shared Factory see only their own messages, context, questions and SSE", async () => {
    const ctx = buildServer();
    const adminRes = await signup(ctx, "admin@example.com", "Admin");
    expect(adminRes.status, adminRes.text).toBe(200);
    const adminCookie = adminRes.cookie!;
    const adminId = adminRes.json.user?.id as string;
    const a = await inviteMember(ctx, adminCookie, "a@example.com");
    const b = await inviteMember(ctx, adminCookie, "b@example.com");

    const created = await ctx.call("/api/v1/factories", {
      method: "POST",
      cookie: adminCookie,
      body: { name: "Shared Team Factory" },
    });
    expect(created.status, created.text).toBe(201);
    const factoryId = created.json.factory.id as string;
    for (const user of [a, b]) {
      const added = await ctx.call(`/api/v1/factories/${factoryId}/members`, {
        method: "POST",
        cookie: adminCookie,
        body: { userId: user.userId, role: "manager" },
      });
      expect(added.status, added.text).toBe(201);
    }

    const msgA = await ctx.call(`/api/v1/factories/${factoryId}/messages`, {
      method: "POST",
      cookie: a.cookie,
      body: { content: "Alice private strategy" },
    });
    expect(msgA.status, msgA.text).toBe(202);
    const msgB = await ctx.call(`/api/v1/factories/${factoryId}/messages`, {
      method: "POST",
      cookie: b.cookie,
      body: { content: "Bob private strategy" },
    });
    expect(msgB.status, msgB.text).toBe(202);

    const ctxA = await ctx.call(`/api/v1/factories/${factoryId}/context`, {
      method: "PATCH",
      cookie: a.cookie,
      body: {
        preferences: { privateInstructions: "Alice only", includeSharedLibrary: false },
        sessionSummary: "Alice rolling summary",
      },
    });
    expect(ctxA.status, ctxA.text).toBe(200);
    expect(ctxA.json.context.preferences.privateInstructions).toBe("Alice only");
    const ctxB = await ctx.call(`/api/v1/factories/${factoryId}/context`, {
      method: "PATCH",
      cookie: b.cookie,
      body: { preferences: { privateInstructions: "Bob only" } },
    });
    expect(ctxB.status, ctxB.text).toBe(200);
    const getA = await ctx.call(`/api/v1/factories/${factoryId}/context`, { cookie: a.cookie });
    const getB = await ctx.call(`/api/v1/factories/${factoryId}/context`, { cookie: b.cookie });
    expect(getA.json.context.preferences.privateInstructions).toBe("Alice only");
    expect(getA.json.context.sessionSummary).toBe("Alice rolling summary");
    expect(getB.json.context.preferences.privateInstructions).toBe("Bob only");
    expect(getB.json.context.sessionSummary).toBeUndefined();

    const detailA = await ctx.call(`/api/v1/factories/${factoryId}`, { cookie: a.cookie });
    expect(detailA.status, detailA.text).toBe(200);
    expect(detailA.json.messages.map((m: any) => m.content)).toEqual(["Alice private strategy"]);
    expect(detailA.json.managerContext.preferences.privateInstructions).toBe("Alice only");
    expect(detailA.json.role).toBe("manager");
    expect(detailA.json.members.length).toBe(3);
    const detailB = await ctx.call(`/api/v1/factories/${factoryId}`, { cookie: b.cookie });
    expect(detailB.json.messages.map((m: any) => m.content)).toEqual(["Bob private strategy"]);
    expect(detailB.json.managerContext.preferences.privateInstructions).toBe("Bob only");

    // Admin is the owner and sees only own private messages (none).
    const detailAdmin = await ctx.call(`/api/v1/factories/${factoryId}`, { cookie: adminCookie });
    expect(detailAdmin.json.messages).toEqual([]);
    expect(detailAdmin.json.managerContext.preferences).toEqual({});
    expect(adminId).toBeTruthy();

    // Stored questions scoped to A are not visible or answerable by B.
    const q = {
      id: "uq-alice",
      factoryId,
      userId: a.userId,
      questions: [{ question: "Pick one", options: [{ label: "Yes" }, { label: "No" }] }],
      status: "open" as const,
      createdAt: new Date().toISOString(),
    };
    await ctx.stateStore.createUserQuestion(q);
    const listB = await ctx.call(`/api/questions?factoryId=${factoryId}`, { cookie: b.cookie });
    expect(listB.json.questions).toEqual([]);
    const listA = await ctx.call(`/api/questions?factoryId=${factoryId}`, { cookie: a.cookie });
    expect(listA.json.questions.map((item: any) => item.id)).toEqual(["uq-alice"]);
    const answerB = await ctx.call("/api/questions/uq-alice/answer", {
      method: "POST",
      cookie: b.cookie,
      body: { answers: [{ selected: ["Yes"] }] },
    });
    expect(answerB.status).toBe(403);

    // Factory SSE backlog only contains the caller's messages.
    const sseRes = await ctx.handler(
      new Request(
        `http://127.0.0.1/api/v1/factories/${factoryId}/stream?schema=2&afterSeq=0`,
        { headers: { cookie: a.cookie } },
      ),
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (let i = 0; i < 4 && !buffered.includes("Alice private strategy"); i++) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE timeout")), 1500)),
      ]);
      if (chunk.done) break;
      buffered += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    expect(buffered).toContain("Alice private strategy");
    expect(buffered).not.toContain("Bob private strategy");
  });

  test("admin non-member cannot read Factory detail or private context; private Factory is owner-only until shared and can be deleted by its owner", async () => {
    const ctx = buildServer();
    const adminRes = await signup(ctx, "admin@example.com", "Admin");
    const adminCookie = adminRes.cookie!;
    const a = await inviteMember(ctx, adminCookie, "owner@example.com");
    const b = await inviteMember(ctx, adminCookie, "other@example.com");

    const shared = await ctx.call("/api/v1/factories", {
      method: "POST",
      cookie: a.cookie,
      body: { name: "Alice Private Factory" },
    });
    expect(shared.status, shared.text).toBe(201);
    expect(shared.json.factory.kind).toBe("private");
    expect(shared.json.factory.organizationId).toBeUndefined();
    const sharedId = shared.json.factory.id as string;
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: adminCookie })).status).toBe(403);
    expect(
      (await ctx.call(`/api/v1/factories/${sharedId}/context`, { cookie: adminCookie })).status,
    ).toBe(403);
    expect(
      (
        await ctx.call(`/api/v1/factories/${sharedId}/context`, {
          method: "PATCH",
          cookie: adminCookie,
          body: { preferences: { privateInstructions: "admin sneaking in" } },
        })
      ).status,
    ).toBe(403);
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: b.cookie })).status).toBe(403);

    const aMe = await ctx.call("/api/auth/me", { cookie: a.cookie });
    const aFactories = (await ctx.call("/api/v1/me/factories", { cookie: a.cookie })).json
      .factories as Array<{ id: string; ownerUserId?: string }>;
    expect(aFactories.some((f) => f.id === sharedId && f.ownerUserId === aMe.json.userId)).toBe(true);
    const privateCtx = await ctx.call(`/api/v1/factories/${sharedId}/context`, {
      method: "PATCH",
      cookie: a.cookie,
      body: { preferences: { privateInstructions: "Private secret" } },
    });
    expect(privateCtx.status).toBe(200);
    expect(
      (await ctx.call(`/api/v1/factories/${sharedId}/context`, { cookie: b.cookie })).status,
    ).toBe(403);
    expect(
      (await ctx.call(`/api/v1/factories/${sharedId}/context`, { cookie: adminCookie })).status,
    ).toBe(403);
    // No Personal Factory lock: the owner can delete their private Factory normally.
    const deletePrivate = await ctx.call(`/api/v1/factories/${sharedId}`, {
      method: "DELETE",
      cookie: a.cookie,
    });
    expect(deletePrivate.status).toBe(200);
    expect(await ctx.stateStore.getFactory(sharedId)).toBeNull();
    expect((await ctx.call(`/api/v1/factories/${sharedId}`, { cookie: a.cookie })).status).toBe(403);
  });

  test("coordinator turns route user events to that user and background wakes to the Factory owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-context-loop-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new SqliteStateStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const now = new Date().toISOString();
    const factory = await store.createFactory({
      id: "ws-wake-owner",
      name: "Wake Owner Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      kind: "shared",
      ownerUserId: "owner-user",
      createdAt: now,
      updatedAt: now,
    });
    expect(
      resolveTurnAudienceUserId({
        workspace: factory,
        events: [{ userId: "member-user" } as any],
      }),
    ).toBe("member-user");
    expect(resolveTurnAudienceUserId({ workspace: factory, events: [] })).toBe("owner-user");

    await store.enqueueCoordinatorEvent({
      factoryId: factory.id,
      kind: "user_message",
      userId: "member-user",
      dedupeKey: "msg-member",
      payload: { content: "hello" },
      createdAt: now,
    });
    await store.enqueueCoordinatorEvent({
      factoryId: factory.id,
      kind: "child_run_finished",
      dedupeKey: "child-bg",
      payload: { runId: "run-child", status: "succeeded" },
      createdAt: now,
    });
    const turns: Array<{ userId?: string; kinds: string[] }> = [];
    const loop = new CoordinatorLoop({
      stateStore: store,
      pollIntervalMs: 20,
      turnRunner: {
        async runTurn(input) {
          turns.push({ userId: input.userId, kinds: input.events.map((e) => e.kind) });
          return { sessionSummary: `summary for ${input.userId}` };
        },
      },
    });
    cleanups.push(() => loop.stop());
    loop.start();
    await loop.tick();
    await loop.waitForIdle();
    await loop.stop();
    expect(turns.length).toBe(2);
    const memberTurn = turns.find((turn) => turn.userId === "member-user");
    const ownerTurn = turns.find((turn) => turn.userId === "owner-user");
    expect(memberTurn?.kinds).toEqual(["user_message"]);
    expect(ownerTurn?.kinds).toEqual(["child_run_finished"]);
    expect(
      (await store.getFactoryUserContext!(factory.id, "member-user"))?.sessionSummary,
    ).toBe("summary for member-user");
    expect(
      (await store.getFactoryUserContext!(factory.id, "owner-user"))?.sessionSummary,
    ).toBe("summary for owner-user");
    expect((await store.getFactory(factory.id))?.sessionSummary).toBeUndefined();
  });

  test("legacy unscoped messages, events, questions and summary move to the owner's private context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deepfactory-context-migrate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "state.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE auth_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        image TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE factories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        goal TEXT,
        instructions TEXT,
        definition_mode TEXT NOT NULL DEFAULT 'auto',
        definition_name TEXT,
        definition_source_json TEXT,
        repos_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at TEXT,
        last_wake_at TEXT,
        wake_count_window INTEGER NOT NULL DEFAULT 0,
        wake_window_started_at TEXT,
        session_summary TEXT,
        next_task_seq INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE factory_messages (
        id TEXT PRIMARY KEY,
        factory_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        trigger_event_ids_json TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE coordinator_events (
        id TEXT PRIMARY KEY,
        factory_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        dedupe_key TEXT,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL,
        processed_at TEXT
      );
    `);
    const now = new Date().toISOString();
    raw.query(
      "INSERT INTO auth_users (id, name, email, email_verified, role, disabled, created_at, updated_at) VALUES (?, ?, ?, 1, 'admin', 0, ?, ?)",
    ).run("u-admin", "Admin", "admin@example.com", Date.now(), Date.now());
    raw.query(
      "INSERT INTO factories (id, name, definition_mode, repos_json, status, version, wake_count_window, next_task_seq, session_summary, created_at, updated_at) VALUES ('ws-legacy','Legacy Factory','auto','[]','active',0,0,1,?,?,?)",
    ).run("Legacy rolling summary", now, now);
    raw.query(
      "INSERT INTO factory_messages (id, factory_id, seq, role, content, created_at) VALUES ('m1','ws-legacy',1,'user','Legacy private message',?)",
    ).run(now);
    raw.query(
      "INSERT INTO coordinator_events (id, factory_id, kind, dedupe_key, payload_json, status, attempts, available_at, created_at) VALUES ('e1','ws-legacy','user_message','legacy-key','{}','done',1,?,?)",
    ).run(now, now);
    raw.close();

    const store = new SqliteStateStore(dbPath);
    // constructor kicks off async tenancy defaults; wait a tick for them.
    await new Promise((resolve) => setTimeout(resolve, 50));
    cleanups.push(() => store.close());
    const legacy = await store.getFactory("ws-legacy");
    expect(legacy?.ownerUserId).toBe("u-admin");
    expect(legacy?.sessionSummary).toBeUndefined();
    const messages = await store.listFactoryMessages("ws-legacy", { userId: "u-admin" });
    expect(messages.map((m) => m.content)).toEqual(["Legacy private message"]);
    expect(await store.listFactoryMessages("ws-legacy", { userId: "someone-else" })).toEqual([]);
    const events = await store.listCoordinatorEvents("ws-legacy");
    expect(events[0]?.userId).toBe("u-admin");
    const context = await store.getFactoryUserContext!("ws-legacy", "u-admin");
    expect(context?.sessionSummary).toBe("Legacy rolling summary");
    expect(await store.assignFactoryPrivateDataToUser!("ws-legacy", "someone-else").then(() => store.getFactoryUserContext!("ws-legacy", "someone-else"))).toBeNull();
  });

  test("Factory private context store parity with PostgreSQL", async () => {
    if (!POSTGRES_URL) return;
    const name = `factory_context_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(POSTGRES_URL);
    url.pathname = `/${name}`;
    const store = await connectPgStateStore(url.toString());
    cleanups.push(async () => {
      await store.close();
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    });
    const now = new Date().toISOString();
    const factory = await store.createFactory({
      id: "ws-pg-context",
      name: "PG Context Factory",
      definitionMode: "auto",
      repos: [],
      status: "active",
      kind: "shared",
      ownerUserId: "u1",
      createdAt: now,
      updatedAt: now,
    });
    await store.appendFactoryMessage({
      factoryId: factory.id,
      role: "user",
      content: "u1 message",
      userId: "u1",
      createdAt: now,
    });
    await store.appendFactoryMessage({
      factoryId: factory.id,
      role: "user",
      content: "u2 message",
      userId: "u2",
      createdAt: now,
    });
    expect((await store.listFactoryMessages(factory.id, { userId: "u1" })).map((m) => m.content)).toEqual(["u1 message"]);
    expect((await store.listFactoryMessages(factory.id, { userId: "u2" })).map((m) => m.content)).toEqual(["u2 message"]);
    const saved = await store.saveFactoryUserContext!(factory.id, "u1", {
      preferences: { privateInstructions: "PG only" },
      sessionSummary: "PG summary",
    });
    expect(saved.preferences.privateInstructions).toBe("PG only");
    expect((await store.getFactoryUserContext!(factory.id, "u2"))).toBeNull();
    await store.createUserQuestion({
      id: "uq-pg",
      factoryId: factory.id,
      userId: "u1",
      questions: [{ question: "Q", options: [{ label: "A" }] }],
      status: "open",
      createdAt: now,
    });
    expect((await store.listUserQuestions({ factoryId: factory.id, userId: "u1" })).length).toBe(1);
    expect((await store.listUserQuestions({ factoryId: factory.id, userId: "u2" })).length).toBe(0);
  });
});
