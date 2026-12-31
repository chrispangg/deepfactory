import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import type {
  ArtifactStore,
  HarnessAdapter,
  SandboxProvider,
  SecretProvider,
} from "./ports.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Protocol conformance failure: ${message}`);
  }
}

/**
 * Verifies any SandboxProvider implementation (local Docker, Azure ACA Sandboxes, K8s, Rust runnerd)
 * upholds the portable contract: runner resolution, file staging/extraction, streaming exec, and cleanup.
 */
export async function assertSandboxProviderConformance(
  provider: SandboxProvider,
  sampleRunner: ResolvedRunner,
): Promise<void> {
  assert(provider.id.trim().length > 0, "SandboxProvider.id must be non-empty");
  assert(
    provider.capabilities.supportedOs.length > 0,
    "SandboxProvider.capabilities.supportedOs must declare at least one OS",
  );

  const target = await provider.resolveRunner(sampleRunner);
  assert(target.providerId === provider.id, "resolveRunner must return matching providerId");
  assert(target.runnerHash === sampleRunner.runnerHash, "resolveRunner must preserve runnerHash");
  assert(target.targetRef.trim().length > 0, "resolveRunner must return a non-empty targetRef");

  const handle = await provider.allocate({
    blueprintRunId: "conformance-task",
    runId: "conformance-run",
    target,
    env: { DEEPFACTORY_CONFORMANCE: "1" },
  });

  try {
    assert(handle.sandboxId.trim().length > 0, "allocate must return non-empty sandboxId");

    // Round-trip file transfer (must work without host bind mounts)
    const testPath = `${handle.workspaceDir}/.specfoundry-conformance.txt`;
    const payload = "hello-deepfactory-conformance";
    await provider.putFiles(handle, { [testPath]: payload });

    const extracted = await provider.getFiles(handle, [testPath]);
    const rawBytes = extracted[testPath];
    assert(rawBytes instanceof Uint8Array, "getFiles must return Uint8Array for staged file");
    const decoded = new TextDecoder().decode(rawBytes);
    assert(decoded === payload, `getFiles round-trip mismatch: expected '${payload}', got '${decoded}'`);

    // Streaming command execution must emit exit code
    let sawExit = false;
    let exitCode = -1;
    for await (const chunk of provider.execStream(handle, { cmd: ["echo", "ok"] })) {
      if (chunk.stream === "exit") {
        sawExit = true;
        exitCode = chunk.code;
      }
    }
    assert(sawExit, "execStream must emit an 'exit' chunk");
    assert(exitCode === 0, `execStream echo command expected exit 0, got ${exitCode}`);
  } finally {
    await provider.release(handle);
  }
}

/**
 * Verifies any HarnessAdapter implementation (claude-code, codex, cursor-cli, mock)
 * stages non-empty config deterministically, builds fresh & resume commands, and parses events.
 */
export async function assertHarnessAdapterConformance(
  adapter: HarnessAdapter,
  sampleLines: string[],
): Promise<void> {
  assert(adapter.type.trim().length > 0, "HarnessAdapter.type must be non-empty");
  assert(Array.isArray(adapter.sessionStatePaths), "sessionStatePaths must be an array");

  const staged1 = adapter.buildStagedFiles({
    systemPrompt: "You are a conformance worker.",
    skills: [
      {
        name: "alpha",
        scope: "factory",
        relativePath: "skills/alpha/SKILL.md",
        content: "# Alpha",
      },
    ],
    mcpServers: {
      linear: { url: "https://mcp.linear.app/sse" },
    },
  });
  const staged2 = adapter.buildStagedFiles({
    systemPrompt: "You are a conformance worker.",
    skills: [
      {
        name: "alpha",
        scope: "factory",
        relativePath: "skills/alpha/SKILL.md",
        content: "# Alpha",
      },
    ],
    mcpServers: {
      linear: { url: "https://mcp.linear.app/sse" },
    },
  });

  // Deterministic staging is required for LLM prompt-cache warmth
  assert(
    JSON.stringify(staged1) === JSON.stringify(staged2),
    "buildStagedFiles must be deterministic across identical inputs",
  );

  const freshCmd = adapter.buildCommand({
    prompt: "Run checks",
    model: "test-model",
    authEnv: { API_KEY: "dummy" },
  });
  assert(freshCmd.cmd.length > 0, "buildCommand must return a non-empty cmd array");

  const resumeCmd = adapter.buildCommand({
    prompt: "Continue after gate",
    model: "test-model",
    resumeSessionId: "sess-123",
    authEnv: { API_KEY: "dummy" },
  });
  assert(resumeCmd.cmd.length > 0, "buildCommand with resumeSessionId must return a non-empty cmd");

  const parsedEvents = sampleLines
    .map((line) => adapter.parseOutputLine(line))
    .filter((ev) => ev !== null);
  assert(
    parsedEvents.length > 0,
    "parseOutputLine must parse at least one NormalizedEvent from sampleLines",
  );
}

/**
 * Verifies any ArtifactStore implementation (Local FS, Azure Blob, S3).
 */
export async function assertArtifactStoreConformance(store: ArtifactStore): Promise<void> {
  const key = `conformance/${Date.now()}/checkpoint.bin`;
  const data = new TextEncoder().encode("checkpoint-payload");

  assert((await store.exists(key)) === false, "exists must be false before put");
  assert((await store.get(key)) === null, "get must return null for missing key");

  const ref = await store.put(key, data, { contentType: "application/octet-stream" });
  assert(ref.key === key, "put must return matching key");
  assert(ref.sizeBytes === data.byteLength, "put must report exact sizeBytes");
  assert((await store.exists(key)) === true, "exists must be true after put");

  const loaded = await store.get(key);
  assert(loaded !== null, "get must return stored bytes");
  assert(
    new TextDecoder().decode(loaded) === "checkpoint-payload",
    "get must return exact bytes written by put",
  );

  await store.delete(key);
  assert((await store.exists(key)) === false, "exists must be false after delete");
}

/**
 * Verifies any SecretProvider implementation resolves requested secret names cleanly.
 */
export async function assertSecretProviderConformance(
  provider: SecretProvider,
  knownSecretName: string,
): Promise<void> {
  assert(provider.id.trim().length > 0, "SecretProvider.id must be non-empty");
  const resolved = await provider.resolve([knownSecretName], {
    factoryName: "conformance-factory",
    workerName: "implementer",
    purpose: "worker",
  });
  assert(
    typeof resolved[knownSecretName] === "string" && resolved[knownSecretName]!.length > 0,
    `SecretProvider must resolve known secret '${knownSecretName}'`,
  );
  // Requesting an empty list must return an empty object without throwing
  const empty = await provider.resolve([], {
    factoryName: "conformance-factory",
    purpose: "worker",
  });
  assert(Object.keys(empty).length === 0, "SecretProvider.resolve([]) must return {}");
}
