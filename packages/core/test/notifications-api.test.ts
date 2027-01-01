import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type { StateStore } from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  NotificationSecretStore,
  WebhookEventDispatcher,
  type ControlPlaneAuthConfig,
  type RuntimeNotificationsConfig,
  type WebhookFetchLike,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => unknown> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const OWNER_A = "sk-notify-owner-a";
const MANAGER_A = "sk-notify-manager-a";
const APPROVER_A = "sk-notify-approver-a";
const VIEWER_A = "sk-notify-viewer-a";
const MANAGER_B = "sk-notify-manager-b";
const OWNER_MISSING = "sk-notify-owner-missing";

function authConfig(): ControlPlaneAuthConfig {
  return {
    enabled: true,
    sessionSecret: "notifications-api-test-secret",
    apiKeys: [
      { key: OWNER_A, user: "owner-a", role: "owner", factories: ["ws-notify-a"] },
      { key: MANAGER_A, user: "manager-a", role: "manager", factories: ["ws-notify-a"] },
      { key: APPROVER_A, user: "approver-a", role: "approver", factories: ["ws-notify-a"] },
      { key: VIEWER_A, user: "viewer-a", role: "viewer", factories: ["ws-notify-a"] },
      { key: MANAGER_B, user: "manager-b", role: "manager", factories: ["ws-notify-b"] },
      {
        key: OWNER_MISSING,
        user: "owner-missing",
        role: "owner",
        factories: ["ws-notify-a", "ws-missing"],
      },
    ],
  };
}

function publicResolver() {
  return Promise.resolve(["93.184.216.34"]);
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, timeoutMs = 1500): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

