import type { ArtifactStore, SandboxHandle, SandboxProvider } from "@deepagentsdk/factory-protocol";

export interface CheckpointBundle {
  version: 1;
  blueprintRunId: string;
  runId: string;
  workerName: string;
  stageName?: string;
  sessionId?: string;
  /** Map of sandbox path -> base64-encoded file bytes. */
  files: Record<string, string>;
  createdAt: string;
}

export async function saveRunCheckpoint(
  artifacts: ArtifactStore,
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  paths: string[],
  meta: {
    blueprintRunId: string;
    runId: string;
    workerName: string;
    stageName?: string;
    sessionId?: string;
  },
): Promise<string> {
  const extracted = paths.length > 0 ? await sandbox.getFiles(handle, paths) : {};
  const files: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(extracted)) {
    files[path] = Buffer.from(bytes).toString("base64");
  }

  const bundle: CheckpointBundle = {
    version: 1,
    blueprintRunId: meta.blueprintRunId,
    runId: meta.runId,
    workerName: meta.workerName,
    ...(meta.stageName ? { stageName: meta.stageName } : {}),
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    files,
    createdAt: new Date().toISOString(),
  };

  const key = `checkpoints/${meta.blueprintRunId}/${meta.runId}.json`;
  const encoded = new TextEncoder().encode(JSON.stringify(bundle));
  await artifacts.put(key, encoded, { contentType: "application/json" });
  return key;
}

export async function restoreRunCheckpoint(
  artifacts: ArtifactStore,
  sandbox: SandboxProvider,
  handle: SandboxHandle,
  checkpointKey: string,
): Promise<CheckpointBundle | null> {
  const raw = await artifacts.get(checkpointKey);
  if (!raw) return null;

  const bundle = JSON.parse(new TextDecoder().decode(raw)) as CheckpointBundle;
  const files: Record<string, Uint8Array> = {};
  for (const [path, b64] of Object.entries(bundle.files)) {
    files[path] = new Uint8Array(Buffer.from(b64, "base64"));
  }
  if (Object.keys(files).length > 0) {
    await sandbox.putFiles(handle, files);
  }
  return bundle;
}
