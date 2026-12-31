import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  GateRecord,
  RunRecord,
  BlueprintRunRecord,
  FactoryMessageRecord,
  FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  parseRuntimeYaml,
  PgEventBusBridge,
  REDACTED_PLACEHOLDER,
  type ControlPlaneAuthConfig,
  type LiveStreamMessage,
  type PgNotifyTransport,
  type FactorySummaryItem,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTestServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  enableCoordinator?: boolean;
  secrets?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-workspace-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  if (opts?.auth?.enabled !== false) {
    seedTestAccounts(stateStore, [
      { name: "vera", role: "viewer", key: "viewer-key-secret-1234" },
      { name: "oliver", role: "member", key: "operator-key-secret-5678" },
      { name: "oliver", role: "member", key: "df_pat_operator_key_very_secret_42" },
    ]);
  }
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const secretProvider = new EnvSecretProvider({ env: opts?.secrets ?? {} });
  const eventBus = new ControlPlaneEventBus();

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider: new LocalSandboxProvider(),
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
    eventBus,
    auth: opts?.auth,
    enableCoordinator: opts?.enableCoordinator,
  });

  return { dir, factory: compiled.factory, stateStore, eventBus, handler };
}

async function readSseChunk(
  reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
): Promise<string> {
  const { value, done } = await reader.read();
  if (done || !value) return "";
  return new TextDecoder().decode(value);
}

