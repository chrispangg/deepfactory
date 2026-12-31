import { describe, test } from "bun:test";
import type { ResolvedRunner } from "@deepagentsdk/factory-spec";
import {
  assertArtifactStoreConformance,
  assertHarnessAdapterConformance,
  assertSandboxProviderConformance,
  assertSecretProviderConformance,
  type ArtifactStore,
  type ExecStreamChunk,
  type HarnessAdapter,
  type NormalizedEvent,
  type SandboxHandle,
  type SandboxProvider,
  type SecretProvider,
} from "../src/index.ts";

class InMemorySandboxProvider implements SandboxProvider {
  readonly id = "in-memory-test";
  readonly capabilities = {
    supportedOs: ["linux"] as Array<"linux">,
    networkPolicyEnforcement: "strict" as const,
    supportsLiveExec: true,
  };
  private files = new Map<string, Map<string, Uint8Array>>();

  async resolveRunner(runner: ResolvedRunner) {
    return {
      providerId: this.id,
      runnerName: runner.name,
      runnerHash: runner.runnerHash,
      targetRef: runner.linux?.dockerImage ?? "memory:latest",
    };
  }

  async allocate(req: { blueprintRunId?: string; runId: string }): Promise<SandboxHandle> {
    const sandboxId = `sb-${req.runId}`;
    this.files.set(sandboxId, new Map());
    return {
      sandboxId,
      providerId: this.id,
      blueprintRunId: req.blueprintRunId,
      runId: req.runId,
      workspaceDir: "/workspace",
    };
  }

  async putFiles(handle: SandboxHandle, files: Record<string, Uint8Array | string>) {
    const store = this.files.get(handle.sandboxId)!;
    for (const [k, v] of Object.entries(files)) {
      store.set(k, typeof v === "string" ? new TextEncoder().encode(v) : v);
    }
  }

  async getFiles(handle: SandboxHandle, paths: string[]) {
    const store = this.files.get(handle.sandboxId)!;
    const out: Record<string, Uint8Array> = {};
    for (const p of paths) {
      const val = store.get(p);
      if (val) out[p] = val;
    }
    return out;
  }

  async *execStream(_handle: SandboxHandle, req: { cmd: string[] }): AsyncIterable<ExecStreamChunk> {
    yield { stream: "stdout", data: req.cmd.slice(1).join(" ") + "\n" };
    yield { stream: "exit", code: 0 };
  }

  async release(handle: SandboxHandle) {
    this.files.delete(handle.sandboxId);
  }
}

class InMemoryHarnessAdapter implements HarnessAdapter {
  readonly type = "mock";
  readonly sessionStatePaths = ["/home/agent/.mock-session"];

  buildStagedFiles(ctx: { systemPrompt: string }) {
    return {
      "/run/factory/system.md": ctx.systemPrompt,
    };
  }

  buildCommand(req: { prompt: string; resumeSessionId?: string; authEnv: Record<string, string> }) {
    const args = ["mock-cli", "--prompt", req.prompt];
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    return { cmd: args, env: req.authEnv };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    try {
      return JSON.parse(line) as NormalizedEvent;
    } catch {
      return null;
    }
  }
}

class InMemoryArtifactStore implements ArtifactStore {
  readonly id = "in-memory-artifacts";
  private blobs = new Map<string, Uint8Array>();

  async put(key: string, data: Uint8Array) {
    this.blobs.set(key, data);
    return { key, sizeBytes: data.byteLength };
  }

  async get(key: string) {
    return this.blobs.get(key) ?? null;
  }

  async exists(key: string) {
    return this.blobs.has(key);
  }

  async delete(key: string) {
    this.blobs.delete(key);
  }
}

class InMemorySecretProvider implements SecretProvider {
  readonly id = "in-memory-secrets";
  constructor(private readonly map: Record<string, string>) {}

  async resolve(names: string[]) {
    const out: Record<string, string> = {};
    for (const n of names) {
      if (n in this.map) out[n] = this.map[n]!;
    }
    return out;
  }
}

describe("packages/protocol conformance suites", () => {
  test("SandboxProvider conformance suite passes on reference implementation", async () => {
    await assertSandboxProviderConformance(new InMemorySandboxProvider(), {
      name: "linux-standard",
      os: "linux",
      linux: { dockerImage: "node:22-bookworm" },
      capabilities: { computerUse: false },
      setupCommands: [],
      runnerHash: "abcd1234ef567890",
    });
  });

  test("HarnessAdapter conformance suite passes on reference implementation", async () => {
    await assertHarnessAdapterConformance(new InMemoryHarnessAdapter(), [
      JSON.stringify({ kind: "session_init", sessionId: "s-1", harnessType: "mock" }),
      JSON.stringify({ kind: "assistant_text", text: "Done." }),
    ]);
  });

  test("ArtifactStore conformance suite passes on reference implementation", async () => {
    await assertArtifactStoreConformance(new InMemoryArtifactStore());
  });

  test("SecretProvider conformance suite passes on reference implementation", async () => {
    await assertSecretProviderConformance(
      new InMemorySecretProvider({ TEST_TOKEN: "secret-val" }),
      "TEST_TOKEN",
    );
  });
});
