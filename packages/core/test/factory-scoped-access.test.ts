import { afterEach, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { connectPgStateStore, LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { BlueprintRunRecord, FactoryRecord, StateStore } from "@deepagentsdk/factory-protocol";
import { SQL } from "bun";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  authorizeFactory,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  COORDINATOR_TOOL_NAMES,
  createControlPlaneHandler,
  createRunScopedToken,
  createSessionCookieValue,
  normalizeUserQuestions,
  parseApiKeysEnv,
  parseFactoryKeysEnv,
  parseRuntimeYaml,
  resolveControlPlaneAuthConfig,
  SESSION_COOKIE_NAME,
  verifyApiKey,
  verifyRunScopedToken,
  verifySessionCookieValue,
  type ControlPlaneAuthConfig,
  type FactoryCapability,
  type FactoryRole,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const FACTORY_A = "ws-scope-a";
const FACTORY_B = "ws-scope-b";

const ADMIN = "sk-global-admin-001";
const OPERATOR = "sk-global-operator-002";
const VIEWER = "sk-global-viewer-003";
const OWNER_A = "sk-owner-a-004";
const MANAGER_A = "sk-manager-a-005";
const APPROVER_A = "sk-approver-a-006";
const VIEWER_A = "sk-viewer-a-007";
const MANAGER_B = "sk-manager-b-008";

const POSTGRES_URL = process.env.DEEPFACTORY_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function authConfig(): ControlPlaneAuthConfig {
  return {
    enabled: true,
    sessionSecret: "test-factory-scope-session-secret",
    apiKeys: [
      { key: ADMIN, user: "g-admin", role: "admin" },
      { key: OPERATOR, user: "g-operator", role: "operator" },
      { key: VIEWER, user: "g-viewer", role: "viewer" },
      { key: OWNER_A, user: "owner-a", role: "owner", factories: [FACTORY_A] },
      { key: MANAGER_A, user: "manager-a", role: "manager", factories: [FACTORY_A] },
      { key: APPROVER_A, user: "approver-a", role: "approver", factories: [FACTORY_A] },
      { key: VIEWER_A, user: "viewer-a", role: "viewer", factories: [FACTORY_A] },
      { key: MANAGER_B, user: "manager-b", role: "manager", factories: [FACTORY_B] },
    ],
  };
}

async function createFactoryRecord(
  stateStore: StateStore,
  id: string,
  name: string,
): Promise<FactoryRecord> {
  const now = new Date().toISOString();
  return stateStore.createFactory({
    id,
    name,
    definitionMode: "auto",
    repos: [],
    status: "active",
    ownerUserId: "static-key:g-admin",
    kind: "shared",
    createdAt: now,
    updatedAt: now,
  });
}

async function buildServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  seedFactories?: boolean;
  store?: StateStore;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-factory-scope-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = opts?.store ?? new SqliteStateStore(join(dir, "state.db"));
  if (!opts?.store) cleanups.push(() => (stateStore as SqliteStateStore).close());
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
    onRunEvent: (runId, event, meta) => {
      eventBus.publish({
        type: "event",
        ...(meta.blueprintRunId ? { blueprintRunId: meta.blueprintRunId } : {}),
        runId,
        seq: meta.seq,
        payload: event,
      });
    },
    onRunUpdated: (run) => {
      eventBus.publish({
        type: "run_updated",
        runId: run.id,
        ...(run.factoryId ? { factoryId: run.factoryId } : {}),
        payload: run,
      });
    },
  });
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    onEvent: (blueprintRunId, event, meta) => {
      eventBus.publish({
        type: "event",
        blueprintRunId,
        ...(meta.runId ? { runId: meta.runId } : {}),
        payload: event,
      });
    },
  });
  if (opts?.seedFactories !== false) {
    await createFactoryRecord(stateStore, FACTORY_A, "Factory A");
    await createFactoryRecord(stateStore, FACTORY_B, "Factory B");
    for (const factoryId of [FACTORY_A, FACTORY_B]) {
      await stateStore.tenancy!.upsertFactoryMember(factoryId, "static-key:g-operator", "owner");
      await stateStore.tenancy!.upsertFactoryMember(factoryId, "static-key:g-viewer", "viewer");
    }
  }
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    runEngine,
    secretProvider,
    eventBus,
    auth: opts?.auth ?? authConfig(),
  });
  return { dir, factory: compiled.factory, stateStore, artifactStore, eventBus, runEngine, orchestrator, handler };
}

interface ApiCallOptions {
  method?: string;
  key?: string;
  cookie?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

async function api(
  handler: (req: Request) => Promise<Response>,
  path: string,
  opts: ApiCallOptions = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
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
  let json: any = undefined;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, headers: res.headers, text, json };
}

function cookiePair(setCookie: string | null): string {
  return setCookie?.split(";")[0] ?? "";
}

function decodeCookiePayload(cookieValue: string): Record<string, unknown> {
  const encoded = cookieValue.slice("sf_sess_".length).split(".")[0] ?? "";
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Record<string, unknown>;
}

async function createBlueprintGate(
  handler: (req: Request) => Promise<Response>,
  factoryId: string,
  prompt = "Add database schema migration for auth test",
): Promise<{ task: BlueprintRunRecord; gateId: string }> {
  const created = await api(handler, "/api/tasks", {
    method: "POST",
    key: ADMIN,
    body: { prompt, factoryId },
  });
  expect(created.status).toBe(201);
  const gateId = created.json?.openGate?.id as string | undefined;
  const task = created.json?.task as BlueprintRunRecord;
  expect(task.factoryId).toBe(factoryId);
  expect(gateId).toBeTruthy();
  return { task, gateId: gateId! };
}

async function createAgentRun(
  handler: (req: Request) => Promise<Response>,
  factoryId?: string,
  prompt = "Scoped run",
): Promise<Record<string, any>> {
  const created = await api(handler, "/api/v1/runs?sync=true", {
    method: "POST",
    key: ADMIN,
    body: { prompt, harness: "mock", ...(factoryId ? { factoryId } : {}) },
  });
  expect(created.status, created.text).toBe(201);
  return created.json.run as Record<string, any>;
}

async function publishGateQuestion(
  stateStore: StateStore,
  factoryId: string,
  id: string,
): Promise<void> {
  const questions = normalizeUserQuestions({
    questions: [
      {
        header: "Release",
        question: "Proceed?",
        options: [{ label: "Yes" }, { label: "No" }],
      },
    ],
  });
  await stateStore.createUserQuestion({
    id,
    ...(factoryId ? { factoryId } : {}),
    questions,
    status: "open",
    createdAt: new Date().toISOString(),
  });
}