describe("Foreman Workspaces REST & SSE API (/api/v1/workspaces)", () => {
  test("exposes 'foreman' in /api/version by default and hides it when coordinator is disabled", async () => {
    const enabled = createTestServer();
    const versionOn = await enabled.handler(new Request("http://127.0.0.1/api/version"));
    expect(versionOn.status).toBe(200);
    const bodyOn = (await versionOn.json()) as { features: string[] };
    expect(bodyOn.features).toContain("foreman");

    const disabled = createTestServer({ enableCoordinator: false });
    const versionOff = await disabled.handler(new Request("http://127.0.0.1/api/version"));
    expect(versionOff.status).toBe(200);
    const bodyOff = (await versionOff.json()) as { features: string[] };
    expect(bodyOff.features).not.toContain("foreman");

    const listOff = await disabled.handler(new Request("http://127.0.0.1/api/v1/workspaces"));
    expect(listOff.status).toBe(404);
  });

  test("parseRuntimeYaml parses coordinator.enabled opt-out and env interpolation", () => {
    const baseYaml = `
state: { provider: sqlite }
artifacts: { provider: local-fs }
secrets: { provider: env }
sandbox: { provider: local }
`;
    const defaultProfile = parseRuntimeYaml(baseYaml);
    expect(defaultProfile.coordinator).toBeUndefined();

    const optOut = parseRuntimeYaml(
      `${baseYaml}\ncoordinator:\n  enabled: \${ENABLE_COORDINATOR:-false}\n`,
      { env: {} },
    );
    expect(optOut.coordinator?.enabled).toBe(false);

    const optIn = parseRuntimeYaml(
      `${baseYaml}\ncoordinator:\n  enabled: \${ENABLE_COORDINATOR:-false}\n`,
      { env: { ENABLE_COORDINATOR: "true" } },
    );
    expect(optIn.coordinator?.enabled).toBe(true);
  });

  test("supports workspace CRUD with 0..N repos, optimistic version 409, messages, attach, and summary counts", async () => {
    const { stateStore, handler, factory } = createTestServer();
    const now = new Date().toISOString();

    // Validation errors
    const missingName = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "   " }),
      }),
    );
    expect(missingName.status).toBe(400);

    const badRepos = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Bad", repos: [{ codeForge: "svn", owner: "a", name: "b" }] }),
      }),
    );
    expect(badRepos.status).toBe(400);

    // Create 0-repo workspace
    const createZeroRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Architecture RFCs", goal: "Draft RFCs" }),
      }),
    );
    expect(createZeroRes.status).toBe(201);
    const { workspace: wsZero } = (await createZeroRes.json()) as { workspace: FactoryRecord };
    expect(wsZero.repos).toEqual([]);
    expect(wsZero.version).toBe(0);
    expect((wsZero as unknown as { factoryChoice: string }).factoryChoice).toBe("auto");

    // Create multi-repo workspace
    const createMultiRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Billing Overhaul",
          goal: "Ship v2 billing",
          instructions: "Keep PRs atomic",
          definitionMode: "server",
          repos: [
            { codeForge: "github", owner: "acme", name: "api", baseBranch: "main" },
            { codeForge: "github", owner: "acme", name: "web", baseBranch: "main" },
          ],
        }),
      }),
    );
    expect(createMultiRes.status).toBe(201);
    const { workspace: wsMulti } = (await createMultiRes.json()) as { workspace: FactoryRecord };
    expect(wsMulti.repos).toHaveLength(2);
    expect((wsMulti as unknown as { factoryChoice: string }).factoryChoice).toBe("server");

    // PATCH with matching expectedVersion succeeds; stale expectedVersion returns 409
    const patchOk = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsMulti.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Billing Overhaul v2",
          expectedVersion: 0,
        }),
      }),
    );
    expect(patchOk.status).toBe(200);
    const patched = (await patchOk.json()) as { workspace: FactoryRecord };
    expect(patched.workspace.version).toBe(1);
    expect(patched.workspace.name).toBe("Billing Overhaul v2");

    const patchConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsMulti.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Stale edit", expectedVersion: 0 }),
      }),
    );
    expect(patchConflict.status).toBe(409);
    const conflictBody = (await patchConflict.json()) as {
      code: string;
      currentVersion: number;
      workspace: FactoryRecord;
    };
    expect(conflictBody.code).toBe("WORKSPACE_VERSION_CONFLICT");
    expect(conflictBody.currentVersion).toBe(1);
    expect(conflictBody.workspace.name).toBe("Billing Overhaul v2");

    // Post messages -> appends workspace_messages and enqueues immediate user_message wake event
    const postMsg = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsMulti.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Kick off the API migration", author: "chris" }),
      }),
    );
    expect(postMsg.status).toBe(202);
    const msgBody = (await postMsg.json()) as {
      message: FactoryMessageRecord;
      event: { id: string; kind: string; status: string };
    };
    expect(msgBody.message.seq).toBe(1);
    expect(msgBody.message.role).toBe("user");
    expect(msgBody.event.kind).toBe("user_message");
    expect(msgBody.event.status).toBe("pending");

    const queuedEvents = await stateStore.listCoordinatorEvents(wsMulti.id, { status: "pending" });
    expect(queuedEvents).toHaveLength(1);
    expect(queuedEvents[0]?.payload).toMatchObject({
      messageId: msgBody.message.id,
      seq: 1,
      author: "chris",
    });

    // Attach an existing standalone run and a Blueprint task with an open gate
    await stateStore.saveSnapshot({
      id: "snap-1",
      factoryName: factory.name,
      compiledIr: factory,
      createdAt: now,
    });
    await stateStore.createRun({
      id: "run-1",
      scopePath: [],
      workerName: "implementer",
      harnessType: "mock",
      status: "running",
      startedAt: now,
    });
    await stateStore.createBlueprintRun({
      id: "task-1",
      snapshotId: "snap-1",
      triggerSource: "api",
      prompt: "Add billing ledger",
      status: "waiting_on_gate",
      scopeStack: [{ scopePath: [], currentStage: "spec", scopeWorker: "task-worker" }],
      createdAt: now,
      updatedAt: now,
    });
    await stateStore.createRun({
      id: "run-stage-1",
      blueprintRunId: "task-1",
      scopePath: [],
      stageName: "spec",
      workerName: "task-worker",
      harnessType: "mock",
      status: "paused_on_gate",
      startedAt: now,
    });
    await stateStore.createGate({
      id: "gate-1",
      blueprintRunId: "task-1",
      runId: "run-stage-1",
      stageName: "spec",
      gateName: "schema_signoff",
      prompt: "Approve schema?",
      expectedOutputs: "approved",
      status: "open",
      createdAt: now,
    });

    const attachRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsMulti.id}/attach`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "run-1", blueprintRunId: "task-1" }),
      }),
    );
    expect(attachRes.status).toBe(200);
    const attached = (await attachRes.json()) as { run: RunRecord; task: BlueprintRunRecord };
    expect((attached.run as unknown as { workspaceId: string }).workspaceId).toBe(wsMulti.id);
    expect((attached.task as unknown as { workspaceId: string }).workspaceId).toBe(wsMulti.id);

    // List workspaces shows accurate summary counts
    const listRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces?status=active&limit=50"),
    );
    expect(listRes.status).toBe(200);
    const { workspaces } = (await listRes.json()) as {
      workspaces: Array<{
        workspace: FactoryRecord;
        activeRunsCount: number;
        activeTasksCount: number;
        openGatesCount: number;
      }>;
    };
    const multiSummary = workspaces.find((w) => w.workspace.id === wsMulti.id)!;
    expect(multiSummary.activeRunsCount).toBe(1);
    expect(multiSummary.activeTasksCount).toBe(1);
    expect(multiSummary.openGatesCount).toBe(1);

    // Workspace detail returns bounded messages, runs, tasks, and open gates
    const detailRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsMulti.id}?limit=50`),
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      workspace: FactoryRecord;
      messages: FactoryMessageRecord[];
      runs: RunRecord[];
      tasks: BlueprintRunRecord[];
      gates: GateRecord[];
    };
    expect(detail.messages).toHaveLength(1);
    expect(detail.runs.map((r) => r.id)).toEqual(["run-1"]);
    expect(detail.tasks.map((t) => t.id)).toEqual(["task-1"]);
    expect(detail.gates.map((g) => g.id)).toEqual(["gate-1"]);

    // Archiving a workspace blocks new messages with 409
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsZero.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "archived", expectedVersion: 0 }),
      }),
    );
    const postArchived = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsZero.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Should fail" }),
      }),
    );
    expect(postArchived.status).toBe(409);
  });

  test("enforces RBAC (viewer read-only 403 on writes, operator/admin write) and CSRF policy", async () => {
    const auth: ControlPlaneAuthConfig = { enabled: true };
    const { handler, stateStore } = createTestServer({ auth });

    // Unauthenticated -> 401
    expect((await handler(new Request("http://127.0.0.1/api/v1/workspaces"))).status).toBe(401);

    // Viewer can read, cannot create
    expect(
      (
        await handler(
          new Request("http://127.0.0.1/api/v1/workspaces", {
            headers: { authorization: "Bearer viewer-key-secret-1234" },
          }),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await handler(
          new Request("http://127.0.0.1/api/v1/workspaces", {
            method: "POST",
            headers: {
              authorization: "Bearer viewer-key-secret-1234",
              "content-type": "application/json",
            },
            body: JSON.stringify({ name: "Forbidden" }),
          }),
        )
      ).status,
    ).toBe(403);

    // Cross-site write -> 403 even for operator
    expect(
      (
        await handler(
          new Request("http://127.0.0.1/api/v1/workspaces", {
            method: "POST",
            headers: {
              authorization: "Bearer operator-key-secret-5678",
              "content-type": "application/json",
              "sec-fetch-site": "cross-site",
            },
            body: JSON.stringify({ name: "CSRF" }),
          }),
        )
      ).status,
    ).toBe(403);

    // Operator creates workspace
    const created = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: {
          authorization: "Bearer operator-key-secret-5678",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Ops Workspace" }),
      }),
    );
    expect(created.status).toBe(201);
    const { workspace } = (await created.json()) as { workspace: FactoryRecord };
    const vera = await stateStore.auth!.getUserByEmail("vera@example.com");
    await stateStore.tenancy!.upsertFactoryMember(workspace.id, vera!.id, "viewer");

    // Viewer cannot PATCH, post message, or attach
    for (const req of [
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}`, {
        method: "PATCH",
        headers: {
          authorization: "Bearer viewer-key-secret-1234",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Nope" }),
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/messages`, {
        method: "POST",
        headers: {
          authorization: "Bearer viewer-key-secret-1234",
          "content-type": "application/json",
        },
        body: JSON.stringify({ content: "Nope" }),
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/attach`, {
        method: "POST",
        headers: {
          authorization: "Bearer viewer-key-secret-1234",
          "content-type": "application/json",
        },
        body: JSON.stringify({ runId: "r1" }),
      }),
    ]) {
      expect((await handler(req)).status).toBe(403);
    }

    // Viewer CAN read detail
    expect(
      (
        await handler(
          new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}`, {
            headers: { authorization: "Bearer viewer-key-secret-1234" },
          }),
        )
      ).status,
    ).toBe(200);
  });

  test("redacts provider secrets and API keys from persisted workspace fields, messages, events, and SSE", async () => {
    const providerSecret = "sk-ant-super-secret-value-9999";
    const apiKeySecret = "df_pat_operator_key_very_secret_42";
    const { stateStore, eventBus, handler } = createTestServer({
      secrets: { ANTHROPIC_API_KEY: providerSecret },
      auth: { enabled: true },
    });

    const sseReceived: LiveStreamMessage[] = [];
    eventBus.subscribe((m) => sseReceived.push(m));

    const createRes = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeySecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Secure Workspace",
          goal: `Use ${providerSecret} carefully`,
          instructions: `Never expose ${apiKeySecret}`,
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { workspace } = (await createRes.json()) as { workspace: FactoryRecord };
    expect(workspace.goal).toBe(`Use ${REDACTED_PLACEHOLDER} carefully`);
    expect(workspace.instructions).toBe(`Never expose ${REDACTED_PLACEHOLDER}`);

    const msgRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${workspace.id}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeySecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          content: `Debug with token ${providerSecret} and key ${apiKeySecret}`,
        }),
      }),
    );
    expect(msgRes.status).toBe(202);
    const { message } = (await msgRes.json()) as { message: FactoryMessageRecord };
    expect(message.content).not.toContain(providerSecret);
    expect(message.content).not.toContain(apiKeySecret);
    expect(message.content).toContain(REDACTED_PLACEHOLDER);

    const persistedEvents = await stateStore.listCoordinatorEvents(workspace.id);
    expect(JSON.stringify(persistedEvents)).not.toContain(providerSecret);
    expect(JSON.stringify(persistedEvents)).not.toContain(apiKeySecret);

    const sseSerialized = JSON.stringify(sseReceived);
    expect(sseSerialized).not.toContain(providerSecret);
    expect(sseSerialized).not.toContain(apiKeySecret);
  });

  test("delivers workspace-scoped SSE backlog + live events and bridges across PgEventBusBridge", async () => {
    const { handler } = createTestServer();

    const createA = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "WS A" }),
      }),
    );
    const wsA = ((await createA.json()) as { workspace: FactoryRecord }).workspace;

    const createB = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "WS B" }),
      }),
    );
    const wsB = ((await createB.json()) as { workspace: FactoryRecord }).workspace;

    // Seed message 1 before opening stream
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "First message" }),
      }),
    );

    const streamRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/stream`),
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const reader = streamRes.body!.getReader();

    // Connected frame + replayed message 1
    let collected = "";
    while (!collected.includes("First message")) {
      collected += await readSseChunk(reader);
    }
    expect(collected).toContain("event: connected");
    expect(collected).toContain("event: workspace_message_updated");

    // Message on WS B must not leak into WS A's stream; live message on WS A arrives
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsB.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Other workspace secret" }),
      }),
    );
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Live second message" }),
      }),
    );

    let liveChunk = "";
    while (!liveChunk.includes("Live second message")) {
      liveChunk += await readSseChunk(reader);
    }
    expect(liveChunk).not.toContain("Other workspace secret");
    await reader.cancel();

    // Global /api/events/stream?factoryId=... filters to WS A only
    const globalRes = await handler(
      new Request(`http://127.0.0.1/api/events/stream?factoryId=${wsA.id}`),
    );
    const globalReader = globalRes.body!.getReader();
    const connFrame = await readSseChunk(globalReader);
    expect(connFrame).toContain("event: connected");

    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsB.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "WS B Updated" }),
      }),
    );
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "WS A Updated" }),
      }),
    );
    const wsAUpdateFrame = await readSseChunk(globalReader);
    expect(wsAUpdateFrame).toContain("event: workspace_updated");
    expect(wsAUpdateFrame).toContain("WS A Updated");
    expect(wsAUpdateFrame).not.toContain("WS B Updated");
    await globalReader.cancel();

    // PgEventBusBridge forwards workspace_updated & workspace_message_updated across replicas
    const subscribers = new Set<(payload: string) => void>();
    const transport: PgNotifyTransport = {
      async publish(_ch, payload) {
        for (const fn of subscribers) fn(payload);
      },
      async subscribe(_ch, fn) {
        subscribers.add(fn);
        return () => {
          subscribers.delete(fn);
        };
      },
    };
    const bus1 = new ControlPlaneEventBus();
    const bus2 = new ControlPlaneEventBus();
    const receivedOn2: LiveStreamMessage[] = [];
    bus2.subscribe((m) => receivedOn2.push(m));

    const bridge1 = new PgEventBusBridge({ eventBus: bus1, transport, replicaId: "r1" });
    const bridge2 = new PgEventBusBridge({ eventBus: bus2, transport, replicaId: "r2" });
    await bridge1.start();
    await bridge2.start();
    try {
      bus1.publish({
        type: "factory_updated",
        factoryId: "ws-bridge",
        payload: { id: "ws-bridge", status: "active" },
      });
      bus1.publish({
        type: "factory_message_updated",
        factoryId: "ws-bridge",
        seq: 4,
        payload: { id: "wmsg-4", content: "x".repeat(9_000) },
      });
      await bridge1.flush();
      await bridge2.flush();

      expect(receivedOn2.map((m) => m.type)).toEqual([
        "factory_updated",
        "factory_message_updated",
      ]);
      expect(receivedOn2[0]?.factoryId).toBe("ws-bridge");
      expect(receivedOn2[1]?.factoryId).toBe("ws-bridge");
      expect(receivedOn2[1]?.seq).toBe(4);
      expect(receivedOn2[1]?.payload).toEqual({ truncated: true });
    } finally {
      await bridge1.stop();
      await bridge2.stop();
    }
  });
});