async function buildServer(opts: {
  notifications?: RuntimeNotificationsConfig;
  fetchImpl?: WebhookFetchLike;
  allowPrivateTargets?: boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-notify-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const now = "2026-12-31T00:00:00.000Z";
  for (const [id, name] of [
    ["ws-notify-a", "Notify A"],
    ["ws-notify-b", "Notify B"],
  ] as const) {
    await stateStore.createFactory({
      id,
      name,
      definitionMode: "auto",
      repos: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  }
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: {} });
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const eventBus = new ControlPlaneEventBus();
  const harnesses = { mock: new MockHarnessAdapter() };
  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
  });
  const secretStore = new NotificationSecretStore({
    dir: join(dir, "notification-secrets"),
    env: {},
  });
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const fetchImpl: WebhookFetchLike = opts.fetchImpl
    ? async (input, init) => {
        calls.push({ input, init });
        return opts.fetchImpl!(input, init);
      }
    : async (input, init) => {
        calls.push({ input, init });
        return new Response("ok", { status: 200 });
      };
  const notifications: RuntimeNotificationsConfig = {
    ...opts.notifications,
    secretsDir: join(dir, "notification-secrets"),
    allowPrivateTargets:
      opts.allowPrivateTargets ?? opts.notifications?.allowPrivateTargets ?? false,
  };
  const dispatcher = new WebhookEventDispatcher({
    stateStore,
    secretStore,
    allowPrivateTargets: notifications.allowPrivateTargets === true,
    fetchImpl,
    resolveHost: async () => publicResolver(),
  });
  const handler = createControlPlaneHandler({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    orchestrator,
    secretProvider,
    eventBus,
    auth: authConfig(),
    notifications,
    notificationSecretStore: secretStore,
    eventWebhookDispatcher: dispatcher,
  });
  const call = async (
    path: string,
    request: {
      method?: string;
      key?: string;
      body?: unknown;
    } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (request.key) headers.authorization = `Bearer ${request.key}`;
    let body: string | undefined;
    if (request.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(request.body);
    }
    const res = await handler(
      new Request(`http://127.0.0.1${path}`, {
        method: request.method ?? "GET",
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
    return { status: res.status, json, text };
  };
  return { dir, stateStore, secretStore, dispatcher, handler, call, calls, eventBus };
}

type Ctx = Awaited<ReturnType<typeof buildServer>>;

async function createT3(ctx: Ctx, key = OWNER_A) {
  return ctx.call("/api/v1/factories/ws-notify-a/notifications", {
    method: "POST",
    key,
    body: {
      kind: "t3code",
      name: "Coordinator T3",
      url: "https://hooks.example.com/t3",
    },
  });
}

describe("notifications REST API auth matrix", () => {
  test("unauthenticated requests get 401; owner/manager can mutate; approver/viewer are read-only", async () => {
    const ctx = await buildServer();
    expect(
      (await ctx.call("/api/v1/factories/ws-notify-a/notifications")).status,
    ).toBe(401);

    // viewer and approver can read
    for (const key of [VIEWER_A, APPROVER_A]) {
      const list = await ctx.call("/api/v1/factories/ws-notify-a/notifications", { key });
      expect(list.status).toBe(200);
      expect(list.json.subscriptions).toEqual([]);
    }

    // viewer and approver cannot mutate
    for (const key of [VIEWER_A, APPROVER_A]) {
      const res = await createT3(ctx, key);
      expect(res.status).toBe(403);
      expect(res.json.code).toBe("FORBIDDEN_ROLE");
    }

    // manager and owner can create
    const createdByManager = await createT3(ctx, MANAGER_A);
    expect(createdByManager.status).toBe(201);
    const createdByOwner = await createT3(ctx, OWNER_A);
    expect(createdByOwner.status).toBe(201);

    // cross-factory key is denied with FORBIDDEN_SCOPE
    const cross = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      method: "POST",
      key: MANAGER_B,
      body: { kind: "generic", name: "Cross", url: "https://hooks.example.com/cross" },
    });
    expect(cross.status).toBe(403);
    expect(cross.json.code).toBe("FORBIDDEN_SCOPE");

    const listB = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      key: MANAGER_B,
    });
    expect(listB.status).toBe(403);
    expect(listB.json.code).toBe("FORBIDDEN_SCOPE");

    // missing factory returns 404 once authorized
    const missing = await ctx.call("/api/v1/factories/ws-missing/notifications", {
      key: OWNER_MISSING,
    });
    expect(missing.status).toBe(404);
  });

  test("viewer/approver cannot patch, delete, test, or replay deliveries", async () => {
    const ctx = await buildServer();
    const created = await createT3(ctx);
    const sid = created.json.subscription.id as string;
    const listed = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      key: VIEWER_A,
    });
    const deliveryId = (
      await ctx.dispatcher.sendTest(sid)
    ).id;
    for (const key of [VIEWER_A, APPROVER_A]) {
      const patch = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sid}`, {
        method: "PATCH",
        key,
        body: { name: "Nope" },
      });
      expect(patch.status).toBe(403);
      expect(patch.json.code).toBe("FORBIDDEN_ROLE");

      const del = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sid}`, {
        method: "DELETE",
        key,
      });
      expect(del.status).toBe(403);

      const test = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sid}/test`, {
        method: "POST",
        key,
      });
      expect(test.status).toBe(403);

      const replay = await ctx.call(
        `/api/v1/notifications/deliveries/${encodeURIComponent(deliveryId)}/replay`,
        { method: "POST", key },
      );
      expect(replay.status).toBe(403);
    }
    const deliveries = await ctx.call(
      `/api/v1/factories/ws-notify-a/notifications/${sid}/deliveries`,
      { key: VIEWER_A },
    );
    expect(deliveries.status).toBe(200);
    expect(deliveries.json.deliveries).toHaveLength(1);
    // Sanity: list route returned the created subscription.
    expect(listed.json.subscriptions).toHaveLength(1);
  });
});

describe("notifications CRUD, secrets, validation, and test/replay", () => {
  test("create returns a generated secret once; list never leaks it; rotation returns a new one", async () => {
    const ctx = await buildServer();
    const created = await createT3(ctx);
    expect(created.status).toBe(201);
    const sub = created.json.subscription;
    expect(sub.kind).toBe("t3code");
    expect(sub.format).toBe("t3code");
    expect(sub.hasSecret).toBe(true);
    expect(sub.secretLast4).toBe(created.json.secret.slice(-4));
    expect(sub.events).toEqual([
      "run_updated",
      "gate_opened",
      "question_opened",
      "task_updated",
    ]);
    expect(created.json.secret).toMatch(/^whsec_/);
    expect(created.text).not.toContain("secretCiphertext");
    // Stored ciphertext is not plaintext.
    const stored = await ctx.stateStore.getNotificationSubscription(sub.id);
    expect(stored?.secretCiphertext).toBeTruthy();
    expect(stored?.secretCiphertext).not.toBe(created.json.secret);

    const list = await ctx.call("/api/v1/factories/ws-notify-a/notifications", { key: VIEWER_A });
    expect(list.status).toBe(200);
    expect(list.json.subscriptions).toHaveLength(1);
    expect(list.json.subscriptions[0].secret).toBeUndefined();
    expect(list.json.subscriptions[0].secretCiphertext).toBeUndefined();
    expect(list.json.subscriptions[0].hasSecret).toBe(true);
    expect(list.text).not.toContain(created.json.secret);

    const rotated = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sub.id}`, {
      method: "PATCH",
      key: MANAGER_A,
      body: { rotateSecret: true, name: "Renamed", events: ["gate_opened"], enabled: false },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.subscription.name).toBe("Renamed");
    expect(rotated.json.subscription.events).toEqual(["gate_opened"]);
    expect(rotated.json.subscription.enabled).toBe(false);
    expect(rotated.json.secret).toMatch(/^whsec_/);
    expect(rotated.json.secret).not.toBe(created.json.secret);
  });

  test("teams destination has no signing secret and URL is redacted in API responses", async () => {
    const ctx = await buildServer();
    const res = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      method: "POST",
      key: OWNER_A,
      body: {
        kind: "teams",
        name: "Teams channel",
        url: "https://teams.example.com/webhook/abc?secret=do-not-leak",
        events: ["gate_opened", "run_updated"],
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.secret).toBeUndefined();
    expect(res.json.subscription.hasSecret).toBe(false);
    expect(res.json.subscription.format).toBe("teams");
    expect(res.json.subscription.url).toBe("https://teams.example.com/webhook/abc?[REDACTED]");
    expect(res.text).not.toContain("do-not-leak");

    const list = await ctx.call("/api/v1/factories/ws-notify-a/notifications", { key: OWNER_A });
    expect(list.text).not.toContain("do-not-leak");
  });

  test("validates kind, events, URL SSRF policy, userinfo, http and secret", async () => {
    const ctx = await buildServer();
    const base = "/api/v1/factories/ws-notify-a/notifications";
    const invalidKind = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "slack", name: "x", url: "https://hooks.example.com/x" },
    });
    expect(invalidKind.status).toBe(400);
    expect(invalidKind.json.code).toBe("INVALID_NOTIFICATION_KIND");

    const invalidEvents = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "x", url: "https://hooks.example.com/x", events: ["nope"] },
    });
    expect(invalidEvents.status).toBe(400);

    const blockedLoopback = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "x", url: "https://127.0.0.1/hook" },
    });
    expect(blockedLoopback.status).toBe(400);
    expect(blockedLoopback.json.code).toBe("UNSAFE_WEBHOOK_URL");

    const blockedHttp = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "x", url: "http://hooks.example.com/hook" },
    });
    expect(blockedHttp.status).toBe(400);

    const blockedUserinfo = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "x", url: "https://u:p@hooks.example.com/hook" },
    });
    expect(blockedUserinfo.status).toBe(400);

    const shortSecret = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: {
        kind: "generic",
        name: "x",
        url: "https://hooks.example.com/x",
        secret: "short",
      },
    });
    expect(shortSecret.status).toBe(400);
    expect(shortSecret.json.code).toBe("INVALID_NOTIFICATION_SECRET");

    const wildcard = await ctx.call(base, {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "All", url: "https://hooks.example.com/x", events: ["*"] },
    });
    expect(wildcard.status).toBe(201);
    expect(wildcard.json.subscription.events).toEqual(["*"]);
  });

  test("private targets and http are allowed only with allowPrivateTargets opt-in", async () => {
    const ctx = await buildServer({ allowPrivateTargets: true });
    const res = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      method: "POST",
      key: OWNER_A,
      body: { kind: "generic", name: "Local", url: "http://127.0.0.1:8765/hook" },
    });
    expect(res.status).toBe(201);
  });

  test("test send delivers immediately; delivery log redacts errors; replay resets failed deliveries", async () => {
    let fail = false;
    const ctx = await buildServer({
      fetchImpl: async () => {
        if (fail) {
          return new Response("upstream error with whsec_leak and https://hooks.example.com/x?q=secret", {
            status: 500,
          });
        }
        return new Response("ok", { status: 200 });
      },
    });
    const created = await createT3(ctx);
    const sid = created.json.subscription.id as string;
    const secret = created.json.secret as string;

    const testRes = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sid}/test`, {
      method: "POST",
      key: OWNER_A,
    });
    expect(testRes.status).toBe(200);
    expect(testRes.json.delivery.eventType).toBe("notification.test");
    expect(testRes.json.delivery.status).toBe("delivered");
    expect(testRes.json.delivery.httpStatus).toBe(200);
    expect(ctx.calls).toHaveLength(1);
    const headers = ctx.calls[0]!.init?.headers as Record<string, string>;
    expect(headers["x-deepfactory-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Make a delivery fail at the worker level.
    fail = true;
    const ev = await ctx.stateStore.enqueueNotificationDelivery({
      id: "ndlv_manual_fail",
      subscriptionId: sid,
      factoryId: "ws-notify-a",
      eventId: "evt_manual_fail",
      eventType: "run_updated",
      payloadJson: JSON.stringify({ id: "evt_manual_fail", type: "run_updated", data: {} }),
      status: "pending",
      attempt: 0,
      createdAt: new Date().toISOString(),
    });
    await ctx.dispatcher.deliverDue();
    const failed = (await ctx.stateStore.getNotificationDelivery(ev.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toContain(secret);
    expect(failed.error).not.toContain("q=secret");

    const log = await ctx.call(
      `/api/v1/factories/ws-notify-a/notifications/${sid}/deliveries?limit=10`,
      { key: VIEWER_A },
    );
    expect(log.status).toBe(200);
    expect(log.json.deliveries.length).toBeGreaterThanOrEqual(2);
    expect(log.text).not.toContain(secret);
    expect(log.text).not.toContain("q=secret");

    const replay = await ctx.call(`/api/v1/notifications/deliveries/${ev.id}/replay`, {
      method: "POST",
      key: OWNER_A,
    });
    expect(replay.status).toBe(200);
    expect(replay.json.delivery.status).toBe("pending");
    expect(replay.json.delivery.attempt).toBe(0);

    const replayMissing = await ctx.call(`/api/v1/notifications/deliveries/ndlv_missing/replay`, {
      method: "POST",
      key: OWNER_A,
    });
    expect(replayMissing.status).toBe(404);
  });

  test("delete removes the subscription and its deliveries", async () => {
    const ctx = await buildServer();
    const created = await createT3(ctx);
    const sid = created.json.subscription.id as string;
    await ctx.dispatcher.sendTest(sid);
    const del = await ctx.call(`/api/v1/factories/ws-notify-a/notifications/${sid}`, {
      method: "DELETE",
      key: OWNER_A,
    });
    expect(del.status).toBe(200);
    expect(del.json.ok).toBe(true);
    const list = await ctx.call("/api/v1/factories/ws-notify-a/notifications", { key: OWNER_A });
    expect(list.json.subscriptions).toHaveLength(0);
  });
});

describe("event capture and feature flag", () => {
  test("captures canonical events for matching subscriptions and filters unchanged run status ticks", async () => {
    const ctx = await buildServer();
    const created = await ctx.call("/api/v1/factories/ws-notify-a/notifications", {
      method: "POST",
      key: OWNER_A,
      body: {
        kind: "generic",
        name: "Runs",
        url: "https://hooks.example.com/runs",
        events: ["run_updated", "gate_opened"],
      },
    });
    const sid = created.json.subscription.id as string;

    ctx.eventBus.publish({
      type: "run_updated",
      runId: "run-1",
      factoryId: "ws-notify-a",
      payload: {
        id: "run-1",
        factoryId: "ws-notify-a",
        status: "queued",
        title: "Build",
        scopePath: [],
        workerName: "foreman",
        harnessType: "mock",
        startedAt: "2026-12-31T00:00:00.000Z",
      },
    });
    // Unchanged queued tick: no enqueue (first queued also not a transition).
    await new Promise((r) => setTimeout(r, 20));
    expect((await ctx.stateStore.listNotificationDeliveries(sid)).length).toBe(0);

    ctx.eventBus.publish({
      type: "run_updated",
      runId: "run-1",
      factoryId: "ws-notify-a",
      payload: {
        id: "run-1",
        factoryId: "ws-notify-a",
        status: "running",
        title: "Build",
        scopePath: [],
        workerName: "foreman",
        harnessType: "mock",
        startedAt: "2026-12-31T00:00:00.000Z",
      },
    });
    const first = await waitFor(async () => {
      const rows = await ctx.stateStore.listNotificationDeliveries(sid);
      return rows.length === 1 ? rows[0] : null;
    });
    expect(first.eventType).toBe("run_updated");
    expect(JSON.parse(first.payloadJson)).toMatchObject({
      type: "run_updated",
      factoryId: "ws-notify-a",
      data: { runId: "run-1", status: "running", title: "Build" },
    });

    // Same status again — no new delivery.
    ctx.eventBus.publish({
      type: "run_updated",
      runId: "run-1",
      factoryId: "ws-notify-a",
      payload: { id: "run-1", factoryId: "ws-notify-a", status: "running", title: "Build" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((await ctx.stateStore.listNotificationDeliveries(sid)).length).toBe(1);

    // Status transition to succeeded — one more.
    ctx.eventBus.publish({
      type: "run_updated",
      runId: "run-1",
      factoryId: "ws-notify-a",
      payload: { id: "run-1", factoryId: "ws-notify-a", status: "succeeded", title: "Build" },
    });
    await waitFor(async () => {
      const rows = await ctx.stateStore.listNotificationDeliveries(sid);
      return rows.length === 2;
    });

    // A non-matching event type is ignored.
    ctx.eventBus.publish({
      type: "task_updated",
      factoryId: "ws-notify-a",
      payload: { id: "task-1", taskKey: "DF-1", title: "T", status: "done" },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect((await ctx.stateStore.listNotificationDeliveries(sid)).length).toBe(2);

    // gate_opened captures.
    ctx.eventBus.publish({
      type: "gate_opened",
      blueprintRunId: "task-1",
      factoryId: "ws-notify-a",
      payload: {
        id: "gate-1",
        blueprintRunId: "task-1",
        runId: "run-1",
        stageName: "triage",
        gateName: "Approve",
        prompt: "Please review",
        expectedOutputs: "ok",
        status: "open",
        createdAt: "2026-12-31T00:00:00.000Z",
      },
    });
    const gate = await waitFor(async () => {
      const rows = await ctx.stateStore.listNotificationDeliveries(sid);
      return rows.length === 3 ? rows[0] : null;
    });
    expect(gate.eventType).toBe("gate_opened");
    expect(JSON.parse(gate.payloadJson).data).toMatchObject({
      gateId: "gate-1",
      gateName: "Approve",
      question: "Please review",
    });
  });

  test("features.notifications is exposed and can be disabled via runtime.yaml notifications.enabled=false", async () => {
    const enabled = await buildServer();
    const v1 = await enabled.call("/api/version", { key: VIEWER_A });
    expect(v1.status).toBe(200);
    expect(v1.json.features).toContain("notifications");

    const disabled = await buildServer({ notifications: { enabled: false } });
    const v2 = await disabled.call("/api/version", { key: VIEWER_A });
    expect(v2.status).toBe(200);
    expect(v2.json.features).not.toContain("notifications");
    const res = await disabled.call("/api/v1/factories/ws-notify-a/notifications", {
      key: OWNER_A,
    });
    expect(res.status).toBe(404);
    expect(res.json.code).toBe("NOTIFICATIONS_DISABLED");
  });
});
