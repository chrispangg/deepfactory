import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  TaskRecord,
  FactoryRecord,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  normalizeFactoryLibraryPath,
  normalizeFactoryLibraryPrefix,
  PgEventBusBridge,
  REDACTED_PLACEHOLDER,
  FactoryLibraryError,
  type ControlPlaneAuthConfig,
  type LiveStreamMessage,
  type PgNotifyTransport,
} from "../src/index.ts";
import { seedTestAccounts } from "./auth-helpers.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function createTestServer(opts?: {
  auth?: ControlPlaneAuthConfig;
  secrets?: Record<string, string>;
  omitArtifactStore?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-ws-library-api-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  if (opts?.auth?.enabled !== false) {
    seedTestAccounts(stateStore, [
      { name: "vera", role: "viewer", key: "viewer-key-secret-1234" },
      { name: "oliver", role: "member", key: "operator-key-secret-5678" },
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
    ...(opts?.omitArtifactStore ? {} : { artifactStore }),
    orchestrator,
    secretProvider,
    eventBus,
    auth: opts?.auth,
  });

  return { dir, stateStore, artifactStore, eventBus, handler };
}

async function createFactory(
  handler: (req: Request) => Promise<Response>,
  name: string,
  authHeader?: string,
): Promise<FactoryRecord> {
  const res = await handler(
    new Request("http://127.0.0.1/api/v1/workspaces", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      body: JSON.stringify({ name }),
    }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { workspace: FactoryRecord }).workspace;
}

async function readSseChunk(
  reader: { read(): Promise<{ value?: Uint8Array; done: boolean }> },
): Promise<string> {
  const { value, done } = await reader.read();
  if (done || !value) return "";
  return new TextDecoder().decode(value);
}

describe("Workspace Library taxonomy & path validation", () => {
  test("accepts allowed root files and folder paths and rejects traversal, absolute paths, and secret files", () => {
    expect(normalizeFactoryLibraryPath("MEMORY.md")).toBe("MEMORY.md");
    expect(normalizeFactoryLibraryPath("preferences.md")).toBe("preferences.md");
    expect(normalizeFactoryLibraryPath("docs/architecture.md")).toBe("docs/architecture.md");
    expect(normalizeFactoryLibraryPath("plans/phase-2/pr-2-1.md")).toBe("plans/phase-2/pr-2-1.md");
    expect(normalizeFactoryLibraryPath("internal/audit-run-1.md")).toBe("internal/audit-run-1.md");
    expect(normalizeFactoryLibraryPath("media/run-1/demo.png")).toBe("media/run-1/demo.png");

    expect(normalizeFactoryLibraryPrefix("docs")).toBe("docs/");
    expect(normalizeFactoryLibraryPrefix("docs/")).toBe("docs/");
    expect(normalizeFactoryLibraryPrefix("docs/sub/")).toBe("docs/sub/");
    expect(normalizeFactoryLibraryPrefix("MEMORY.md")).toBe("MEMORY.md");

    const invalidPaths = [
      "",
      " ",
      "README.md",
      "notes.md",
      "scripts/deploy.sh",
      "/etc/passwd",
      "C:/windows/system32",
      "docs\\windows.md",
      "../MEMORY.md",
      "docs/../MEMORY.md",
      "docs/./spec.md",
      "docs/",
      "docs//spec.md",
      "docs/spec.md ",
      "docs/bad\x00name.md",
      "docs/.hidden.md",
      "internal/.git/config",
    ];
    for (const p of invalidPaths) {
      expect(() => normalizeFactoryLibraryPath(p)).toThrow(FactoryLibraryError);
    }

    const forbiddenSecretPaths = [
      ".env",
      "docs/.env",
      "docs/.env.local",
      "internal/.env.production",
      "docs/server.pem",
      "docs/tls.key",
      "internal/id_rsa",
      "internal/id_ed25519",
      "docs/cert.p12",
      "docs/credentials.json",
      "docs/.npmrc",
    ];
    for (const p of forbiddenSecretPaths) {
      try {
        normalizeFactoryLibraryPath(p);
        throw new Error(`Expected '${p}' to be rejected`);
      } catch (err) {
        expect(err).toBeInstanceOf(FactoryLibraryError);
        expect((err as FactoryLibraryError).code).toBe("FORBIDDEN_SECRET_PATH");
      }
    }
  });
});