describe("Factory API vocabulary and compatibility", () => {
  test("serves canonical /api/v1/factories routes and legacy /api/v1/workspaces aliases with deprecation headers and envelopes", async () => {
    const { handler, stateStore } = createTestServer();
    const now = new Date().toISOString();

    const createRes = await handler(
      new Request("http://127.0.0.1/api/v1/factories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Canon Factory", definitionMode: "repo", definitionName: "canon-def" }),
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("deprecation")).toBeNull();
    const { factory } = (await createRes.json()) as { factory: FactoryRecord };
    expect(factory.definitionMode).toBe("repo");
    expect(factory.definitionName).toBe("canon-def");
    expect((factory as unknown as Record<string, unknown>).factoryChoice).toBeUndefined();
    const factoryId = factory.id;

    const legacyCreate = await handler(
      new Request("http://127.0.0.1/api/v1/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Legacy WS", factoryChoice: "server", factoryName: "legacy-def" }),
      }),
    );
    expect(legacyCreate.status).toBe(201);
    expect(legacyCreate.headers.get("deprecation")).toBe("true");
    expect(legacyCreate.headers.get("link")).toContain("</api/v1/factories>");
    expect(legacyCreate.headers.get("link")).toContain('rel="successor-version"');
    const legacyBody = (await legacyCreate.json()) as {
      workspace: FactoryRecord & { factoryChoice?: string; factoryName?: string };
    };
    expect(legacyBody.workspace.factoryChoice).toBe("server");
    expect(legacyBody.workspace.factoryName).toBe("legacy-def");
    expect((legacyBody.workspace as unknown as Record<string, unknown>).definitionMode).toBeUndefined();
    expect((legacyBody.workspace as unknown as Record<string, unknown>).factory).toBeUndefined();

    const listRes = await handler(new Request("http://127.0.0.1/api/v1/factories?status=active"));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { factories: FactorySummaryItem[] };
    const item = listBody.factories.find((candidate) => candidate.factory.id === factoryId)!;
    expect(item.factory.definitionName).toBe("canon-def");
    expect(typeof item.activeBlueprintRunsCount).toBe("number");
    expect((item as unknown as Record<string, unknown>).activeTasksCount).toBeUndefined();

    const legacyList = await handler(new Request("http://127.0.0.1/api/v1/workspaces?status=active"));
    expect(legacyList.headers.get("deprecation")).toBe("true");
    const legacyListBody = (await legacyList.json()) as {
      workspaces: Array<{ workspace: FactoryRecord; activeTasksCount: number }>;
    };
    expect(legacyListBody.workspaces.some((entry) => entry.workspace.id === factoryId)).toBe(true);
    expect(
      (legacyListBody.workspaces[0] as unknown as Record<string, unknown>).activeBlueprintRunsCount,
    ).toBeUndefined();

    const patchOk = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Canon Renamed", expectedVersion: 0 }),
      }),
    );
    expect(patchOk.status).toBe(200);
    expect(((await patchOk.json()) as { factory: FactoryRecord }).factory.name).toBe("Canon Renamed");

    const canonicalConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Stale", expectedVersion: 0 }),
      }),
    );
    expect(canonicalConflict.status).toBe(409);
    const canonicalConflictBody = (await canonicalConflict.json()) as {
      code: string;
      factory: FactoryRecord;
    };
    expect(canonicalConflictBody.code).toBe("FACTORY_VERSION_CONFLICT");
    expect(canonicalConflictBody.factory.name).toBe("Canon Renamed");

    const legacyConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${factoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Stale legacy", expectedVersion: 0 }),
      }),
    );
    expect(legacyConflict.status).toBe(409);
    expect(legacyConflict.headers.get("deprecation")).toBe("true");
    const legacyConflictBody = (await legacyConflict.json()) as {
      code: string;
      workspace: FactoryRecord;
    };
    expect(legacyConflictBody.code).toBe("WORKSPACE_VERSION_CONFLICT");
    expect(legacyConflictBody.workspace.name).toBe("Canon Renamed");

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("sample factory");
    await stateStore.saveSnapshot({
      id: "snap-attach",
      factoryName: compiled.factory.name,
      compiledIr: compiled.factory,
      createdAt: now,
    });
    await stateStore.createBlueprintRun({
      id: "bp-canonical",
      snapshotId: "snap-attach",
      triggerSource: "web",
      prompt: "Attach me",
      status: "completed",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });
    await stateStore.createBlueprintRun({
      id: "bp-legacy",
      snapshotId: "snap-attach",
      triggerSource: "web",
      prompt: "Attach legacy",
      status: "completed",
      scopeStack: [],
      createdAt: now,
      updatedAt: now,
    });
    const attachCanonical = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}/attach`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ blueprintRunId: "bp-canonical" }),
      }),
    );
    expect(attachCanonical.status).toBe(200);
    const attachCanonicalBody = (await attachCanonical.json()) as {
      factory: FactoryRecord;
      blueprintRun: BlueprintRunRecord;
    };
    expect(attachCanonicalBody.factory.id).toBe(factoryId);
    expect(attachCanonicalBody.blueprintRun.factoryId).toBe(factoryId);

    const attachLegacy = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${factoryId}/attach`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskId: "bp-legacy" }),
      }),
    );
    expect(attachLegacy.status).toBe(200);
    expect(attachLegacy.headers.get("deprecation")).toBe("true");
    const attachLegacyBody = (await attachLegacy.json()) as {
      workspace: FactoryRecord;
      task: BlueprintRunRecord & { workspaceId?: string; taskId?: string };
    };
    expect(attachLegacyBody.workspace.id).toBe(factoryId);
    expect(attachLegacyBody.task.workspaceId).toBe(factoryId);
  });

  test("SSE schema 1 keeps legacy event names and fields; schema 2 emits canonical factory events", async () => {
    const { handler } = createTestServer();
    const create = await handler(
      new Request("http://127.0.0.1/api/v1/factories", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "SSE Factory", definitionMode: "auto" }),
      }),
    );
    const factoryId = ((await create.json()) as { factory: FactoryRecord }).factory.id;

    const res2 = await handler(
      new Request(`http://127.0.0.1/api/events/stream?schema=2&factoryId=${factoryId}`),
    );
    const reader2 = res2.body!.getReader();
    expect(await readSseChunk(reader2)).toContain("event: connected");
    await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "SSE Factory v2" }),
      }),
    );
    const frame2 = await readSseChunk(reader2);
    expect(frame2).toContain("event: factory_updated");
    const data2 = JSON.parse(frame2.split("data: ")[1]!.split("\n")[0]!) as {
      type: string;
      factoryId: string;
      workspaceId?: string;
      payload: Record<string, unknown>;
    };
    expect(data2.type).toBe("factory_updated");
    expect(data2.factoryId).toBe(factoryId);
    expect(data2.workspaceId).toBeUndefined();
    expect(data2.payload.definitionMode).toBe("auto");
    expect(data2.payload.factoryChoice).toBeUndefined();
    await reader2.cancel();

    const res1 = await handler(
      new Request(`http://127.0.0.1/api/events/stream?workspaceId=${factoryId}`),
    );
    const reader1 = res1.body!.getReader();
    expect(await readSseChunk(reader1)).toContain("event: connected");
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${factoryId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "SSE Factory legacy" }),
      }),
    );
    const frame1 = await readSseChunk(reader1);
    expect(frame1).toContain("event: workspace_updated");
    const data1 = JSON.parse(frame1.split("data: ")[1]!.split("\n")[0]!) as {
      type: string;
      workspaceId: string;
      factoryId?: string;
      payload: Record<string, unknown>;
    };
    expect(data1.type).toBe("workspace_updated");
    expect(data1.workspaceId).toBe(factoryId);
    expect(data1.factoryId).toBeUndefined();
    expect(data1.payload.factoryChoice).toBe("auto");
    expect(data1.payload.definitionMode).toBeUndefined();
    await reader1.cancel();

    await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Schema switch hello" }),
      }),
    );

    const factoryStream2 = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}/stream?schema=2`),
    );
    const factoryReader2 = factoryStream2.body!.getReader();
    let chunk2 = "";
    while (!chunk2.includes("Schema switch hello")) chunk2 += await readSseChunk(factoryReader2);
    expect(chunk2).toContain("event: factory_message_updated");
    expect(chunk2).toContain(`"factoryId":"${factoryId}"`);
    await factoryReader2.cancel();

    const factoryStream1 = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${factoryId}/stream`),
    );
    const factoryReader1 = factoryStream1.body!.getReader();
    let chunk1 = "";
    while (!chunk1.includes("Schema switch hello")) chunk1 += await readSseChunk(factoryReader1);
    expect(chunk1).toContain("event: workspace_message_updated");
    expect(chunk1).toContain(`"workspaceId":"${factoryId}"`);
    await factoryReader1.cancel();
  });
});

