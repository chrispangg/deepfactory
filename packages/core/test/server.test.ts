import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import { compileFactory } from "@deepagentsdk/factory-spec";
import { seedTestAccounts } from "./auth-helpers.ts";
import {
  BlueprintOrchestrator,
  ControlPlaneEventBus,
  createControlPlaneHandler,
  type BlueprintRunListItem,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-server-test-"));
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
      onEvent: (blueprintRunId, event, meta) => {
        eventBus.publish({ type: "event", blueprintRunId, payload: { event, ...meta } });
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
      expect(createRes.headers.get("deprecation")).toBe("true");
      expect(createRes.headers.get("link")).toContain("/api/v1/runs");
      const created = (await createRes.json()) as {
        task: {
          id: string;
          status: string;
          factoryId?: string;
          workspaceId?: string;
          definitionSource?: unknown;
          factorySource?: unknown;
        };
        openGate: { id: string; gateName: string; blueprintRunId?: string; taskId?: string };
      };
      expect(created.task.factoryId).toBe(created.task.workspaceId);
      expect(created.openGate.blueprintRunId).toBe(created.openGate.taskId);
      expect(created.task.status).toBe("waiting_on_gate");
      expect(created.openGate.gateName).toBe("schema_signoff");

      // 4. Gate inbox lists the open gate
      const gatesRes = await handler(new Request("http://127.0.0.1/api/gates"));
      const gatesPayload = (await gatesRes.json()) as {
        gates: Array<{ gate: { id: string; gateName: string } }>;
      };
      expect(gatesPayload.gates).toHaveLength(1);
      expect(gatesPayload.gates[0]!.gate.id).toBe(created.openGate.id);

      // 4b. Task detail and session routes expose the worker conversations.
      const sessionDetailRes = await handler(new Request(`http://127.0.0.1/api/tasks/${created.task.id}`));
      expect(sessionDetailRes.status).toBe(200);
      const sessionDetail = (await sessionDetailRes.json()) as {
        runs: Array<{ id: string; sessionId?: string }>;
        sessions?: Array<{ id: string; workerName: string; isRoot?: boolean; stageNames: string[] }>;
      };
      expect(sessionDetail.sessions?.length).toBeGreaterThan(0);
      expect(sessionDetail.sessions?.[0]?.isRoot).toBe(true);
      expect(sessionDetail.runs.every((run) => Boolean(run.sessionId))).toBe(true);
      const workerSession = sessionDetail.sessions?.find((session) => !session.isRoot);
      expect(workerSession?.stageNames).toEqual(["triage", "spec"]);

      for (const path of [
        `/api/tasks/${created.task.id}/sessions`,
        `/api/v1/tasks/${created.task.id}/sessions`,
      ]) {
        const sessionsRes = await handler(new Request(`http://127.0.0.1${path}`));
        expect(sessionsRes.status).toBe(200);
        const payload = (await sessionsRes.json()) as { sessions: Array<{ id: string }> };
        expect(payload.sessions.map((session) => session.id)).toEqual(
          sessionDetail.sessions?.map((session) => session.id) ?? [],
        );
      }
      for (const path of [
        `/api/sessions/${workerSession!.id}`,
        `/api/v1/sessions/${workerSession!.id}`,
      ]) {
        const sessionRes = await handler(new Request(`http://127.0.0.1${path}`));
        expect(sessionRes.status).toBe(200);
        const payload = (await sessionRes.json()) as {
          session: { id: string };
          runs: Array<{ id: string }>;
          gates: unknown[];
        };
        expect(payload.session.id).toBe(workerSession!.id);
        expect(payload.runs.map((run) => run.id)).toEqual(
          sessionDetail.runs.filter((run) => run.sessionId === workerSession!.id).map((run) => run.id),
        );
        expect(payload.gates).toHaveLength(1);
      }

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
        stages: BlueprintRunListItem["stages"];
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

      const listRes = await handler(new Request("http://127.0.0.1/api/tasks"));
      const { tasks } = (await listRes.json()) as { tasks: BlueprintRunListItem[] };
      expect(detail.stages).toEqual(tasks[0]!.stages);
      expect(tasks[0]!.stages.map(({ name, status }) => [name, status])).toEqual([
        ["triage", "succeeded"],
        ["spec", "succeeded"],
        ["implement", "succeeded"],
        ["handoff", "succeeded"],
      ]);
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

  test("serves Next.js static export routes, immutable assets, docs 404s, and blocks path traversal", async () => {
    const dir = makeTempDir();
    const staticDir = join(dir, "web-out");
    const siblingDir = join(dir, "web-out-evil");
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(dir, "secret.txt"), "top-secret");
    writeFileSync(join(siblingDir, "secret.txt"), "sibling-secret");

    mkdirSync(join(staticDir, "docs"), { recursive: true });
    mkdirSync(join(staticDir, "api"), { recursive: true });
    mkdirSync(join(staticDir, "_next", "static", "chunks"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<html><body>home</body></html>");
    writeFileSync(join(staticDir, "runs.html"), "<html><body>runs-page</body></html>");
    writeFileSync(join(staticDir, "docs", "index.html"), "<html><body>docs-home</body></html>");
    writeFileSync(
      join(staticDir, "docs", "quickstart.html"),
      "<html><body>docs-quickstart</body></html>",
    );
    writeFileSync(join(staticDir, "api", "search"), '{"indexes":[]}');
    writeFileSync(join(staticDir, "llms.txt"), "# DeepFactory Docs\n");
    writeFileSync(join(staticDir, "404.html"), "<html><body>custom-404</body></html>");
    writeFileSync(
      join(staticDir, "_next", "static", "chunks", "app.js"),
      "console.log('deepfactory');",
    );
    writeFileSync(join(staticDir, "robots.txt"), "User-agent: *\nAllow: /\n");
    writeFileSync(join(staticDir, "site.webmanifest"), '{"name":"DeepFactory"}');

    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const store = new SqliteStateStore(join(dir, "state.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });

    try {
      const handler = createControlPlaneHandler({
        orchestrator,
        factory: compiled.factory,
        stateStore: store,
        staticDir,
      });

      // Root route
      const homeRes = await handler(new Request("http://127.0.0.1/"));
      expect(homeRes.status).toBe(200);
      expect(homeRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await homeRes.text()).toContain("home");

      // Clean Next.js static export HTML routing (/runs and /runs/)
      const runsRes = await handler(new Request("http://127.0.0.1/runs"));
      expect(runsRes.status).toBe(200);
      expect(runsRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await runsRes.text()).toContain("runs-page");

      const runsSlashRes = await handler(new Request("http://127.0.0.1/runs/"));
      expect(runsSlashRes.status).toBe(200);
      expect(await runsSlashRes.text()).toContain("runs-page");

      // Directory index & nested HTML pages
      const docsHomeRes = await handler(new Request("http://127.0.0.1/docs"));
      expect(docsHomeRes.status).toBe(200);
      expect(await docsHomeRes.text()).toContain("docs-home");

      const docsQuickstartRes = await handler(new Request("http://127.0.0.1/docs/quickstart"));
      expect(docsQuickstartRes.status).toBe(200);
      expect(await docsQuickstartRes.text()).toContain("docs-quickstart");

      // Missing /docs/* page returns HTTP 404 with 404.html instead of SPA fallback
      const missingDocRes = await handler(new Request("http://127.0.0.1/docs/does-not-exist"));
      expect(missingDocRes.status).toBe(404);
      expect(missingDocRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await missingDocRes.text()).toContain("custom-404");

      // Immutable cache headers for /_next/static/*
      const chunkRes = await handler(new Request("http://127.0.0.1/_next/static/chunks/app.js"));
      expect(chunkRes.status).toBe(200);
      expect(chunkRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(chunkRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

      // Missing static assets return 404 instead of index.html
      const missingAssetRes = await handler(
        new Request("http://127.0.0.1/_next/static/chunks/missing.js"),
      );
      expect(missingAssetRes.status).toBe(404);

      // Expanded MIME types & static Fumadocs search/llms endpoints
      const searchRes = await handler(new Request("http://127.0.0.1/api/search"));
      expect(searchRes.status).toBe(200);
      expect(searchRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await searchRes.text()).toBe('{"indexes":[]}');

      const llmsRes = await handler(new Request("http://127.0.0.1/llms.txt"));
      expect(llmsRes.status).toBe(200);
      expect(llmsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await llmsRes.text()).toContain("DeepFactory Docs");

      const robotsRes = await handler(new Request("http://127.0.0.1/robots.txt"));
      expect(robotsRes.status).toBe(200);
      expect(robotsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");

      const manifestRes = await handler(new Request("http://127.0.0.1/site.webmanifest"));
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");

      // Path traversal blocked (percent-encoded slash + sibling prefix traversal)
      const encodedTraversalRes = await handler(
        new Request("http://127.0.0.1/%2e%2e%2fsecret.txt"),
      );
      expect(encodedTraversalRes.status).toBe(403);

      const siblingTraversalRes = await handler(
        new Request("http://127.0.0.1/%2e%2e%2fweb-out-evil%2fsecret.txt"),
      );
      expect(siblingTraversalRes.status).toBe(403);

      const badEncodingRes = await handler(new Request("http://127.0.0.1/%E0%A4%A"));
      expect(badEncodingRes.status).toBe(400);

      // Unknown non-docs, non-asset route falls back to SPA index.html
      const spaFallbackRes = await handler(new Request("http://127.0.0.1/some-client-view"));
      expect(spaFallbackRes.status).toBe(200);
      expect(await spaFallbackRes.text()).toContain("home");

      // Missing /docs/* page without 404.html still returns plain 404
      rmSync(join(staticDir, "404.html"));
      const plainMissingDocRes = await handler(new Request("http://127.0.0.1/docs/still-missing"));
      expect(plainMissingDocRes.status).toBe(404);
      expect(await plainMissingDocRes.text()).toBe("Not Found");
    } finally {
      store.close();
    }
  });
});

describe("the model gateway on the server's public path", () => {
  test("forwards /model-gateway requests to the run engine without the Control Plane's API key", async () => {
    const dir = makeTempDir();
    const compiled = compileFactory(SAMPLE_FACTORY);
    if (!compiled.ok) throw new Error("Expected sample-factory to compile");
    const store = new SqliteStateStore(join(dir, "state.db"));
    const artifacts = new LocalFsArtifactStore(join(dir, "artifacts"));
    const orchestrator = new BlueprintOrchestrator({
      stateStore: store,
      artifactStore: artifacts,
      sandboxProvider: new LocalSandboxProvider(),
      secretProvider: new EnvSecretProvider({}),
      harnesses: { mock: new MockHarnessAdapter() },
      forceHarnessType: "mock",
    });
    let asked: string | undefined;
    const runEngine = {
      getFactoryLibrary: () => null,
      getCodeForge: () => [],
      getMultiAgentMcpConfig: () => undefined,
      handleModelGatewayRequest: async (req: Request) => {
        asked = new URL(req.url).pathname;
        return Response.json({ error: "This token doesn't belong to this run." }, { status: 401 });
      },
    };

    try {
      const handler = createControlPlaneHandler({
        factory: compiled.factory,
        stateStore: store,
        orchestrator,
        runEngine: runEngine as unknown as Parameters<typeof createControlPlaneHandler>[0]["runEngine"],
        auth: { enabled: true },
      });

      const gatewayRes = await handler(
        new Request("http://127.0.0.1/model-gateway/abc123/main/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer model_run_nope" },
          body: "{}",
        }),
      );
      expect(gatewayRes.status).toBe(401);
      expect(asked).toBe("/model-gateway/abc123/main/chat/completions");

      // The Control Plane's own API still asks for its key.
      const apiRes = await handler(new Request("http://127.0.0.1/api/v1/runs"));
      expect(apiRes.status).toBe(401);
    } finally {
      store.close();
    }
  });
});