describe("Project Tasks REST API (/api/v1/workspaces/:id/tasks)", () => {
  test("supports full CRUD, monotonic DF-N keys, filtering, parent validation, and optimistic 409", async () => {
    const { handler } = createTestServer();
    const ws = await createFactory(handler, "Core Platform");

    // Validation failure on empty title
    const badCreate = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "  " }),
      }),
    );
    expect(badCreate.status).toBe(400);

    // Create DF-1
    const res1 = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Build Task Board API",
          description: "Implement CRUD and SSE",
          priority: "high",
          tags: ["backend", "phase-2"],
          linkedRunIds: ["run-a"],
          prRefs: [
            { url: "https://origin.cursor.com/racv/specfoundry/pull/89", number: 89, state: "draft" },
          ],
        }),
      }),
    );
    expect(res1.status).toBe(201);
    const { task: t1 } = (await res1.json()) as { task: TaskRecord };
    expect(t1.taskKey).toBe("DF-1");
    expect(t1.status).toBe("queued");
    expect(t1.priority).toBe("high");
    expect(t1.version).toBe(0);
    expect(t1.tags).toEqual(["backend", "phase-2"]);
    expect(t1.prRefs[0]?.number).toBe(89);

    // Create DF-2 as child of DF-1 (referencing by key!)
    const res2 = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Add Library revisions",
          parentTaskId: "DF-1",
          status: "in_progress",
          tags: ["library"],
        }),
      }),
    );
    expect(res2.status).toBe(201);
    const { task: t2 } = (await res2.json()) as { task: TaskRecord };
    expect(t2.taskKey).toBe("DF-2");
    expect(t2.parentTaskId).toBe(t1.id);

    // GET by key works
    const getByKey = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/DF-1`),
    );
    expect(getByKey.status).toBe(200);
    expect(((await getByKey.json()) as { task: TaskRecord }).task.id).toBe(t1.id);

    // Filter by status, parentTaskId, and tag
    const listInProgress = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks?status=in_progress`),
    );
    expect(((await listInProgress.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.taskKey)).toEqual([
      "DF-2",
    ]);

    const listRoot = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks?parentTaskId=null`),
    );
    expect(((await listRoot.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.taskKey)).toEqual([
      "DF-1",
    ]);

    const listTagged = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks?tag=phase-2`),
    );
    expect(((await listTagged.json()) as { tasks: TaskRecord[] }).tasks.map((t) => t.taskKey)).toEqual([
      "DF-1",
    ]);

    // PATCH with valid expectedVersion succeeds; stale expectedVersion returns 409
    const patchOk = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "in_review",
          notes: "Waiting on CI",
          expectedVersion: 0,
        }),
      }),
    );
    expect(patchOk.status).toBe(200);
    const updated = ((await patchOk.json()) as { task: TaskRecord }).task;
    expect(updated.version).toBe(1);
    expect(updated.status).toBe("in_review");
    expect(updated.notes).toBe("Waiting on CI");

    const patchConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Stale edit", expectedVersion: 0 }),
      }),
    );
    expect(patchConflict.status).toBe(409);
    const conflictBody = (await patchConflict.json()) as {
      code: string;
      currentVersion: number;
      task: TaskRecord;
    };
    expect(conflictBody.code).toBe("PROJECT_TASK_VERSION_CONFLICT");
    expect(conflictBody.currentVersion).toBe(1);
    expect(conflictBody.task.status).toBe("in_review");

    // Self-parenting rejected
    const selfParent = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parentTaskId: t1.id }),
      }),
    );
    expect(selfParent.status).toBe(400);

    // DELETE with stale expectedVersion returns 409; matching version succeeds
    const delConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}?expectedVersion=0`, {
        method: "DELETE",
      }),
    );
    expect(delConflict.status).toBe(409);

    const delOk = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}?expectedVersion=1`, {
        method: "DELETE",
      }),
    );
    expect(delOk.status).toBe(200);
    expect(
      (await handler(new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${t1.id}`)))
        .status,
    ).toBe(404);
  });

  test("redacts configured secrets from task title, description, notes, and SSE payloads", async () => {
    const secret = "sk-ant-task-secret-998877";
    const { handler, eventBus } = createTestServer({
      secrets: { ANTHROPIC_API_KEY: secret },
    });
    const ws = await createFactory(handler, "Redacted Tasks WS");
    const events: LiveStreamMessage[] = [];
    eventBus.subscribe((m) => events.push(m));

    const createRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: `Rotate ${secret}`,
          description: `Found ${secret} in logs`,
          notes: `Use ${secret} carefully`,
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { task } = (await createRes.json()) as { task: TaskRecord };
    expect(task.title).toBe(`Rotate ${REDACTED_PLACEHOLDER}`);
    expect(task.description).toBe(`Found ${REDACTED_PLACEHOLDER} in logs`);
    expect(task.notes).toBe(`Use ${REDACTED_PLACEHOLDER} carefully`);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});

describe("Factory Task Board & Library compatibility", () => {
  test("canonical /api/v1/factories task and Library routes use new codes and legacy aliases keep old envelopes and codes", async () => {
    const { handler, stateStore, artifactStore } = createTestServer();
    const ws = await createFactory(handler, "Canon Docs WS");

    const canonicalTaskRes = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Canon task", linkedRunIds: ["run-canon"], linkedBlueprintRunIds: ["task-canon"] }),
      }),
    );
    expect(canonicalTaskRes.status).toBe(201);
    expect(canonicalTaskRes.headers.get("deprecation")).toBeNull();
    const { task: canonicalTask } = (await canonicalTaskRes.json()) as { task: TaskRecord };
    expect(canonicalTask.factoryId).toBe(ws.id);
    expect(canonicalTask.linkedRunIds).toEqual(["run-canon", "task-canon"]);
    expect((canonicalTask as unknown as Record<string, unknown>).workspaceId).toBeUndefined();
    expect((canonicalTask as unknown as Record<string, unknown>).linkedTaskIds).toBeUndefined();

    const canonicalPatchOk = await handler(
      new Request(
        `http://127.0.0.1/api/v1/factories/${ws.id}/tasks/${canonicalTask.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Canon task v2", expectedVersion: 0 }),
        },
      ),
    );
    expect(canonicalPatchOk.status).toBe(200);
    const canonicalConflict = await handler(
      new Request(
        `http://127.0.0.1/api/v1/factories/${ws.id}/tasks/${canonicalTask.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Stale canonical", expectedVersion: 0 }),
        },
      ),
    );
    expect(canonicalConflict.status).toBe(409);
    expect(
      ((await canonicalConflict.json()) as { code: string }).code,
    ).toBe("TASK_VERSION_CONFLICT");

    const legacyCreate = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Legacy task", linkedTaskIds: ["task-legacy"] }),
      }),
    );
    expect(legacyCreate.status).toBe(201);
    expect(legacyCreate.headers.get("deprecation")).toBe("true");
    expect(legacyCreate.headers.get("link")).toContain(
      `</api/v1/factories/${ws.id}/tasks>; rel="successor-version"`,
    );
    const { task: legacyTask } = (await legacyCreate.json()) as {
      task: TaskRecord & { workspaceId?: string; linkedTaskIds?: string[] };
    };
    expect(legacyTask.workspaceId).toBe(ws.id);
    expect(legacyTask.linkedTaskIds).toEqual(["task-legacy"]);
    expect(legacyTask.linkedRunIds).toEqual(["task-legacy"]);
    expect((legacyTask as unknown as Record<string, unknown>).linkedBlueprintRunIds).toBeUndefined();

    const legacyConflict = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${legacyTask.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Stale legacy", expectedVersion: 1 }),
        },
      ),
    );
    expect(legacyConflict.status).toBe(409);
    const legacyConflictBody = (await legacyConflict.json()) as {
      code: string;
      task: TaskRecord & { workspaceId?: string; linkedTaskIds?: string[] };
    };
    expect(legacyConflictBody.code).toBe("PROJECT_TASK_VERSION_CONFLICT");
    expect(legacyConflictBody.task.workspaceId).toBe(ws.id);

    // Canonical Library writes use factories/<id>/blobs/... keys; old workspaces/<id>/blobs/... rows still resolve.
    const putDoc = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "MEMORY.md", content: "new key" }),
      }),
    );
    expect(putDoc.status).toBe(201);
    const putBody = (await putDoc.json()) as { document: LibraryDocumentRecord };
    expect(putBody.document.factoryId).toBe(ws.id);
    expect(putBody.document.blobKey.startsWith(`factories/${ws.id}/blobs/`)).toBe(true);

    const legacyBytes = new TextEncoder().encode("legacy blob");
    const legacyHash = createHash("sha256").update(legacyBytes).digest("hex");
    const legacyKey = `workspaces/${ws.id}/blobs/${legacyHash}`;
    await artifactStore.put(legacyKey, legacyBytes, { contentType: "text/markdown" });
    await stateStore.upsertLibraryDocument({
      factoryId: ws.id,
      path: "docs/legacy.md",
      contentType: "text/markdown; charset=utf-8",
      blobKey: legacyKey,
      sizeBytes: legacyBytes.byteLength,
      etag: legacyHash,
      authorKind: "human",
      nowIso: new Date().toISOString(),
    });
    const legacyRead = await handler(
      new Request(
        `http://127.0.0.1/api/v1/factories/${ws.id}/documents/content?path=docs%2Flegacy.md`,
      ),
    );
    expect(legacyRead.status).toBe(200);
    const legacyReadBody = (await legacyRead.json()) as {
      document: LibraryDocumentRecord;
      content: string;
    };
    expect(legacyReadBody.document.blobKey).toBe(legacyKey);
    expect(legacyReadBody.content).toBe("legacy blob");

    const canonicalDocConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "MEMORY.md", content: "stale", expectedVersion: 0 }),
      }),
    );
    expect(canonicalDocConflict.status).toBe(409);
    expect(((await canonicalDocConflict.json()) as { code: string }).code).toBe(
      "LIBRARY_DOCUMENT_VERSION_CONFLICT",
    );
    const legacyDocConflict = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "MEMORY.md", content: "stale", expectedVersion: 0 }),
      }),
    );
    expect(legacyDocConflict.status).toBe(409);
    expect(legacyDocConflict.headers.get("deprecation")).toBe("true");
    expect(((await legacyDocConflict.json()) as { code: string }).code).toBe(
      "PROJECT_DOCUMENT_VERSION_CONFLICT",
    );
  });

  test("schema 2 board task SSE uses task_updated while schema 1 keeps project_task_updated", async () => {
    const { handler } = createTestServer();
    const ws = await createFactory(handler, "SSE Task WS");

    const sse2 = await handler(
      new Request(`http://127.0.0.1/api/events/stream?schema=2&factoryId=${ws.id}`),
    );
    const reader2 = sse2.body!.getReader();
    expect(await readSseChunk(reader2)).toContain("event: connected");
    await handler(
      new Request(`http://127.0.0.1/api/v1/factories/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Schema two task" }),
      }),
    );
    const frame2 = await readSseChunk(reader2);
    expect(frame2).toContain("event: task_updated");
    expect(frame2).not.toContain("event: project_task_updated");
    const data2 = JSON.parse(frame2.split("data: ")[1]!.split("\n")[0]!) as {
      type: string;
      factoryId: string;
      workspaceId?: string;
      payload: Record<string, unknown>;
    };
    expect(data2.type).toBe("task_updated");
    expect(data2.factoryId).toBe(ws.id);
    expect(data2.workspaceId).toBeUndefined();
    expect(data2.payload.title).toBe("Schema two task");
    await reader2.cancel();

    const sse1 = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/stream`),
    );
    const reader1 = sse1.body!.getReader();
    expect(await readSseChunk(reader1)).toContain("event: connected");
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Schema one task" }),
      }),
    );
    const frame1 = await readSseChunk(reader1);
    expect(frame1).toContain("event: project_task_updated");
    const data1 = JSON.parse(frame1.split("data: ")[1]!.split("\n")[0]!) as {
      type: string;
      workspaceId: string;
      payload: Record<string, unknown>;
    };
    expect(data1.type).toBe("project_task_updated");
    expect(data1.workspaceId).toBe(ws.id);
    expect(data1.payload.title).toBe("Schema one task");
    await reader1.cancel();
  });
});