describe("Agent questions REST API (/api/questions)", () => {
  test("lists, returns in run detail, answers, and refuses a second answer", async () => {
    const { stateStore, handler } = createTestServer();
    const now = new Date().toISOString();
    await stateStore.createRun({
      id: "run-question-api",
      scopePath: [],
      workerName: "implementer",
      harnessType: "mock",
      status: "running",
      createdAt: now,
      updatedAt: now,
      startedAt: now,
    });
    await stateStore.createUserQuestion({
      id: "uq-api-1",
      runId: "run-question-api",
      questions: [
        {
          header: "Scope",
          question: "Which package should change?",
          options: [
            { label: "core (Recommended)", recommended: true },
            { label: "web" },
          ],
        },
      ],
      status: "open",
      createdAt: now,
    });

    const detail = await handler(new Request("http://127.0.0.1/api/v1/runs/run-question-api"));
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      questions: Array<{ id: string; status: string }>;
    };
    expect(detailBody.questions.map((question) => question.id)).toEqual(["uq-api-1"]);

    const list = await handler(new Request("http://127.0.0.1/api/questions"));
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { questions: Array<{ id: string }> };
    expect(listBody.questions.map((question) => question.id)).toEqual(["uq-api-1"]);

    const invalid = await handler(
      new Request("http://127.0.0.1/api/questions/uq-api-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers: [{ question: "Which package should change?", selected: ["nope"] }] }),
      }),
    );
    expect(invalid.status).toBe(400);

    const answerRes = await handler(
      new Request("http://127.0.0.1/api/questions/uq-api-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          answers: [{ selected: ["core (Recommended)"] }],
        }),
      }),
    );
    expect(answerRes.status).toBe(200);
    const answerBody = (await answerRes.json()) as {
      question: { status: string; answers: Array<{ text: string }>; answeredBy?: string };
    };
    expect(answerBody.question.status).toBe("answered");
    expect(answerBody.question.answers[0]!.text).toBe("core (Recommended)");
    expect(answerBody.question.answeredBy).toBe("web-reviewer");

    const second = await handler(
      new Request("http://127.0.0.1/api/questions/uq-api-1/answer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers: { Scope: "web" } }),
      }),
    );
    expect(second.status).toBe(409);
  });
});
