import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@specfoundry/adapter-harness-mock";
import { LocalSandboxProvider } from "@specfoundry/adapter-sandbox-docker";
import { EnvSecretProvider } from "@specfoundry/adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@specfoundry/adapter-store-drizzle";
import { compileFactory } from "@specfoundry/spec";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-server-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ControlPlane HTTP & SSE API", () => {
  test("serves factory graph, runs full task -> gate -> score lifecycle, and enforces Sec-Fetch-Site", async () => {
    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");

    const store = new SqliteStateStore(join(dir, "state.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
    const eventBus = new ControlPlaneEventBus();
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
      onEvent: (taskId, event, meta) => {
        eventBus.publish({ type: "event", taskId, payload: { event, ...meta } });
      },
    });

    const handler = createControlPlaneHandler({
      factory: compiled.factory,
      stateStore: store,
      orchestrator,
      eventBus,
      runtimeInfo: {
        state: "sqlite",
        artifacts: "local-fs",
        secrets: "env",
        sandbox: "local",
        harnesses: ["claude-code", "codex", "mock"],
        defaultHarnessOverride: "mock",
      },
    });

    try {
      // 1. Health & factory graph
      const healthRes = await handler(new Request("http://127.0.0.1/api/health"));
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        factoryName: string;
        runtime?: { state: string; sandbox: string; harnesses: string[] };
      };
      expect(health.ok).toBe(true);
      expect(health.factoryName).toBe("acme-engineering");
      expect(health.runtime?.sandbox).toBe("local");
      expect(health.runtime?.harnesses).toContain("claude-code");

      const factoryRes = await handler(new Request("http://127.0.0.1/api/factory"));
      expect(factoryRes.status).toBe(200);
      const factoryPayload = (await factoryRes.json()) as {
        blueprintGraph: { nodes: Array<{ id: string }>; edges: Array<{ source: string; target: string }> };
      };
      expect(factoryPayload.blueprintGraph.nodes.map((n) => n.id)).toContain("spec");
      expect(factoryPayload.blueprintGraph.edges.some((e) => e.source === "triage" && e.target === "spec")).toBe(true);

      // 2. Cross-site POST refused, same-origin & headerless POST allowed
      const crossSiteRes = await handler(
        new Request("http://127.0.0.1/api/tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "cross-site",
          },
          body: JSON.stringify({ prompt: "Cross-site attempt" }),
        }),
      );
      expect(crossSiteRes.status).toBe(403);

      // 3. Create task -> pauses on schema_signoff gate
      const createRes = await handler(
        new Request("http://127.0.0.1/api/tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({
            prompt: "Add database schema migration for billing ledger",
          }),
        }),
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        task: { id: string; status: string };
        openGate: { id: string; gateName: string };
      };
      expect(created.task.status).toBe("waiting_on_gate");
      expect(created.openGate.gateName).toBe("schema_signoff");

      // 4. Gate inbox lists the open gate
      const gatesRes = await handler(new Request("http://127.0.0.1/api/gates"));
      const gatesPayload = (await gatesRes.json()) as {
        gates: Array<{ gate: { id: string; gateName: string } }>;
      };
      expect(gatesPayload.gates).toHaveLength(1);
      expect(gatesPayload.gates[0]!.gate.id).toBe(created.openGate.id);

      // 5. Approve gate via API -> task completes & scorer persists
      const respondRes = await handler(
        new Request(`http://127.0.0.1/api/gates/${created.openGate.id}/respond`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            answer: "approved",
            note: "Schema looks clean",
            answeredBy: "reviewer@acme.io",
          }),
        }),
      );
      expect(respondRes.status).toBe(200);
      const responded = (await respondRes.json()) as {
        task: { status: string };
        scores: Array<{ scorerName: string; passed: boolean }>;
      };
      expect(responded.task.status).toBe("completed");
      expect(responded.scores).toHaveLength(1);
      expect(responded.scores[0]!.passed).toBe(true);

      // 6. Task detail & Scores endpoint reflect completed state
      const detailRes = await handler(new Request(`http://127.0.0.1/api/tasks/${created.task.id}`));
      const detail = (await detailRes.json()) as {
        runs: Array<{ stageName: string }>;
        events: unknown[];
        scores: unknown[];
      };
      expect(detail.runs.map((r) => r.stageName)).toEqual([
        "triage",
        "spec",
        "implement",
        "handoff",
      ]);
      expect(detail.events.length).toBeGreaterThan(5);
      expect(detail.scores).toHaveLength(1);

      const scoresRes = await handler(new Request("http://127.0.0.1/api/scores"));
      const scoresPayload = (await scoresRes.json()) as {
        summary: { total: number; passed: number; passRate: number };
      };
      expect(scoresPayload.summary.total).toBe(1);
      expect(scoresPayload.summary.passed).toBe(1);
      expect(scoresPayload.summary.passRate).toBe(1);

      // 7. SSE stream sends initial connected event
      const sseRes = await handler(new Request("http://127.0.0.1/api/events/stream"));
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      expect(text).toContain("event: connected");
      await reader.cancel();
    } finally {
      store.close();
    }
  });
});