describe("Workspace Library REST API (/api/v1/workspaces/:id/documents)", () => {
  test("stores content-addressed ArtifactStore blobs, enforces taxonomy & private-key rejection, redacts secrets, and supports revisions + rollback + optimistic 409", async () => {
    const providerSecret = "sk-ant-library-secret-token-7777";
    const { handler, artifactStore } = createTestServer({
      secrets: { ANTHROPIC_API_KEY: providerSecret },
    });
    const ws = await createFactory(handler, "Docs Workspace");

    // Reject path traversal and .env files
    expect(
      (
        await handler(
          new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "docs/../../etc/passwd", content: "nope" }),
          }),
        )
      ).status,
    ).toBe(400);

    const envRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/.env.local", content: "FOO=bar" }),
      }),
    );
    expect(envRes.status).toBe(400);
    expect(((await envRes.json()) as { code: string }).code).toBe("FORBIDDEN_SECRET_PATH");

    // Reject PEM private key material inside allowed path
    const pemRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "docs/keys.md",
          content: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
        }),
      }),
    );
    expect(pemRes.status).toBe(400);
    expect(((await pemRes.json()) as { code: string }).code).toBe("PRIVATE_KEY_REJECTED");

    // Create MEMORY.md (v1) with secret -> redacted before writing to ArtifactStore
    const createV1 = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: `# Decisions\nNever leak ${providerSecret}\n`,
          authorKind: "foreman",
          summary: `Initial memory (${providerSecret})`,
          expectedVersion: 0,
        }),
      }),
    );
    expect(createV1.status).toBe(201);
    const v1Body = (await createV1.json()) as {
      document: LibraryDocumentRecord;
      revision: LibraryDocumentRevisionRecord;
      created: boolean;
    };
    expect(v1Body.created).toBe(true);
    expect(v1Body.document.version).toBe(1);
    expect(v1Body.document.authorKind).toBe("foreman");
    expect(v1Body.revision.summary).toBe(`Initial memory (${REDACTED_PLACEHOLDER})`);

    const expectedV1Text = `# Decisions\nNever leak ${REDACTED_PLACEHOLDER}\n`;
    const expectedV1Sha = createHash("sha256").update(expectedV1Text, "utf8").digest("hex");
    expect(v1Body.document.etag).toBe(expectedV1Sha);
    expect(v1Body.document.blobKey).toBe(`factories/${ws.id}/blobs/${expectedV1Sha}`);
    expect(createV1.headers.get("etag")).toBe(`"${expectedV1Sha}"`);

    // Verify raw ArtifactStore blob is content-addressed and redacted
    const rawBlob = await artifactStore.get(v1Body.document.blobKey);
    expect(rawBlob).not.toBeNull();
    const rawText = new TextDecoder().decode(rawBlob!);
    expect(rawText).toBe(expectedV1Text);
    expect(rawText).not.toContain(providerSecret);

    // Create-only expectedVersion: 0 now fails with 409
    const createAgain = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: "conflict",
          expectedVersion: 0,
        }),
      }),
    );
    expect(createAgain.status).toBe(409);

    // Update to v2 using If-Match ETag header
    const updateV2 = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "if-match": `"${expectedV1Sha}"`,
        },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: "# Decisions\nUse Postgres 16 in production.\n",
          authorKind: "human",
          summary: "Update DB decision",
        }),
      }),
    );
    expect(updateV2.status).toBe(200);
    const v2Body = (await updateV2.json()) as {
      document: LibraryDocumentRecord;
      revision: LibraryDocumentRevisionRecord;
      created: boolean;
    };
    expect(v2Body.created).toBe(false);
    expect(v2Body.document.version).toBe(2);

    // Stale If-Match ETag fails with 409
    const staleEtag = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "if-match": `"${expectedV1Sha}"`,
        },
        body: JSON.stringify({
          path: "MEMORY.md",
          content: "stale write",
        }),
      }),
    );
    expect(staleEtag.status).toBe(409);
    expect(((await staleEtag.json()) as { code: string }).code).toBe(
      "PROJECT_DOCUMENT_VERSION_CONFLICT",
    );

    // Read current content & historical v1 content
    const readCur = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/content?path=MEMORY.md`),
    );
    expect(readCur.status).toBe(200);
    const readCurBody = (await readCur.json()) as {
      document: LibraryDocumentRecord;
      content: string;
      encoding: string;
    };
    expect(readCurBody.encoding).toBe("utf-8");
    expect(readCurBody.content).toBe("# Decisions\nUse Postgres 16 in production.\n");

    const readV1 = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/content?path=MEMORY.md&version=1`,
      ),
    );
    expect(readV1.status).toBe(200);
    expect(readV1.headers.get("etag")).toBe(`"${expectedV1Sha}"`);
    expect(((await readV1.json()) as { content: string }).content).toBe(expectedV1Text);

    // Rollback to v1 -> creates v3 preserving full history [3, 2, 1]
    const rollbackStale = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/${v1Body.document.id}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetVersion: 1, expectedVersion: 1 }),
        },
      ),
    );
    expect(rollbackStale.status).toBe(409);

    const rollbackOk = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/${v1Body.document.id}/rollback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            targetVersion: 1,
            expectedVersion: 2,
            summary: "Revert DB decision",
          }),
        },
      ),
    );
    expect(rollbackOk.status).toBe(200);
    const rbBody = (await rollbackOk.json()) as {
      document: LibraryDocumentRecord;
      revision: LibraryDocumentRevisionRecord;
    };
    expect(rbBody.document.version).toBe(3);
    expect(rbBody.document.etag).toBe(expectedV1Sha);
    expect(rbBody.revision.summary).toBe("Revert DB decision");

    const revsRes = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/${v1Body.document.id}/revisions`,
      ),
    );
    expect(revsRes.status).toBe(200);
    const revsBody = (await revsRes.json()) as { revisions: LibraryDocumentRevisionRecord[] };
    expect(revsBody.revisions.map((r) => r.version)).toEqual([3, 2, 1]);

    // Write identical content to docs/copy.md -> shares content-addressed blob; deleting one keeps blob for the other
    const copyRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "docs/copy.md",
          content: expectedV1Text,
        }),
      }),
    );
    expect(copyRes.status).toBe(201);
    const copyDoc = ((await copyRes.json()) as { document: LibraryDocumentRecord }).document;
    expect(copyDoc.blobKey).toBe(v1Body.document.blobKey);

    // Binary media upload (base64) + raw download + prefix listing
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const mediaRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "media/run-1/demo.png",
          content: Buffer.from(pngBytes).toString("base64"),
          encoding: "base64",
          authorKind: "worker",
          authorRunId: "run-1",
        }),
      }),
    );
    expect(mediaRes.status).toBe(201);
    const rawMediaRes = await handler(
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/content?path=media/run-1/demo.png&raw=true`,
      ),
    );
    expect(rawMediaRes.status).toBe(200);
    expect(rawMediaRes.headers.get("content-type")).toBe("image/png");
    expect(rawMediaRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await rawMediaRes.arrayBuffer())).toEqual(pngBytes);

    // Binary containing secret is rejected
    const secretBin = new TextEncoder().encode(`\x00\xff${providerSecret}\xff`);
    const badBinRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "media/run-1/leak.bin",
          content: Buffer.from(secretBin).toString("base64"),
          encoding: "base64",
          contentType: "application/octet-stream",
        }),
      }),
    );
    expect(badBinRes.status).toBe(400);
    expect(((await badBinRes.json()) as { code: string }).code).toBe("SECRET_IN_BINARY_REJECTED");

    // Prefix listing
    const listDocs = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents?prefix=docs`),
    );
    expect(
      ((await listDocs.json()) as { documents: LibraryDocumentRecord[] }).documents.map((d) => d.path),
    ).toEqual(["docs/copy.md"]);

    // Delete docs/copy.md with stale version -> 409, then matching version -> 200; MEMORY.md still readable
    expect(
      (
        await handler(
          new Request(
            `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents?path=docs/copy.md&expectedVersion=99`,
            { method: "DELETE" },
          ),
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await handler(
          new Request(
            `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents?path=docs/copy.md&expectedVersion=1`,
            { method: "DELETE" },
          ),
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await handler(
          new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/content?path=MEMORY.md`),
        )
      ).status,
    ).toBe(200);
  });

  test("enforces RBAC (viewer read-only 403 on mutations) and CSRF across tasks and Library routes", async () => {
    const auth: ControlPlaneAuthConfig = { enabled: true };
    const { handler, stateStore } = createTestServer({ auth });
    const opAuth = "Bearer operator-key-secret-5678";
    const viewerAuth = "Bearer viewer-key-secret-1234";

    const ws = await createFactory(handler, "RBAC Workspace", opAuth);
    const vera = await stateStore.auth!.getUserByEmail("vera@example.com");
    await stateStore.tenancy!.upsertFactoryMember(ws.id, vera!.id, "viewer");

    // Operator creates task & document
    const taskRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { authorization: opAuth, "content-type": "application/json" },
        body: JSON.stringify({ title: "Secured task" }),
      }),
    );
    expect(taskRes.status).toBe(201);
    const { task } = (await taskRes.json()) as { task: TaskRecord };

    const docRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { authorization: opAuth, "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/guide.md", content: "# Guide\n" }),
      }),
    );
    expect(docRes.status).toBe(201);
    const { document } = (await docRes.json()) as { document: LibraryDocumentRecord };

    // Unauthenticated -> 401
    expect(
      (await handler(new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`))).status,
    ).toBe(401);
    expect(
      (await handler(new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`))).status,
    ).toBe(401);

    // Viewer can read everything (200)
    for (const url of [
      `http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`,
      `http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${task.id}`,
      `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`,
      `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/content?path=docs/guide.md`,
      `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/${document.id}/revisions`,
    ]) {
      expect(
        (await handler(new Request(url, { headers: { authorization: viewerAuth } }))).status,
      ).toBe(200);
    }

    // Viewer cannot mutate tasks or documents (403)
    for (const req of [
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks`, {
        method: "POST",
        headers: { authorization: viewerAuth, "content-type": "application/json" },
        body: JSON.stringify({ title: "Nope" }),
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${task.id}`, {
        method: "PATCH",
        headers: { authorization: viewerAuth, "content-type": "application/json" },
        body: JSON.stringify({ status: "done" }),
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/tasks/${task.id}`, {
        method: "DELETE",
        headers: { authorization: viewerAuth },
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
        method: "PUT",
        headers: { authorization: viewerAuth, "content-type": "application/json" },
        body: JSON.stringify({ path: "docs/guide.md", content: "Nope" }),
      }),
      new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents?path=docs/guide.md`, {
        method: "DELETE",
        headers: { authorization: viewerAuth },
      }),
      new Request(
        `http://127.0.0.1/api/v1/workspaces/${ws.id}/documents/${document.id}/rollback`,
        {
          method: "POST",
          headers: { authorization: viewerAuth, "content-type": "application/json" },
          body: JSON.stringify({ targetVersion: 1 }),
        },
      ),
    ]) {
      expect((await handler(req)).status).toBe(403);
    }

    // Cross-site write blocked for operator (CSRF)
    expect(
      (
        await handler(
          new Request(`http://127.0.0.1/api/v1/workspaces/${ws.id}/documents`, {
            method: "PUT",
            headers: {
              authorization: opAuth,
              "content-type": "application/json",
              "sec-fetch-site": "cross-site",
            },
            body: JSON.stringify({ path: "docs/csrf.md", content: "blocked" }),
          }),
        )
      ).status,
    ).toBe(403);
  });

  test("broadcasts compact project_task_updated & project_document_updated SSE events and forwards across PgEventBusBridge", async () => {
    const { handler } = createTestServer();
    const wsA = await createFactory(handler, "SSE WS A");
    const wsB = await createFactory(handler, "SSE WS B");

    const streamRes = await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/stream`),
    );
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const connected = await readSseChunk(reader);
    expect(connected).toContain("event: connected");

    // Activity on WS B must not appear in WS A stream
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsB.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "WS B secret task" }),
      }),
    );

    // Task + Document updates on WS A arrive on WS A stream with compact payloads
    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "WS A task",
          description: "very long body ".repeat(500),
        }),
      }),
    );
    const taskChunk = await readSseChunk(reader);
    expect(taskChunk).toContain("event: project_task_updated");
    expect(taskChunk).toContain("DF-1");
    expect(taskChunk).not.toContain("WS B secret task");
    expect(Buffer.byteLength(taskChunk, "utf8")).toBeLessThan(2_000);

    await handler(
      new Request(`http://127.0.0.1/api/v1/workspaces/${wsA.id}/documents`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "plans/roadmap.md",
          content: "# Roadmap\n".repeat(1_000),
        }),
      }),
    );
    const docChunk = await readSseChunk(reader);
    expect(docChunk).toContain("event: project_document_updated");
    expect(docChunk).toContain("plans/roadmap.md");
    expect(Buffer.byteLength(docChunk, "utf8")).toBeLessThan(2_000);
    await reader.cancel();

    // PgEventBusBridge forwards both event types across replicas and respects MAX_PG_NOTIFY_BYTES
    const subscribers = new Set<(payload: string) => void>();
    const publishedPayloads: string[] = [];
    const transport: PgNotifyTransport = {
      async publish(_ch, payload) {
        publishedPayloads.push(payload);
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
        type: "task_updated",
        factoryId: "ws-bridge",
        payload: { action: "created", id: "ptask-1", taskKey: "DF-1", version: 0 },
      });
      bus1.publish({
        type: "library_document_updated",
        factoryId: "ws-bridge",
        payload: { action: "updated", id: "pdoc-1", path: "docs/big.md", blob: "x".repeat(9_000) },
      });
      await bridge1.flush();
      await bridge2.flush();

      expect(receivedOn2.map((m) => m.type)).toEqual([
        "task_updated",
        "library_document_updated",
      ]);
      expect(receivedOn2[0]?.factoryId).toBe("ws-bridge");
      expect(receivedOn2[1]?.factoryId).toBe("ws-bridge");
      expect(receivedOn2[1]?.payload).toEqual({ truncated: true });
      for (const p of publishedPayloads) {
        expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(7_500);
      }
    } finally {
      await bridge1.stop();
      await bridge2.stop();
    }
  });
});
