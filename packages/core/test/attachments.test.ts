import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  AttachmentRef,
  FactoryRecord,
  SandboxHandle,
  SandboxProvider,
} from "@deepagentsdk/factory-protocol";
import { FactoryLibrary } from "../src/workspace-library.ts";
import {
  attachmentSandboxPath,
  formatAttachmentsManifest,
  stageAttachmentsInSandbox,
  validateAttachmentRefs,
} from "../src/workspace-store-sandbox.ts";
import { executeCoordinatorTool } from "../src/coordinator-tools.ts";
import { formatAttachmentDigest } from "../src/coordinator-runner.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-attachments-"));
  tempDirs.push(dir);
  return dir;
}

async function makeSetup() {
  const dir = makeTempDir();
  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const factoryLibrary = new FactoryLibrary({ stateStore, artifactStore });
  const now = new Date().toISOString();
  const factory: FactoryRecord = await stateStore.createFactory({
    id: "ws-attach",
    name: "Attachments Factory",
    definitionMode: "auto",
    repos: [],
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  return { dir, stateStore, artifactStore, factoryLibrary, factory, now };
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function storeAttachment(
  factoryLibrary: FactoryLibrary,
  factoryId: string,
  path = "media/attachments/photo.png",
): Promise<AttachmentRef> {
  const result = await factoryLibrary.writeDocument({
    factoryId,
    path,
    content: PNG_BYTES,
    contentType: "image/png",
    authorKind: "human",
  });
  return {
    path: result.document.path,
    contentType: "image/png",
    sizeBytes: result.document.sizeBytes,
    filename: "photo.png",
  };
}

describe("attachments core pipeline", () => {
  test("validates attachment refs against the Factory Library and enforces caps", async () => {
    const { stateStore, factoryLibrary, factory } = await makeSetup();
    try {
      const attachment = await storeAttachment(factoryLibrary, factory.id);
      const valid = await validateAttachmentRefs([attachment], {
        factoryId: factory.id,
        factoryLibrary,
      });
      expect(valid).toEqual({ ok: true, attachments: [attachment] });

      const missing = await validateAttachmentRefs(
        [{ ...attachment, path: "media/attachments/missing.png" }],
        { factoryId: factory.id, factoryLibrary },
      );
      expect(missing.ok).toBe(false);

      const wrongSize = await validateAttachmentRefs(
        [{ ...attachment, sizeBytes: attachment.sizeBytes + 1 }],
        { factoryId: factory.id, factoryLibrary },
      );
      expect(wrongSize.ok).toBe(false);

      const wrongType = await validateAttachmentRefs(
        [{ ...attachment, contentType: "image/svg+xml" }],
        { factoryId: factory.id, factoryLibrary },
      );
      expect(wrongType.ok).toBe(false);

      const outsidePrefix = await validateAttachmentRefs(
        [{ ...attachment, path: "media/other/photo.png" }],
        { factoryId: factory.id, factoryLibrary },
      );
      expect(outsidePrefix.ok).toBe(false);

      const tooMany = await validateAttachmentRefs(
        Array.from({ length: 5 }, () => attachment),
        { factoryId: factory.id, factoryLibrary },
      );
      expect(tooMany.ok).toBe(false);
    } finally {
      stateStore.close();
    }
  });

  test("stages attachment blobs outside the checkout with a separate budget and skips missing ones", async () => {
    const { stateStore, factoryLibrary, factory } = await makeSetup();
    try {
      const attachment = await storeAttachment(factoryLibrary, factory.id);
      const missing: AttachmentRef = {
        path: "media/attachments/missing.png",
        contentType: "image/png",
        sizeBytes: PNG_BYTES.byteLength,
      };
      const putCalls: Array<Record<string, Uint8Array | string>> = [];
      const sandbox = {
        async putFiles(_handle: SandboxHandle, files: Record<string, Uint8Array | string>) {
          putCalls.push(files);
        },
      } as unknown as SandboxProvider;
      const handle: SandboxHandle = {
        sandboxId: "sandbox-1",
        providerId: "test",
        runId: "run-1",
        workspaceDir: "/tmp/sandbox/workspace",
        rootDir: "/tmp/sandbox",
      };

      const result = await stageAttachmentsInSandbox({
        sandbox,
        handle,
        factoryLibrary,
        factoryId: factory.id,
        attachments: [attachment, missing],
      });
      expect(result.staged).toHaveLength(1);
      expect(result.staged[0]!.sandboxPath).toBe(attachmentSandboxPath(attachment, handle.rootDir));
      expect(result.staged[0]!.sandboxPath).toContain("/tmp/sandbox/deepfactory/store/media/attachments/");
      expect(result.skipped).toEqual([{ path: missing.path, reason: "missing_blob" }]);
      const stagedBytes = putCalls[0]![result.staged[0]!.sandboxPath] as Uint8Array;
      expect(Array.from(stagedBytes)).toEqual(Array.from(PNG_BYTES));

      const manifest = formatAttachmentsManifest([attachment]);
      expect(manifest).toContain("Attached images (staged in the sandbox):");
      expect(manifest).toContain("media/attachments/photo.png");
      expect(manifest).toContain("(photo.png)");
    } finally {
      stateStore.close();
    }
  });

  test("round-trips attachments through SQLite store rows and Factory/Coordinator tools", async () => {
    const { stateStore, factoryLibrary, factory } = await makeSetup();
    try {
      const attachment = await storeAttachment(factoryLibrary, factory.id);

      const message = await stateStore.appendFactoryMessage({
        factoryId: factory.id,
        role: "user",
        content: "Please look at this",
        attachments: [attachment],
        createdAt: new Date().toISOString(),
      });
      expect(message.attachments).toEqual([attachment]);
      const messages = await stateStore.listFactoryMessages(factory.id);
      expect(messages.at(-1)?.attachments).toEqual([attachment]);

      const task = await stateStore.createTask({
        factoryId: factory.id,
        title: "Inspect screenshot",
        attachments: [attachment],
        createdAt: new Date().toISOString(),
      });
      expect(task.attachments).toEqual([attachment]);
      const updatedTask = await stateStore.updateTask(factory.id, task.id, {
        attachments: [],
        updatedAt: new Date().toISOString(),
      });
      expect(updatedTask?.attachments).toBeUndefined();

      const snapshotId = "snap-1";
      await stateStore.saveSnapshot({
        id: snapshotId,
        factoryName: "Attachments Factory",
        compiledIr: {} as never,
        createdAt: new Date().toISOString(),
      });
      await stateStore.createBlueprintRun({
        id: "task-bp-1",
        snapshotId,
        factoryId: factory.id,
        triggerSource: "api",
        prompt: "Check attachment",
        attachments: [attachment],
        status: "queued",
        scopeStack: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      expect((await stateStore.getBlueprintRun("task-bp-1"))?.attachments).toEqual([attachment]);
      await stateStore.updateBlueprintRun("task-bp-1", { attachments: [] });
      expect((await stateStore.getBlueprintRun("task-bp-1"))?.attachments).toBeUndefined();

      const created = await executeCoordinatorTool(
        {
          workspace: factory,
          stateStore,
          factoryLibrary,
          runEngine: {} as never,
          orchestrator: {} as never,
        },
        "create_task",
        { title: "From manager", attachments: [attachment] },
      );
      expect((created as { task: { attachments?: AttachmentRef[] } }).task.attachments).toEqual([
        attachment,
      ]);

      expect(formatAttachmentDigest([attachment])).toBe(
        " [attachments: photo.png (media/attachments/photo.png)]",
      );
    } finally {
      stateStore.close();
    }
  });
});