describe("factory-scoped access configuration and sessions", () => {
  test("parses env and runtime.yaml scoped keys and rejects invalid role/scope combinations without leaking keys", () => {
    expect(
      parseApiKeysEnv(
        "alice:admin:sk-admin, agent:manager@ws-a+ws-b:sk-agent, ro:viewer@ws-a:sk-ro",
      ),
    ).toEqual([
      { user: "alice", role: "admin", key: "sk-admin" },
      { user: "agent", role: "manager", key: "sk-agent", factories: ["ws-a", "ws-b"] },
      { user: "ro", role: "viewer", key: "sk-ro", factories: ["ws-a"] },
    ]);
    expect(
      parseFactoryKeysEnv("agent:manager@ws-a+ws-b+ws-a:sk-agent,human:owner@ws-a:sk-owner"),
    ).toEqual([
      { user: "agent", role: "manager", key: "sk-agent", factories: ["ws-a", "ws-b"] },
      { user: "human", role: "owner", key: "sk-owner", factories: ["ws-a"] },
    ]);

    const secret = "sk-do-not-print-this-very-secret-key";
    expect(() => parseFactoryKeysEnv(`agent:manager:${secret}`)).toThrow("requires '@<factoryId>");
    expect(() => parseFactoryKeysEnv(`agent:admin@ws-a:${secret}`)).toThrow("cannot be scoped");
    expect(() => parseFactoryKeysEnv(`agent:manager@:${secret}`)).toThrow("expected at least one factory");
    expect(() => parseFactoryKeysEnv(`agent:manager@ws-a++ws-b:${secret}`)).toThrow("non-empty");
    expect(() => parseFactoryKeysEnv(secret)).toThrow();
    for (const bad of [
      `agent:manager:${secret}`,
      `agent:admin@ws-a:${secret}`,
      `agent:manager@:${secret}`,
      `agent:manager@ws-a++ws-b:${secret}`,
      secret,
    ]) {
      try {
        parseFactoryKeysEnv(bad);
      } catch (err) {
        expect((err as Error).message).not.toContain(secret);
      }
    }

    const baseYaml = `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: local }
`;
    const parsed = parseRuntimeYaml(
      `${baseYaml}
auth:
  enabled: true
  apiKeys:
    - user: alice
      role: admin
      key: sk-admin
    - user: agent
      role: manager
      key: sk-agent
      factories: [ws-a, "ws-b", ws-a]
    - user: human
      role: approver
      key: sk-approver
      factories: [ws-a]
`,
    );
    expect(parsed.auth?.apiKeys).toEqual([
      { key: "sk-admin", user: "alice", role: "admin" },
      { key: "sk-agent", user: "agent", role: "manager", factories: ["ws-a", "ws-b"] },
      { key: "sk-approver", user: "human", role: "approver", factories: ["ws-a"] },
    ]);
    expect(() =>
      parseRuntimeYaml(`${baseYaml}
auth:
  apiKeys:
    - { key: ${secret}, user: x, role: admin, factories: [ws-a] }
`),
    ).toThrow("cannot be limited to factories");
    expect(() =>
      parseRuntimeYaml(`${baseYaml}
auth:
  apiKeys:
    - { key: ${secret}, user: x, role: manager }
`),
    ).toThrow("requires a non-empty 'factories' list");
    expect(() =>
      parseRuntimeYaml(`${baseYaml}
auth:
  apiKeys:
    - { key: ${secret}, user: x, role: viewer, factories: [] }
`),
    ).toThrow("non-empty list");

    const resolved = resolveControlPlaneAuthConfig(
      {
        enabled: true,
        apiKeys: [
          { key: "sk-runtime-owner", user: "owner", role: "owner", factories: ["ws-a"] },
        ],
      },
      {
        DEEPFACTORY_API_KEYS: "op:operator:sk-env-op",
        DEEPFACTORY_FACTORY_KEYS: `agent:manager@ws-a+ws-b:${secret}`,
      },
    );
    expect(resolved.apiKeys).toHaveLength(3);
    expect(verifyApiKey("sk-env-op", resolved)).toEqual({
      key: "sk-env-op",
      user: "op",
      role: "operator",
      factories: undefined,
    });
    expect(verifyApiKey(secret, resolved)).toMatchObject({
      role: "manager",
      factories: ["ws-a", "ws-b"],
    });
    expect(resolved.sessionSecret).not.toContain(secret);

    const scopedCookie = createSessionCookieValue(
      { user: "agent", role: "manager", factories: ["ws-a", "ws-b"] },
      resolved.sessionSecret!,
    );
    const decodedScoped = verifySessionCookieValue(scopedCookie, resolved.sessionSecret!);
    expect(decodedScoped?.factories).toEqual(["ws-a", "ws-b"]);
    expect(() =>
      createSessionCookieValue({ user: "bad", role: "admin", factories: ["ws-a"] }, "secret"),
    ).toThrow("cannot be scoped");
    expect(() =>
      createSessionCookieValue({ user: "bad", role: "manager" }, "secret"),
    ).toThrow("requires a factories scope");
  });

  test("authorizeFactory enforces the complete capability matrix", () => {
    const capabilities: FactoryCapability[] = [
      "read",
      "manageFactory",
      "manageTasks",
      "manageRuns",
      "manageLibrary",
      "messageManager",
      "answerGate",
      "createFactory",
    ];
    const expected: Record<FactoryRole, FactoryCapability[]> = {
      owner: ["read", "manageFactory", "manageTasks", "manageRuns", "manageLibrary", "messageManager", "answerGate"],
      manager: ["read", "manageTasks", "manageRuns", "manageLibrary", "messageManager"],
      approver: ["read", "answerGate"],
      viewer: ["read"],
    };
    for (const role of Object.keys(expected) as FactoryRole[]) {
      const principal = {
        user: role,
        userId: `static-key:${role}`,
        name: role,
        email: role,
        role,
        isAdmin: false,
        method: "bearer" as const,
        factories: [FACTORY_A],
      };
      for (const capability of capabilities) {
        const result = authorizeFactory(null, principal, true, FACTORY_A, capability);
        expect(result.ok, `${role} ${capability}`).toBe(expected[role].includes(capability));
        if (!result.ok && capability === "answerGate") {
          expect(result.code).toBe("GATE_APPROVAL_REQUIRES_HUMAN");
        }
      }
      expect(authorizeFactory(null, principal, true, FACTORY_B, "read").ok).toBe(false);
      expect(authorizeFactory(null, principal, true, FACTORY_B, "read")).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
      expect(authorizeFactory(null, principal, true, null, "createFactory")).toMatchObject({
        code: "FORBIDDEN_ROLE",
      });
    }
    const adminPrincipal = {
      user: "admin",
      userId: "static-key:admin",
      name: "admin",
      email: "admin",
      role: "admin" as const,
      isAdmin: true,
      method: "bearer" as const,
    };
    const operatorPrincipal = {
      user: "op",
      userId: "static-key:op",
      name: "op",
      email: "op",
      role: "operator" as const,
      isAdmin: false,
      method: "bearer" as const,
    };
    for (const capability of capabilities) {
      if (capability !== "createFactory") {
        expect(authorizeFactory(null, adminPrincipal, true, FACTORY_A, capability).ok).toBe(false);
        expect(authorizeFactory(null, operatorPrincipal, true, FACTORY_A, capability).ok).toBe(false);
      } else {
        expect(authorizeFactory(null, adminPrincipal, true, FACTORY_A, capability).ok).toBe(true);
        expect(authorizeFactory(null, operatorPrincipal, true, FACTORY_A, capability).ok).toBe(true);
      }
      expect(
        authorizeFactory(
          null,
          { ...adminPrincipal, factoryRoles: { [FACTORY_A]: "owner" as FactoryRole } },
          true,
          FACTORY_A,
          capability,
        ).ok,
      ).toBe(true);
      expect(
        authorizeFactory(
          null,
          { ...operatorPrincipal, factoryRoles: { [FACTORY_A]: "manager" as FactoryRole } },
          true,
          FACTORY_A,
          capability,
        ).ok,
      ).toBe(
        capability === "read" ||
          capability === "manageTasks" ||
          capability === "manageRuns" ||
          capability === "manageLibrary" ||
          capability === "messageManager" ||
          capability === "createFactory",
      );
      const viewer = authorizeFactory(
        null,
        { user: "v", userId: "static-key:v", name: "v", email: "v", role: "viewer", isAdmin: false, method: "bearer" },
        true,
        FACTORY_A,
        capability,
      );
      expect(viewer.ok).toBe(false);
      expect(
        authorizeFactory(
          null,
          {
            user: "v",
            userId: "static-key:v",
            name: "v",
            email: "v",
            role: "viewer",
            isAdmin: false,
            method: "bearer",
            factoryRoles: { [FACTORY_A]: "viewer" },
          },
          true,
          FACTORY_A,
          capability,
        ).ok,
      ).toBe(capability === "read");
    }
    expect(authorizeFactory(null, null, false, FACTORY_A, "manageFactory").ok).toBe(true);
  });

  test("scoped session cookies cannot escalate while global cookies remain global", async () => {
    const env = await buildServer();
    const config = authConfig();

    const login = await api(env.handler, "/api/auth/login", {
      method: "POST",
      body: { apiKey: MANAGER_A },
    });
    expect(login.status).toBe(200);
    expect(login.json).toEqual({
      authenticated: true,
      user: "manager-a",
      role: "manager",
      authEnabled: true,
      factories: [FACTORY_A],
    });
    const scopedCookie = cookiePair(login.headers.get("set-cookie"));
    expect(decodeCookiePayload(decodeURIComponent(scopedCookie.split("=")[1]!)).factories).toEqual([
      FACTORY_A,
    ]);

    const me = await api(env.handler, "/api/auth/me", { cookie: scopedCookie });
    expect(me.json).toMatchObject({
      authenticated: true,
      user: "manager-a",
      role: "manager",
      authEnabled: true,
      factories: [FACTORY_A],
    });
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}`, { cookie: scopedCookie })).status).toBe(200);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}`, { cookie: scopedCookie }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
          method: "POST",
          cookie: scopedCookie,
          body: { title: "Manager cookie task" },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, {
          method: "POST",
          cookie: scopedCookie,
          body: { title: "Escalation attempt" },
        })
      ).status,
    ).toBe(403);

    const globalLogin = await api(env.handler, "/api/auth/login", {
      method: "POST",
      body: { apiKey: OPERATOR },
    });
    expect(globalLogin.status).toBe(200);
    expect(globalLogin.json).toEqual({
      authenticated: true,
      user: "g-operator",
      role: "operator",
      authEnabled: true,
    });
    const globalCookie = cookiePair(globalLogin.headers.get("set-cookie"));
    expect(decodeCookiePayload(decodeURIComponent(globalCookie.split("=")[1]!)).factories).toBeUndefined();
    const globalMe = await api(env.handler, "/api/auth/me", { cookie: globalCookie });
    expect(globalMe.json).toMatchObject({
      authenticated: true,
      user: "g-operator",
      role: "operator",
      authEnabled: true,
    });
    expect(globalMe.json.factories).toBeUndefined();
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_B}`, { cookie: globalCookie })).status).toBe(200);
    expect(
      (
        await api(env.handler, "/api/v1/factories", {
          method: "POST",
          cookie: globalCookie,
          body: { name: "Global cookie factory" },
        })
      ).status,
    ).toBe(201);

    // A legacy global session cookie without a factories field stays global, but content still needs membership.
    await env.stateStore.tenancy!.upsertFactoryMember(FACTORY_B, "static-key:legacy-op", "viewer");
    const legacyCookieValue = createSessionCookieValue(
      { user: "legacy-op", role: "operator" },
      config.sessionSecret!,
    );
    const legacyMe = await api(env.handler, "/api/auth/me", {
      cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(legacyCookieValue)}`,
    });
    expect(legacyMe.json).toMatchObject({
      authenticated: true,
      user: "legacy-op",
      role: "operator",
      authEnabled: true,
    });
    expect(legacyMe.json.factories).toBeUndefined();
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_B}`, {
          cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(legacyCookieValue)}`,
        })
      ).status,
    ).toBe(200);

    const viewerLogin = await api(env.handler, "/api/auth/login", {
      method: "POST",
      body: { apiKey: VIEWER_A },
    });
    const viewerCookie = cookiePair(viewerLogin.headers.get("set-cookie"));
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents`, { cookie: viewerCookie })).status).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
          method: "POST",
          cookie: viewerCookie,
          body: { title: "Viewer cookie mutation" },
        })
      ).status,
    ).toBe(403);
  });

  test("auth-disabled mode stays open for factories, tasks, library, runs, gates and questions", async () => {
    const env = await buildServer({ auth: { enabled: false }, seedFactories: false });
    const created = await api(env.handler, "/api/v1/factories", {
      method: "POST",
      body: { name: "Open Factory" },
    });
    expect(created.status).toBe(201);
    const factoryId = created.json.factory.id as string;
    const task = await api(env.handler, `/api/v1/factories/${factoryId}/tasks`, {
      method: "POST",
      body: { title: "Open task" },
    });
    expect(task.status).toBe(201);
    const doc = await api(env.handler, `/api/v1/factories/${factoryId}/documents`, {
      method: "PUT",
      body: { path: "MEMORY.md", content: "Open mode memory" },
    });
    expect(doc.status).toBe(201);
    const run = await api(env.handler, "/api/v1/runs?sync=true", {
      method: "POST",
      body: { prompt: "Open run", harness: "mock", factoryId },
    });
    expect(run.status).toBe(201);
    expect((await api(env.handler, "/api/v1/factories", {})).status).toBe(200);
    expect((await api(env.handler, "/api/v1/runs", {})).status).toBe(200);
    expect((await api(env.handler, "/api/gates", {})).status).toBe(200);
    expect((await api(env.handler, "/api/questions", {})).status).toBe(200);
    expect((await api(env.handler, `/api/v1/runs/${run.json.run.id}`, {})).status).toBe(200);
    const gateFixture = await createBlueprintGate(env.handler, factoryId);
    const answered = await api(env.handler, `/api/gates/${gateFixture.gateId}/respond`, {
      method: "POST",
      body: { answer: "approved" },
    });
    expect(answered.status).toBe(200);
  });
});

describe("factory-scoped REST authorization matrix", () => {
  test("factories, tasks and library CRUD follow the role and scope matrix", async () => {
    const env = await buildServer();
    const scopedFactories = await api(env.handler, "/api/v1/factories", { key: MANAGER_A });
    expect(scopedFactories.status).toBe(200);
    expect(
      (scopedFactories.json.factories as Array<{ factory: { id: string } }>).map((item) => item.factory.id),
    ).toEqual([FACTORY_A]);
    const globalFactories = await api(env.handler, "/api/v1/factories", { key: OPERATOR });
    expect(
      (globalFactories.json.factories as Array<{ factory: { id: string } }>)
        .map((item) => item.factory.id)
        .sort(),
    ).toEqual([FACTORY_A, FACTORY_B]);

    // Global viewer: read-only across all factories.
    expect((await api(env.handler, "/api/v1/factories", { key: VIEWER })).status).toBe(200);
    expect(
      await api(env.handler, "/api/v1/factories", { method: "POST", key: VIEWER, body: { name: "No" } }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}`, {
        method: "PATCH",
        key: VIEWER,
        body: { name: "No" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });

    // Scoped viewer: read allowed in scope, writes denied, out of scope denied.
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}`, { key: VIEWER_A })).status).toBe(200);
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, { key: VIEWER_A })).status).toBe(200);
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents`, { key: VIEWER_A })).status).toBe(200);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
        method: "POST",
        key: VIEWER_A,
        body: { title: "Nope" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents`, {
        method: "PUT",
        key: VIEWER_A,
        body: { path: "MEMORY.md", content: "Nope" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/messages`, {
        method: "POST",
        key: VIEWER_A,
        body: { content: "Nope" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}`, { key: VIEWER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, { key: VIEWER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Scoped approver: read-only except gate responses.
    expect((await api(env.handler, `/api/v1/factories/${FACTORY_A}`, { key: APPROVER_A })).status).toBe(200);
    for (const [path, method, body] of [
      [`/api/v1/factories/${FACTORY_A}`, "PATCH", { name: "No" }],
      [`/api/v1/factories/${FACTORY_A}/tasks`, "POST", { title: "No" }],
      [`/api/v1/factories/${FACTORY_A}/documents`, "PUT", { path: "MEMORY.md", content: "No" }],
      [`/api/v1/factories/${FACTORY_A}/messages`, "POST", { content: "No" }],
      [`/api/v1/factories/${FACTORY_A}/attach`, "POST", { runId: "run-none" }],
      [`/api/v1/factories/${FACTORY_A}/promote-factory-pr`, "POST", { dryRun: true }],
    ] as const) {
      const res = await api(env.handler, path, { method, key: APPROVER_A, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.code, `${method} ${path}`).toBe("FORBIDDEN_ROLE");
    }
    expect(
      await api(env.handler, "/api/v1/factories", {
        method: "POST",
        key: APPROVER_A,
        body: { name: "No" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });

    // Scoped manager: task + library CRUD, messages; no factory management/create.
    const managerTask = await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
      method: "POST",
      key: MANAGER_A,
      body: { title: "Manager task", description: "created by manager" },
    });
    expect(managerTask.status).toBe(201);
    const taskId = managerTask.json.task.id as string;
    const managerTaskPatch = await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks/${taskId}`, {
      method: "PATCH",
      key: MANAGER_A,
      body: { status: "in_progress", priority: "high" },
    });
    expect(managerTaskPatch.status).toBe(200);
    expect(managerTaskPatch.json.task.status).toBe("in_progress");
    expect(
      (await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks/${taskId}`, { key: MANAGER_A })).status,
    ).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks/${taskId}`, {
          method: "DELETE",
          key: MANAGER_A,
        })
      ).status,
    ).toBe(200);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, {
        method: "POST",
        key: MANAGER_A,
        body: { title: "Cross-factory" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/messages`, {
          method: "POST",
          key: MANAGER_A,
          body: { content: "Manager message" },
        })
      ).status,
    ).toBe(202);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}`, {
        method: "PATCH",
        key: MANAGER_A,
        body: { name: "Manager cannot rename" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/promote-factory-pr`, {
        method: "POST",
        key: MANAGER_A,
        body: { dryRun: true },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/attach`, {
        method: "POST",
        key: MANAGER_A,
        body: { runId: "run-none" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, "/api/v1/factories", {
        method: "POST",
        key: MANAGER_A,
        body: { name: "Manager cannot create" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });

    const docWrite = await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents`, {
      method: "PUT",
      key: MANAGER_A,
      body: { path: "docs/manager.md", content: "v1" },
    });
    expect(docWrite.status).toBe(201);
    const docId = docWrite.json.document.id as string;
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents/content?path=docs/manager.md`, {
          key: MANAGER_A,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents/${docId}/revisions`, {
          key: MANAGER_A,
        })
      ).status,
    ).toBe(200);
    const docUpdate = await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents`, {
      method: "PUT",
      key: MANAGER_A,
      body: { path: "docs/manager.md", content: "v2" },
    });
    expect(docUpdate.status).toBe(200);
    const rollback = await api(
      env.handler,
      `/api/v1/factories/${FACTORY_A}/documents/${docId}/rollback`,
      {
        method: "POST",
        key: MANAGER_A,
        body: { targetVersion: 1 },
      },
    );
    expect(rollback.status).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/documents?path=docs/manager.md`, {
          method: "DELETE",
          key: MANAGER_A,
        })
      ).status,
    ).toBe(200);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}/documents/content?path=MEMORY.md`, {
        key: MANAGER_A,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Scoped owner: factory settings, messages, promote, attach; still no factory creation.
    const ownerPatch = await api(env.handler, `/api/v1/factories/${FACTORY_A}`, {
      method: "PATCH",
      key: OWNER_A,
      body: { name: "Factory A renamed" },
    });
    expect(ownerPatch.status).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_A}/messages`, {
          method: "POST",
          key: OWNER_A,
          body: { content: "Owner message" },
        })
      ).status,
    ).toBe(202);
    const ownerPromote = await api(env.handler, `/api/v1/factories/${FACTORY_A}/promote-factory-pr`, {
      method: "POST",
      key: OWNER_A,
      body: { dryRun: true },
    });
    expect(ownerPromote.status).not.toBe(403);
    expect(ownerPromote.json.code).toBe("missing_repo");
    const attachSource = await createAgentRun(env.handler, FACTORY_A, "Attach source run");
    const attach = await api(env.handler, `/api/v1/factories/${FACTORY_A}/attach`, {
      method: "POST",
      key: OWNER_A,
      body: { runId: attachSource.id },
    });
    expect(attach.status).toBe(200);
    expect(
      await api(env.handler, "/api/v1/factories", {
        method: "POST",
        key: OWNER_A,
        body: { name: "Owner cannot create" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}`, {
        method: "PATCH",
        key: OWNER_A,
        body: { name: "Out of scope" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Global operator remains write-capable everywhere and can create factories.
    const opCreate = await api(env.handler, "/api/v1/factories", {
      method: "POST",
      key: OPERATOR,
      body: { name: "Operator factory" },
    });
    expect(opCreate.status).toBe(201);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_B}`, {
          method: "PATCH",
          key: OPERATOR,
          body: { name: "Factory B renamed" },
        })
      ).status,
    ).toBe(200);
    const bTask = await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, {
      method: "POST",
      key: OPERATOR,
      body: { title: "B task" },
    });
    expect(bTask.status).toBe(201);
    expect(
      (
        await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks/${bTask.json.task.id}`, {
          method: "DELETE",
          key: OPERATOR,
        })
      ).status,
    ).toBe(200);

    // Legacy workspace aliases use the same scope and capability checks.
    expect((await api(env.handler, `/api/v1/workspaces/${FACTORY_A}`, { key: VIEWER_A })).status).toBe(200);
    expect(
      await api(env.handler, `/api/v1/workspaces/${FACTORY_A}`, {
        method: "PATCH",
        key: MANAGER_A,
        body: { name: "Manager cannot patch legacy" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
  });

  test("run routes resolve indirect factory ownership, filter lists, and inherit child factory scope", async () => {
    const env = await buildServer();
    const runA = await createAgentRun(env.handler, FACTORY_A, "Run A");
    const runB = await createAgentRun(env.handler, FACTORY_B, "Run B");
    const queuedRes = await api(env.handler, "/api/v1/runs", {
      method: "POST",
      key: ADMIN,
      body: { prompt: "Queued A", harness: "mock", factoryId: FACTORY_A },
    });
    expect(queuedRes.status).toBe(202);
    const queuedA = queuedRes.json.run as Record<string, any>;
    const bpA = await createBlueprintGate(env.handler, FACTORY_A);
    const bpB = await createBlueprintGate(env.handler, FACTORY_B);

    // Scoped manager lists only allowed-factory runs; standalone and other factories are hidden.
    const listA = await api(env.handler, "/api/v1/runs?kind=all&limit=100", { key: MANAGER_A });
    expect(listA.status).toBe(200);
    const idsA = new Set((listA.json.runs as Array<{ id: string }>).map((run) => run.id));
    expect(idsA.has(runA.id)).toBe(true);
    expect(idsA.has(queuedA.id)).toBe(true);
    expect(idsA.has(bpA.task.id)).toBe(true);
    expect(idsA.has(runB.id)).toBe(false);
    expect(idsA.has(bpB.task.id)).toBe(false);
    expect(
      await api(env.handler, `/api/v1/runs?factoryId=${FACTORY_B}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const boardTaskB = await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, {
      method: "POST",
      key: ADMIN,
      body: { title: "Board task B" },
    });
    expect(boardTaskB.status).toBe(201);
    expect(
      await api(env.handler, `/api/v1/runs?taskId=${boardTaskB.json.task.id}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Legacy /api/tasks list filters to the principal's factory.
    const legacyListA = await api(env.handler, "/api/tasks", { key: MANAGER_A });
    expect(legacyListA.status).toBe(200);
    const legacyIds = (legacyListA.json.tasks as Array<{ task: { id: string } }>).map((row) => row.task.id);
    expect(legacyIds).toContain(bpA.task.id);
    expect(legacyIds).not.toContain(bpB.task.id);
    expect(
      await api(env.handler, `/api/tasks?factoryId=${FACTORY_B}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Scoped manager can read and control its own run subroutes.
    for (const suffix of ["", "/events", "/factory", "/diff", "/files", "/scores", "/subagents", "/children", "/mailbox"]) {
      const res = await api(env.handler, `/api/v1/runs/${runA.id}${suffix}`, { key: MANAGER_A });
      expect(res.status, suffix || "/detail").toBe(200);
    }
    expect(
      (
        await api(env.handler, `/api/v1/runs/${runA.id}/followups?sync=true`, {
          method: "POST",
          key: MANAGER_A,
          body: { content: "Manager follow-up" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(env.handler, `/api/v1/runs/${runA.id}/score`, {
          method: "POST",
          key: MANAGER_A,
          body: {},
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(env.handler, `/api/v1/runs/${queuedA.id}/cancel`, {
          method: "POST",
          key: MANAGER_A,
        })
      ).status,
    ).toBe(202);
    expect(
      await api(env.handler, `/api/v1/runs/${runA.id}/retry`, { method: "POST", key: MANAGER_A }),
    ).toMatchObject({ status: 400, json: { code: "RETRY_NOT_SUPPORTED" } });

    const child = await api(env.handler, `/api/v1/runs/${runA.id}/children`, {
      method: "POST",
      key: MANAGER_A,
      body: { prompt: "Child from manager" },
    });
    expect(child.status).toBe(202);
    expect(child.json.run.factoryId).toBe(FACTORY_A);
    expect(child.json.run.parentRunId).toBe(runA.id);
    expect(
      (await api(env.handler, `/api/v1/runs/${child.json.run.id}`, { key: MANAGER_A })).status,
    ).toBe(200);
    expect(
      await api(env.handler, `/api/v1/runs/${child.json.run.id}`, { key: MANAGER_B }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      (
        await api(env.handler, `/api/v1/runs/${runA.id}/mailbox`, {
          method: "POST",
          key: MANAGER_A,
          body: { toRunId: child.json.run.id, body: "Mailbox hello" },
        })
      ).status,
    ).toBe(201);

    // Starting runs requires a factory in scope; child runs inherit parent factory.
    const startedA = await api(env.handler, "/api/v1/runs?sync=true", {
      method: "POST",
      key: MANAGER_A,
      body: { prompt: "Manager starts A", harness: "mock", factoryId: FACTORY_A },
    });
    expect(startedA.status).toBe(201);
    expect(startedA.json.run.factoryId).toBe(FACTORY_A);
    expect(
      await api(env.handler, "/api/v1/runs", {
        method: "POST",
        key: MANAGER_A,
        body: { prompt: "Missing factory", harness: "mock" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, "/api/v1/runs", {
        method: "POST",
        key: MANAGER_A,
        body: { prompt: "Wrong factory", harness: "mock", factoryId: FACTORY_B },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const inheritedChild = await api(env.handler, "/api/v1/runs?sync=true", {
      method: "POST",
      key: MANAGER_A,
      body: { prompt: "Inherited child", harness: "mock", parentRunId: runA.id },
    });
    expect(inheritedChild.status).toBe(201);
    expect(inheritedChild.json.run.factoryId).toBe(FACTORY_A);
    expect(
      await api(env.handler, "/api/v1/runs", {
        method: "POST",
        key: MANAGER_A,
        body: { prompt: "Out of scope parent", harness: "mock", parentRunId: runB.id },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Blueprint aliases resolve factory ownership through BlueprintRun.factoryId.
    expect((await api(env.handler, `/api/v1/runs/${bpA.task.id}`, { key: MANAGER_A })).status).toBe(200);
    expect((await api(env.handler, `/api/tasks/${bpA.task.id}`, { key: MANAGER_A })).status).toBe(200);
    expect((await api(env.handler, `/api/tasks/${bpA.task.id}/sessions`, { key: MANAGER_A })).status).toBe(200);
    const bpFactory = await api(env.handler, `/api/tasks/${bpA.task.id}/factory`, { key: MANAGER_A });
    expect(bpFactory.status).toBe(200);
    expect(bpFactory.json.edit?.canEdit).toBe(false);
    expect(
      await api(env.handler, `/api/tasks/${bpA.task.id}/factory/pr`, {
        method: "POST",
        key: MANAGER_A,
        body: { edits: { "factory.yaml": "invalid" } },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/runs/${bpA.task.id}/factory/pr`, {
        method: "POST",
        key: MANAGER_A,
        body: { edits: { "factory.yaml": "invalid" } },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/tasks/${bpB.task.id}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/tasks/${bpB.task.id}/sessions`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/tasks/${bpB.task.id}/factory`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/tasks/${bpB.task.id}/cancel`, {
        method: "POST",
        key: MANAGER_A,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Legacy Blueprint Runs without factoryId resolve ownership through their linked board Task.
    const linkedTask = await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
      method: "POST",
      key: ADMIN,
      body: { title: "Legacy blueprint link target" },
    });
    expect(linkedTask.status).toBe(201);
    const nowIso = new Date().toISOString();
    await env.stateStore.saveSnapshot({
      id: "snap-legacy-linked",
      factoryName: env.factory.name,
      compiledIr: env.factory,
      createdAt: nowIso,
    });
    await env.stateStore.createBlueprintRun({
      id: "task-legacy-linked",
      snapshotId: "snap-legacy-linked",
      triggerSource: "api",
      triggerPayload: { _taskId: linkedTask.json.task.id },
      prompt: "Legacy linked blueprint",
      status: "failed",
      scopeStack: [{ scopePath: [], currentStage: "spec", scopeWorker: "task-worker" }],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    expect(
      (await api(env.handler, "/api/tasks/task-legacy-linked", { key: MANAGER_A })).status,
    ).toBe(200);
    expect(
      await api(env.handler, "/api/tasks/task-legacy-linked", { key: MANAGER_B }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/v1/runs/${bpB.task.id}/cancel`, {
        method: "POST",
        key: MANAGER_A,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Nested task run starts use the task's factory and enforce the role capability.
    const managerTask = await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
      method: "POST",
      key: MANAGER_A,
      body: { title: "Nested run task" },
    });
    expect(managerTask.status).toBe(201);
    const nestedRun = await api(
      env.handler,
      `/api/v1/factories/${FACTORY_A}/tasks/${managerTask.json.task.id}/runs?sync=true`,
      {
        method: "POST",
        key: MANAGER_A,
        body: { kind: "agent", prompt: "Nested task run", harness: "mock" },
      },
    );
    expect(nestedRun.status).toBe(202);
    expect(nestedRun.json.run.factoryId).toBe(FACTORY_A);
    expect(
      await api(
        env.handler,
        `/api/v1/factories/${FACTORY_A}/tasks/${managerTask.json.task.id}/runs`,
        {
          method: "POST",
          key: APPROVER_A,
          body: { kind: "agent", prompt: "Approver cannot start", harness: "mock" },
        },
      ),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(
        env.handler,
        `/api/v1/factories/${FACTORY_B}/tasks/${managerTask.json.task.id}/runs`,
        {
          method: "POST",
          key: MANAGER_A,
          body: { kind: "agent", prompt: "Cross scope", harness: "mock" },
        },
      ),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Legacy /api/tasks create requires an in-scope factory for scoped keys.
    expect(
      await api(env.handler, "/api/tasks", {
        method: "POST",
        key: MANAGER_A,
        body: { prompt: "Missing factory legacy" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, "/api/tasks", {
        method: "POST",
        key: MANAGER_A,
        body: { prompt: "Wrong factory legacy", factoryId: FACTORY_B },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const legacyStart = await api(env.handler, "/api/tasks", {
      method: "POST",
      key: MANAGER_A,
      body: { prompt: "Legacy manager blueprint", factoryId: FACTORY_A },
    });
    expect(legacyStart.status).toBe(201);
    expect(legacyStart.json.task.factoryId).toBe(FACTORY_A);

    // Out-of-scope direct run resources are consistently denied with FORBIDDEN_SCOPE.
    for (const suffix of ["", "/events", "/factory", "/diff", "/files", "/scores", "/subagents", "/children", "/mailbox"]) {
      const res = await api(env.handler, `/api/v1/runs/${runB.id}${suffix}`, { key: MANAGER_A });
      expect(res.status, suffix || "/detail").toBe(403);
      expect(res.json.code, suffix || "/detail").toBe("FORBIDDEN_SCOPE");
    }
    for (const [suffix, method, body] of [
      [`/followups`, "POST", { content: "nope" }],
      [`/cancel`, "POST", undefined],
      [`/retry`, "POST", undefined],
      [`/score`, "POST", {}],
      [`/children`, "POST", { prompt: "nope" }],
      [`/mailbox`, "POST", { toRunId: child.json.run.id, body: "nope" }],
    ] as const) {
      const res = await api(env.handler, `/api/v1/runs/${runB.id}${suffix}`, {
        method,
        key: MANAGER_A,
        ...(body !== undefined ? { body } : {}),
      });
      expect(res.status, `${method} ${suffix}`).toBe(403);
      expect(res.json.code, `${method} ${suffix}`).toBe("FORBIDDEN_SCOPE");
    }
    expect(
      await api(env.handler, `/api/v1/runs/${runB.id}/interrupt`, {
        method: "POST",
        key: MANAGER_A,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Approver is read-only on runs; viewer is read-only; both see only their scope.
    expect((await api(env.handler, `/api/v1/runs/${runA.id}`, { key: APPROVER_A })).status).toBe(200);
    for (const [suffix, method, body] of [
      [`/followups`, "POST", { content: "nope" }],
      [`/cancel`, "POST", undefined],
      [`/retry`, "POST", undefined],
      [`/score`, "POST", {}],
      [`/children`, "POST", { prompt: "nope" }],
    ] as const) {
      const res = await api(env.handler, `/api/v1/runs/${runA.id}${suffix}`, {
        method,
        key: APPROVER_A,
        ...(body !== undefined ? { body } : {}),
      });
      expect(res.status, `${method} ${suffix}`).toBe(403);
    }
    expect((await api(env.handler, `/api/v1/runs/${runA.id}`, { key: VIEWER_A })).status).toBe(200);
    expect(
      await api(env.handler, `/api/v1/runs/${runA.id}/cancel`, {
        method: "POST",
        key: VIEWER_A,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, `/api/v1/runs/${runB.id}`, { key: VIEWER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Global operator sees every factory's and standalone runs, and can start unscoped runs.
    const globalDetail = await api(env.handler, `/api/v1/runs/${runB.id}`, { key: OPERATOR });
    expect(globalDetail.status).toBe(200);
    const globalList = await api(env.handler, "/api/v1/runs?kind=all&limit=100", { key: OPERATOR });
    const globalIds = new Set((globalList.json.runs as Array<{ id: string }>).map((run) => run.id));
    expect(globalIds.has(runA.id)).toBe(true);
    expect(globalIds.has(runB.id)).toBe(true);
    const globalStart = await api(env.handler, "/api/v1/runs?sync=true", {
      method: "POST",
      key: OPERATOR,
      body: { prompt: "Global standalone run", harness: "mock" },
    });
    expect(globalStart).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
  });

  test("gate responses require owner, approver, or global operator/admin while questions allow managers+", async () => {
    const env = await buildServer();
    const bpA = await createBlueprintGate(env.handler, FACTORY_A);
    const bpB = await createBlueprintGate(env.handler, FACTORY_B);
    const runA = await createAgentRun(env.handler, FACTORY_A, "Question run A");
    const runB = await createAgentRun(env.handler, FACTORY_B, "Question run B");
    await publishGateQuestion(env.stateStore, FACTORY_A, "uq-a");
    await publishGateQuestion(env.stateStore, FACTORY_A, "uq-a2");
    await publishGateQuestion(env.stateStore, FACTORY_B, "uq-b");

    // Gate listings filter to allowed factories.
    const gatesViewerA = await api(env.handler, "/api/gates?all=true", { key: VIEWER_A });
    expect(gatesViewerA.status).toBe(200);
    const gateIdsA = (gatesViewerA.json.gates as Array<{ gate: { id: string } }>).map((row) => row.gate.id);
    expect(gateIdsA).toContain(bpA.gateId);
    expect(gateIdsA).not.toContain(bpB.gateId);
    const gatesOp = await api(env.handler, "/api/gates?all=true", { key: OPERATOR });
    const gateIdsOp = (gatesOp.json.gates as Array<{ gate: { id: string } }>).map((row) => row.gate.id);
    expect(gateIdsOp).toContain(bpA.gateId);
    expect(gateIdsOp).toContain(bpB.gateId);

    // Manager and viewer keys cannot answer human gates.
    const managerGate = await api(env.handler, `/api/gates/${bpA.gateId}/respond`, {
      method: "POST",
      key: MANAGER_A,
      body: { answer: "approved" },
    });
    expect(managerGate.status).toBe(403);
    expect(managerGate.json.code).toBe("GATE_APPROVAL_REQUIRES_HUMAN");
    expect(managerGate.json.error).toContain("approver");
    expect(managerGate.json.error).toContain("web app");
    const viewerGate = await api(env.handler, `/api/gates/${bpA.gateId}/respond`, {
      method: "POST",
      key: VIEWER_A,
      body: { answer: "approved" },
    });
    expect(viewerGate.status).toBe(403);
    expect(viewerGate.json.code).toBe("GATE_APPROVAL_REQUIRES_HUMAN");
    const globalViewerGate = await api(env.handler, `/api/gates/${bpA.gateId}/respond`, {
      method: "POST",
      key: VIEWER,
      body: { answer: "approved" },
    });
    expect(globalViewerGate.status).toBe(403);
    expect(globalViewerGate.json.code).toBe("GATE_APPROVAL_REQUIRES_HUMAN");
    const crossManagerGate = await api(env.handler, `/api/gates/${bpA.gateId}/respond`, {
      method: "POST",
      key: MANAGER_B,
      body: { answer: "approved" },
    });
    expect(crossManagerGate.status).toBe(403);
    expect(crossManagerGate.json.code).toBe("FORBIDDEN_SCOPE");

    // Approver, owner, and global operator/admin can answer their gates.
    const approverGate = await api(env.handler, `/api/gates/${bpA.gateId}/respond`, {
      method: "POST",
      key: APPROVER_A,
      body: { answer: "approved" },
    });
    expect(approverGate.status).toBe(200);
    expect(approverGate.json.gate.answeredBy).toBe("approver-a");

    const bpA2 = await createBlueprintGate(env.handler, FACTORY_A);
    const ownerGate = await api(env.handler, `/api/gates/${bpA2.gateId}/respond`, {
      method: "POST",
      key: OWNER_A,
      body: { answer: "approved" },
    });
    expect(ownerGate.status).toBe(200);
    expect(ownerGate.json.gate.answeredBy).toBe("owner-a");

    const operatorGate = await api(env.handler, `/api/gates/${bpB.gateId}/respond`, {
      method: "POST",
      key: OPERATOR,
      body: { answer: "approved" },
    });
    expect(operatorGate.status).toBe(200);
    expect(operatorGate.json.gate.answeredBy).toBe("g-operator");

    // Question listings filter to allowed factories and direct filters deny out of scope.
    const questionsA = await api(env.handler, "/api/questions?status=open", { key: MANAGER_A });
    expect(questionsA.status).toBe(200);
    expect((questionsA.json.questions as Array<{ id: string }>).map((q) => q.id).sort()).toEqual([
      "uq-a",
      "uq-a2",
    ]);
    const questionsB = await api(env.handler, "/api/questions?status=open", { key: MANAGER_B });
    expect((questionsB.json.questions as Array<{ id: string }>).map((q) => q.id)).toEqual(["uq-b"]);
    const questionsOp = await api(env.handler, "/api/questions?status=open", { key: OPERATOR });
    expect((questionsOp.json.questions as Array<{ id: string }>).map((q) => q.id).sort()).toEqual([
      "uq-a",
      "uq-a2",
      "uq-b",
    ]);
    expect(
      await api(env.handler, `/api/questions?factoryId=${FACTORY_B}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/questions?runId=${runB.id}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/questions?runId=${runA.id}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 200, json: { questions: [] } });

    const answerBody = { answers: { Release: "Yes (Recommended)" } };
    expect(
      await api(env.handler, "/api/questions/uq-a/answer", {
        method: "POST",
        key: APPROVER_A,
        body: answerBody,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, "/api/questions/uq-a/answer", {
        method: "POST",
        key: VIEWER_A,
        body: answerBody,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    expect(
      await api(env.handler, "/api/questions/uq-a/answer", {
        method: "POST",
        key: MANAGER_B,
        body: answerBody,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const managerAnswer = await api(env.handler, "/api/questions/uq-a/answer", {
      method: "POST",
      key: MANAGER_A,
      body: answerBody,
    });
    expect(managerAnswer.status).toBe(200);
    expect(managerAnswer.json.question.answeredBy).toBe("manager-a");
    const ownerAnswer = await api(env.handler, "/api/questions/uq-a2/answer", {
      method: "POST",
      key: OWNER_A,
      body: answerBody,
    });
    expect(ownerAnswer.status).toBe(200);
    expect(ownerAnswer.json.question.answeredBy).toBe("owner-a");
    expect(
      await api(env.handler, "/api/questions/uq-b/answer", {
        method: "POST",
        key: VIEWER,
        body: answerBody,
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_ROLE" } });
    const operatorAnswer = await api(env.handler, "/api/questions/uq-b/answer", {
      method: "POST",
      key: OPERATOR,
      body: answerBody,
    });
    expect(operatorAnswer.status).toBe(200);
    expect(operatorAnswer.json.question.answeredBy).toBe("g-operator");

    // Hosted coordinator tools never include gate answering.
    expect(COORDINATOR_TOOL_NAMES.has("answer_gate")).toBe(false);
  });

  test("SSE streams filter unscoped events, require factory read scope, and deny out-of-scope filters", async () => {
    const env = await buildServer();
    const runB = await createAgentRun(env.handler, FACTORY_B, "SSE run B");

    // Global event stream for a scoped viewer drops other factories and unscoped messages.
    const scopedStreamRes = await env.handler(
      new Request("http://127.0.0.1/api/events/stream?schema=2", {
        headers: { authorization: `Bearer ${VIEWER_A}` },
      }),
    );
    expect(scopedStreamRes.status).toBe(200);
    const scopedReader = scopedStreamRes.body!.getReader();
    const decoder = new TextDecoder();
    const connected = decoder.decode((await scopedReader.read()).value);
    expect(connected).toContain("event: connected");
    const ts = new Date().toISOString();
    env.eventBus.publish({
      type: "factory_updated",
      factoryId: FACTORY_A,
      payload: { id: FACTORY_A },
    });
    env.eventBus.publish({
      type: "factory_updated",
      factoryId: FACTORY_B,
      payload: { id: FACTORY_B },
    });
    env.eventBus.publish({
      type: "run_updated",
      runId: "run-unscoped",
      payload: { id: "run-unscoped" },
    });
    env.eventBus.publish({
      type: "task_updated",
      factoryId: FACTORY_A,
      payload: { id: "task-a" },
    });
    const chunk1 = decoder.decode((await scopedReader.read()).value);
    const chunk2 = decoder.decode((await scopedReader.read()).value);
    const combined = `${chunk1}${chunk2}`;
    expect(combined).toContain(`"factoryId":"${FACTORY_A}"`);
    expect(combined).toContain("task_updated");
    expect(combined).not.toContain(FACTORY_B);
    expect(combined).not.toContain("run-unscoped");
    await scopedReader.cancel();

    // Global stream receives scoped and unscoped events.
    const globalStreamRes = await env.handler(
      new Request("http://127.0.0.1/api/events/stream?schema=2", {
        headers: { authorization: `Bearer ${OPERATOR}` },
      }),
    );
    const globalReader = globalStreamRes.body!.getReader();
    expect(decoder.decode((await globalReader.read()).value)).toContain("event: connected");
    env.eventBus.publish({
      type: "run_updated",
      runId: "run-unscoped-global",
      payload: { id: "run-unscoped-global" },
    });
    env.eventBus.publish({
      type: "factory_updated",
      factoryId: FACTORY_B,
      payload: { id: FACTORY_B },
    });
    const globalChunk = decoder.decode((await globalReader.read()).value);
    expect(globalChunk).not.toContain("run-unscoped-global");
    expect(globalChunk).toContain(FACTORY_B);
    await globalReader.cancel();

    // Out-of-scope factory/run SSE filters return 403.
    expect(
      await api(env.handler, `/api/events/stream?factoryId=${FACTORY_B}`, { key: VIEWER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(
      await api(env.handler, `/api/events/stream?runId=${runB.id}`, { key: VIEWER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    // Factory and run streams enforce read scope.
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_A}/stream`, { key: MANAGER_B }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const factoryStreamRes = await env.handler(
      new Request(`http://127.0.0.1/api/v1/factories/${FACTORY_A}/stream?schema=2`, {
        headers: { authorization: `Bearer ${VIEWER_A}` },
      }),
    );
    expect(factoryStreamRes.status).toBe(200);
    const factoryReader = factoryStreamRes.body!.getReader();
    expect(decoder.decode((await factoryReader.read()).value)).toContain(FACTORY_A);
    await factoryReader.cancel();

    expect(
      await api(env.handler, `/api/v1/runs/${runB.id}/stream`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const runStreamRes = await env.handler(
      new Request(`http://127.0.0.1/api/v1/runs/${runB.id}/stream`, {
        headers: { authorization: `Bearer ${MANAGER_B}` },
      }),
    );
    expect(runStreamRes.status).toBe(200);
    const runReader = runStreamRes.body!.getReader();
    expect(decoder.decode((await runReader.read()).value)).toContain("event: connected");
    await runReader.cancel();
  });

  test("server-admin routes remain admin-only for scoped and global roles", async () => {
    const env = await buildServer();
    const nonAdmins = [OPERATOR, VIEWER, OWNER_A, MANAGER_A, APPROVER_A, VIEWER_A];

    for (const key of nonAdmins) {
      for (const call of [
        { path: "/api/v1/repo-secrets", method: "GET" },
        { path: "/api/v1/providers", method: "GET" },
        {
          path: "/api/v1/onboarding",
          method: "PUT",
          body: { status: "done", step: "done" },
        },
        {
          path: "/api/v1/factory/files",
          method: "PUT",
          body: { path: "factory.yaml", content: "invalid", validateOnly: true },
        },
        { path: "/api/v1/analytics/spend", method: "GET" },
      ] as const) {
        const res = await api(env.handler, call.path, {
          method: call.method,
          key,
          ...("body" in call ? { body: call.body } : {}),
        });
        expect(res.status, `${call.method} ${call.path} ${key}`).toBe(403);
        expect(res.json.code, `${call.method} ${call.path} ${key}`).toBe("FORBIDDEN_ROLE");
      }
    }

    // Admin reaches the handlers (some return 501/400 because optional stores are not configured).
    const adminSecrets = await api(env.handler, "/api/v1/repo-secrets", { key: ADMIN });
    expect(adminSecrets.status).toBe(501);
    const adminProviders = await api(env.handler, "/api/v1/providers", { key: ADMIN });
    expect(adminProviders.status).toBe(501);
    const adminOnboarding = await api(env.handler, "/api/v1/onboarding", {
      method: "PUT",
      key: ADMIN,
      body: { status: "done", step: "done" },
    });
    expect(adminOnboarding.status).toBe(501);
    const adminFile = await api(env.handler, "/api/v1/factory/files", {
      method: "PUT",
      key: ADMIN,
      body: { path: "factory.yaml", content: "invalid", validateOnly: true },
    });
    expect(adminFile.status).toBe(400);
    expect((await api(env.handler, "/api/v1/analytics/spend", { key: ADMIN })).status).toBe(200);

    // Server definition/read endpoints remain readable by every authenticated role.
    for (const key of [VIEWER, OWNER_A, MANAGER_A, APPROVER_A, VIEWER_A]) {
      expect((await api(env.handler, "/api/factory", { key })).status).toBe(200);
      expect((await api(env.handler, "/api/version", { key })).status).toBe(200);
    }
    expect((await api(env.handler, "/api/health")).status).toBe(200);
  });

  test("legacy HMAC run tokens keep working and issue factoryId claims", () => {
    const secret = "test-mcp-secret-factory-scope";
    const token = createRunScopedToken("coord-turn", secret, 3600, {
      workspaceId: FACTORY_A,
      role: "coordinator",
    });
    const claims = verifyRunScopedToken(token, secret);
    expect(claims).toMatchObject({ factoryId: FACTORY_A, role: "coordinator" });
    const raw = JSON.parse(
      Buffer.from(token.slice("sf_run_".length).split(".")[0]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(raw.factoryId).toBe(FACTORY_A);
    expect(raw.workspaceId).toBeUndefined();

    const legacyPayload = {
      runId: "run-legacy-worker",
      iat: Date.now(),
      exp: Math.floor(Date.now() / 1000) + 3600,
      workspaceId: FACTORY_A,
      role: "worker",
      allowedWritePaths: ["docs/legacy-report.md"],
    };
    const encoded = Buffer.from(JSON.stringify(legacyPayload), "utf8").toString("base64url");
    const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
    const verified = verifyRunScopedToken(`sf_run_${encoded}.${sig}`, secret);
    expect(verified).toMatchObject({
      runId: "run-legacy-worker",
      factoryId: FACTORY_A,
      role: "worker",
      allowedWritePaths: ["docs/legacy-report.md"],
    });
    expect(COORDINATOR_TOOL_NAMES.has("answer_gate")).toBe(false);
  });

  test("GET /api/gates supports status, factory, task and run filters with cursor pagination and scope checks", async () => {
    const env = await buildServer();
    const gateA = await createBlueprintGate(env.handler, FACTORY_A);
    const gateB = await createBlueprintGate(env.handler, FACTORY_B);
    const storedGateA = await env.stateStore.getGate(gateA.gateId);
    expect(storedGateA).toBeTruthy();

    const byFactory = await api(env.handler, `/api/gates?factoryId=${FACTORY_A}&status=open`, {
      key: OPERATOR,
    });
    expect(byFactory.status).toBe(200);
    expect((byFactory.json.gates as Array<{ gate: { id: string } }>).map((row) => row.gate.id)).toEqual([
      gateA.gateId,
    ]);

    const byTask = await api(env.handler, `/api/gates?taskId=${gateA.task.id}&status=open`, {
      key: OPERATOR,
    });
    expect(byTask.status).toBe(200);
    expect((byTask.json.gates as Array<{ gate: { id: string } }>).map((row) => row.gate.id)).toEqual([
      gateA.gateId,
    ]);

    const byRun = await api(env.handler, `/api/gates?runId=${storedGateA!.runId}&status=open`, {
      key: OPERATOR,
    });
    expect(byRun.status).toBe(200);
    expect((byRun.json.gates as Array<{ gate: { id: string } }>).map((row) => row.gate.id)).toEqual([
      gateA.gateId,
    ]);

    const answered = await api(env.handler, "/api/gates?status=answered", { key: OPERATOR });
    expect(answered.status).toBe(200);
    expect(answered.json.gates).toEqual([]);

    const page1 = await api(env.handler, "/api/gates?status=open&limit=1", { key: OPERATOR });
    expect(page1.status).toBe(200);
    expect(page1.json.gates).toHaveLength(1);
    expect(page1.json.nextCursor).toBeString();
    const page2 = await api(
      env.handler,
      `/api/gates?status=open&limit=1&cursor=${encodeURIComponent(page1.json.nextCursor)}`,
      { key: OPERATOR },
    );
    expect(page2.status).toBe(200);
    expect(page2.json.gates).toHaveLength(1);
    expect(page2.json.gates[0].gate.id).not.toBe(page1.json.gates[0].gate.id);
    expect(page2.json.nextCursor).toBeUndefined();

    expect((await api(env.handler, "/api/gates?status=bogus", { key: OPERATOR })).status).toBe(400);
    expect(
      await api(env.handler, `/api/gates?factoryId=${FACTORY_B}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    const scopedList = await api(env.handler, `/api/gates?taskId=${gateB.task.id}`, {
      key: MANAGER_A,
    });
    expect(scopedList).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
    expect(gateB.gateId).toBeTruthy();
  });

  test.skipIf(!POSTGRES_URL)("factory-scoped authorization works with PostgreSQL state store", async () => {
    const name = `factory_scope_${randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(POSTGRES_URL!);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const url = new URL(POSTGRES_URL!);
    url.pathname = `/${name}`;
    const store = await connectPgStateStore(url.toString());
    cleanups.push(async () => {
      await store.close();
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    });
    const env = await buildServer({ store });

    const scopedFactories = await api(env.handler, "/api/v1/factories", { key: MANAGER_A });
    expect(scopedFactories.status).toBe(200);
    expect(
      (scopedFactories.json.factories as Array<{ factory: { id: string } }>).map(
        (item) => item.factory.id,
      ),
    ).toEqual([FACTORY_A]);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    const task = await api(env.handler, `/api/v1/factories/${FACTORY_A}/tasks`, {
      method: "POST",
      key: MANAGER_A,
      body: { title: "PostgreSQL scoped task" },
    });
    expect(task.status).toBe(201);
    expect(
      await api(env.handler, `/api/v1/factories/${FACTORY_B}/tasks`, {
        method: "POST",
        key: MANAGER_A,
        body: { title: "Cross-factory PostgreSQL task" },
      }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });

    const gateA = await createBlueprintGate(env.handler, FACTORY_A);
    const managerGate = await api(env.handler, `/api/gates/${gateA.gateId}/respond`, {
      method: "POST",
      key: MANAGER_A,
      body: { answer: "approved" },
    });
    expect(managerGate).toMatchObject({
      status: 403,
      json: { code: "GATE_APPROVAL_REQUIRES_HUMAN" },
    });
    const approverGate = await api(env.handler, `/api/gates/${gateA.gateId}/respond`, {
      method: "POST",
      key: APPROVER_A,
      body: { answer: "approved" },
    });
    expect(approverGate.status).toBe(200);

    const runA = await createAgentRun(env.handler, FACTORY_A, "PostgreSQL run A");
    const runB = await createAgentRun(env.handler, FACTORY_B, "PostgreSQL run B");
    const list = await api(env.handler, "/api/v1/runs?kind=all&limit=100", { key: MANAGER_A });
    const ids = new Set((list.json.runs as Array<{ id: string }>).map((run) => run.id));
    expect(ids.has(runA.id)).toBe(true);
    expect(ids.has(runB.id)).toBe(false);
    expect(
      await api(env.handler, `/api/v1/runs/${runB.id}`, { key: MANAGER_A }),
    ).toMatchObject({ status: 403, json: { code: "FORBIDDEN_SCOPE" } });
  });
});
