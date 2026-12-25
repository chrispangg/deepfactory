import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MockHarnessAdapter } from "@deepagentsdk/factory-adapter-harness-mock";
import { LocalSandboxProvider } from "@deepagentsdk/factory-adapter-sandbox-docker";
import { EnvSecretProvider } from "@deepagentsdk/factory-adapter-secrets-env";
import { LocalFsArtifactStore, SqliteStateStore } from "@deepagentsdk/factory-adapter-store-drizzle";
import type {
  HarnessAdapter,
  HarnessCommandRequest,
  HarnessCommandSpec,
  HarnessStageContext,
  WorkspaceMessageRecord,
  WorkspaceRecord,
} from "@deepagentsdk/factory-protocol";
import { compileFactory } from "@deepagentsdk/factory-spec";
import {
  AnthropicCoordinatorLlmClient,
  BlueprintOrchestrator,
  CloudAgentRunEngine,
  ControlPlaneEventBus,
  CoordinatorLoop,
  createCoordinatorTurnRunner,
  DirectCoordinatorTurnRunner,
  executeCoordinatorTool,
  getSpendingDay,
  MockCoordinatorLlmClient,
  MULTI_AGENT_MCP_SERVER_NAME,
  OpenAICoordinatorLlmClient,
  parseCompactedThroughSeq,
  parseRuntimeYaml,
  resolveCoordinatorLlmClient,
  RunWorkerPool,
  SecretRedactor,
  startControlPlaneServer,
  UsageLimits,
  verifyRunScopedToken,
  type CoordinatorLlmClient,
  type CoordinatorLlmRequest,
  type CoordinatorLlmResponse,
} from "../src/index.ts";

const SAMPLE_FACTORY = resolve(import.meta.dir, "../../../examples/sample-factory");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createEnv(opts?: {
  debounceMs?: number;
  secrets?: Record<string, string>;
  budgets?: {
    maxRunCostUsd?: number;
    maxRunTokens?: number;
    maxTaskCostUsd?: number;
    maxTaskTokens?: number;
    repos?: { maxTaskTokens?: number; maxTaskCostUsd?: number; maxDayCostUsd?: number };
  };
}) {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-coord-runner-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const compiled = compileFactory(SAMPLE_FACTORY);
  if (!compiled.ok) throw new Error("Expected sample-factory to compile");

  const stateStore = new SqliteStateStore(join(dir, "state.db"));
  cleanups.push(() => stateStore.close());
  const artifactStore = new LocalFsArtifactStore(join(dir, "artifacts"));
  const sandboxProvider = new LocalSandboxProvider({ baseTempDir: join(dir, "sandboxes") });
  const secretProvider = new EnvSecretProvider({ env: opts?.secrets ?? {} });
  const harnesses: Record<string, HarnessAdapter> = { mock: new MockHarnessAdapter() };
  const usageLimits = new UsageLimits({ stateStore, budgets: opts?.budgets });

  const runEngine = new CloudAgentRunEngine({
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    forceHarnessType: "mock",
    concurrency: 4,
    coordinatorDebounceMs: opts?.debounceMs ?? 80,
    budgets: opts?.budgets,
  });

  const orchestrator = new BlueprintOrchestrator({
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    runEngine,
    forceHarnessType: "mock",
    coordinatorDebounceMs: opts?.debounceMs ?? 80,
  });

  return {
    dir,
    factory: compiled.factory,
    stateStore,
    artifactStore,
    sandboxProvider,
    secretProvider,
    harnesses,
    usageLimits,
    runEngine,
    orchestrator,
  };
}

async function createWorkspace(
  stateStore: SqliteStateStore,
  overrides: Partial<WorkspaceRecord> & { id: string },
): Promise<WorkspaceRecord> {
  const now = new Date().toISOString();
  return stateStore.createWorkspace({
    id: overrides.id,
    name: overrides.name ?? `Workspace ${overrides.id}`,
    goal: overrides.goal,
    instructions: overrides.instructions,
    factoryChoice: overrides.factoryChoice ?? "auto",
    factoryName: overrides.factoryName,
    factorySource: overrides.factorySource,
    repos: overrides.repos ?? [{ codeForge: "github", owner: "acme-eng", name: "storefront", baseBranch: "main" }],
    status: overrides.status ?? "active",
    sessionSummary: overrides.sessionSummary,
    createdAt: now,
    updatedAt: now,
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe("Coordinator Turn Runner (PR 1.3)", () => {
  test("OpenAI-compatible multi-round tool calling against mock HTTP server (OpenRouter/DeepSeek format)", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, {
      id: "ws-openai-loop",
      goal: "Ship retry backoff",
    });

    const userMsg = await env.stateStore.appendWorkspaceMessage({
      workspaceId: ws.id,
      role: "user",
      content: "Spawn an implementer to add retry backoff and check current workspace runs.",
      createdAt: new Date().toISOString(),
    });
    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { messageId: userMsg.id, content: userMsg.content },
      createdAt: new Date().toISOString(),
    }))!;

    const receivedRequests: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = [];
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        receivedRequests.push({
          path: new URL(req.url).pathname,
          auth: req.headers.get("authorization"),
          body,
        });

        if (receivedRequests.length === 1) {
          return Response.json({
            id: "chatcmpl-1",
            model: "deepseek/deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_spawn_1",
                      type: "function",
                      function: {
                        name: "spawn_worker_run",
                        arguments: JSON.stringify({
                          worker: "implementer",
                          prompt: "Implement exponential retry backoff",
                          title: "Retry backoff",
                        }),
                      },
                    },
                    {
                      id: "call_list_2",
                      type: "function",
                      function: {
                        name: "list_workspace_runs",
                        arguments: JSON.stringify({ limit: 5 }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 320, completion_tokens: 45, cost: 0.0012 },
          });
        }

        return Response.json({
          id: "chatcmpl-2",
          model: "deepseek/deepseek-v4.1-flash",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Launched the implementer run for retry backoff and confirmed workspace status.",
              },
            },
          ],
          usage: { prompt_tokens: 510, completion_tokens: 28, cost: 0.0018 },
        });
      },
    });
    cleanups.push(() => mockServer.stop(true));

    // Pass baseUrl ending in /v1 to confirm no double /v1/v1 path occurs
    const llmClient = new OpenAICoordinatorLlmClient({
      apiKey: "or-test-key-123456",
      baseUrl: `http://127.0.0.1:${mockServer.port}/v1`,
      defaultModel: "deepseek/deepseek-v4.1-flash",
    });

    const broadcasted: WorkspaceMessageRecord[] = [];
    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient,
      getFactory: () => env.factory,
      onMessageUpdated: (msg) => broadcasted.push(msg),
    });

    const result = await runner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "test-lease",
    });

    expect(receivedRequests).toHaveLength(2);
    expect(receivedRequests[0]!.path).toBe("/v1/chat/completions");
    expect(receivedRequests[0]!.auth).toBe("Bearer or-test-key-123456");
    // OpenAI-compatible non-openai.com endpoints receive `max_tokens` (DeepSeek/OpenRouter compatibility)
    expect(receivedRequests[0]!.body.max_tokens).toBeNumber();
    expect(receivedRequests[0]!.body.max_completion_tokens).toBeUndefined();

    // Round 2 includes both tool responses with matching tool_call_id
    const round2Messages = receivedRequests[1]!.body.messages as Array<Record<string, unknown>>;
    const toolMsgs = round2Messages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(["call_spawn_1", "call_list_2"]);

    // Verify persisted assistant message, tool call summaries, usage & broadcast
    expect(result.assistantMessage).toBeDefined();
    expect(result.assistantMessage!.role).toBe("assistant");
    expect(result.assistantMessage!.content).toContain("Launched the implementer run");
    expect(result.assistantMessage!.triggerEventIds).toEqual([ev.id]);
    expect(result.assistantMessage!.toolCalls).toHaveLength(2);
    expect(result.usage?.inputTokens).toBe(830);
    expect(result.usage?.outputTokens).toBe(73);
    expect(result.usage?.costUsd).toBeCloseTo(0.003, 5);
    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]!.id).toBe(result.assistantMessage!.id);

    // Verify real workspace run was created by the tool call
    const runs = await env.stateStore.listRuns({ workspaceId: ws.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.workerName).toBe("implementer");
    expect(runs[0]!.title).toBe("Retry backoff");
  });

  test("OpenAI official api.openai.com host sends max_completion_tokens", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    let capturedUrl = "";
    const client = new OpenAICoordinatorLlmClient({
      apiKey: "sk-openai-test-key",
      baseUrl: "https://api.openai.com",
      defaultModel: "gpt-6-luna",
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          model: "gpt-6-luna",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Ready." } }],
          usage: { prompt_tokens: 40, completion_tokens: 5 },
        });
      },
    });

    const res = await client.chat({
      system: "System",
      messages: [{ role: "user", content: "Hello" }],
      tools: [],
    });

    expect(capturedUrl).toBe("https://api.openai.com/v1/chat/completions");
    expect(capturedBody?.max_completion_tokens).toBeNumber();
    expect(capturedBody?.max_tokens).toBeUndefined();
    expect(res.text).toBe("Ready.");
  });

  test("Anthropic Messages API multi-round tool calling groups consecutive tool_result blocks and recovers from tool errors", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-anthropic-loop" });

    const userMsg = await env.stateStore.appendWorkspaceMessage({
      workspaceId: ws.id,
      role: "user",
      content: "Start a run and stop nonexistent run-missing.",
      createdAt: new Date().toISOString(),
    });
    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { messageId: userMsg.id, content: userMsg.content },
      createdAt: new Date().toISOString(),
    }))!;

    const requests: Array<{
      path: string;
      apiKey: string | null;
      version: string | null;
      body: Record<string, unknown>;
    }> = [];
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({
          path: new URL(req.url).pathname,
          apiKey: req.headers.get("x-api-key"),
          version: req.headers.get("anthropic-version"),
          body,
        });

        if (requests.length === 1) {
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-haiku-4-5",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "Checking and dispatching now." },
              {
                type: "tool_use",
                id: "toolu_1",
                name: "spawn_worker_run",
                input: { prompt: "Add health check metric", worker: "implementer" },
              },
              {
                type: "tool_use",
                id: "toolu_2",
                name: "stop_worker_run",
                input: { runId: "run-missing" },
              },
            ],
            usage: { input_tokens: 250, output_tokens: 60 },
          });
        }

        return Response.json({
          id: "msg_2",
          type: "message",
          role: "assistant",
          model: "claude-haiku-4-5",
          stop_reason: "end_turn",
          content: [
            {
              type: "text",
              text: "Spawned the health check worker; run-missing was not found so nothing needed to be stopped.",
            },
          ],
          usage: { input_tokens: 420, output_tokens: 35 },
        });
      },
    });
    cleanups.push(() => mockServer.stop(true));

    const llmClient = new AnthropicCoordinatorLlmClient({
      apiKey: "sk-ant-test-key-999999",
      baseUrl: `http://127.0.0.1:${mockServer.port}`,
      defaultModel: "claude-haiku-4-5",
    });

    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient,
      getFactory: () => env.factory,
    });

    const result = await runner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "test-lease",
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.path).toBe("/v1/messages");
    expect(requests[0]!.apiKey).toBe("sk-ant-test-key-999999");
    expect(requests[0]!.version).toBe("2023-06-01");

    // Round 2 must group both tool_result blocks into ONE trailing user message
    const r2Msgs = requests[1]!.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const lastUserMsg = r2Msgs.at(-1)!;
    expect(lastUserMsg.role).toBe("user");
    expect(lastUserMsg.content).toHaveLength(2);
    expect(lastUserMsg.content[0]!.type).toBe("tool_result");
    expect(lastUserMsg.content[0]!.tool_use_id).toBe("toolu_1");
    expect(lastUserMsg.content[0]!.is_error).toBeUndefined();
    expect(lastUserMsg.content[1]!.type).toBe("tool_result");
    expect(lastUserMsg.content[1]!.tool_use_id).toBe("toolu_2");
    expect(lastUserMsg.content[1]!.is_error).toBe(true);

    // Persisted toolCalls records both the success and the error cleanly
    const calls = result.assistantMessage!.toolCalls as Array<{ name: string; ok: boolean; error?: string }>;
    expect(calls).toHaveLength(2);
    expect(calls[0]!.ok).toBe(true);
    expect(calls[1]!.ok).toBe(false);
    expect(calls[1]!.error).toContain("not found");
    expect(result.usage?.inputTokens).toBe(670);
    expect(result.usage?.outputTokens).toBe(95);
    expect(result.usage?.costUsd).toBeGreaterThan(0);
  });

  test("Deterministic offline mock runner E2E: user message -> spawn_worker_run -> child finishes -> coalesced wake summary + SSE", async () => {
    const env = createEnv({ debounceMs: 80 });
    const eventBus = new ControlPlaneEventBus();
    const sseMessages: Array<{ type: string; workspaceId?: string; payload: unknown }> = [];
    const unsubscribe = eventBus.subscribe((msg) => {
      if (msg.type === "workspace_message_updated") {
        sseMessages.push({ type: msg.type, workspaceId: msg.workspaceId, payload: msg.payload });
      }
    });
    cleanups.push(unsubscribe);

    const turnRunner = createCoordinatorTurnRunner({
      executionMode: "direct",
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      getFactory: () => env.factory,
      forceHarnessType: "mock",
      onMessageUpdated: (message) => {
        eventBus.publish({
          type: "workspace_message_updated",
          workspaceId: message.workspaceId,
          seq: message.seq,
          payload: message,
        });
      },
    });

    const coordinatorLoop = new CoordinatorLoop({
      stateStore: env.stateStore,
      turnRunner,
      pollIntervalMs: 50,
    });
    const workerPool = new RunWorkerPool({
      engine: env.runEngine,
      stateStore: env.stateStore,
      pollIntervalMs: 40,
    });

    const server = startControlPlaneServer({
      factory: env.factory,
      stateStore: env.stateStore,
      artifactStore: env.artifactStore,
      orchestrator: env.orchestrator,
      runEngine: env.runEngine,
      workerPool,
      coordinatorLoop,
      eventBus,
      host: "127.0.0.1",
      port: 0,
      enableCron: false,
    });
    cleanups.push(() => server.stop(true));

    const baseUrl = `http://127.0.0.1:${server.port}`;

    // 1. Create workspace via REST API
    const createRes = await fetch(`${baseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Payments Reliability",
        goal: "Harden webhook retries",
        repos: [],
      }),
    });
    expect(createRes.status).toBe(201);
    const { workspace } = (await createRes.json()) as { workspace: WorkspaceRecord };

    // 2. Post user message -> triggers immediate Foreman turn -> spawns mock worker -> worker finishes -> coalesced wake reply
    const msgRes = await fetch(`${baseUrl}/api/v1/workspaces/${workspace.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "Implement idempotent webhook handler worker=implementer",
      }),
    });
    expect(msgRes.status).toBe(202);

    // Wait for: seq 1 (user), seq 2 (assistant spawned worker), seq 3 (assistant background wake summary)
    await waitUntil(async () => {
      const msgs = await env.stateStore.listWorkspaceMessages(workspace.id, { limit: 20 });
      return msgs.length >= 3;
    }, 6_000);

    const messages = await env.stateStore.listWorkspaceMessages(workspace.id, { limit: 20 });
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(messages[1]!.content).toContain("Started worker run");
    expect(messages[1]!.toolCalls).toHaveLength(1);
    expect(messages[2]!.content).toContain("child_run_finished");
    expect(messages[2]!.content).toContain("succeeded");

    const runs = await env.stateStore.listRuns({ workspaceId: workspace.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    expect(runs[0]!.workerName).toBe("implementer");

    // All 3 messages (1 user + 2 assistant) were published over SSE
    const wsSse = sseMessages.filter((e) => e.workspaceId === workspace.id);
    expect(wsSse.length).toBeGreaterThanOrEqual(3);
  });

  test("enforces maxToolRounds cap and produces a closing summary without infinite looping", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-max-rounds" });
    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Keep checking status forever" },
      createdAt: new Date().toISOString(),
    }))!;

    let calls = 0;
    const loopingClient: CoordinatorLlmClient = {
      provider: "mock",
      async chat(req: CoordinatorLlmRequest): Promise<CoordinatorLlmResponse> {
        calls += 1;
        if (req.tools.length === 0) {
          return {
            text: "Stopped after reaching the tool call round cap.",
            toolCalls: [],
            model: "loop-stub",
            stopReason: "end_turn",
          };
        }
        return {
          text: "",
          toolCalls: [{ id: `tc_${calls}`, name: "list_workspace_runs", arguments: {} }],
          model: "loop-stub",
          stopReason: "tool_use",
        };
      },
    };

    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: loopingClient,
      getFactory: () => env.factory,
      maxToolRounds: 2,
    });

    const result = await runner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "lease-1",
    });

    // 2 tool rounds + 1 closing tool-less summary call = 3 total LLM calls
    expect(calls).toBe(3);
    expect(result.assistantMessage!.toolCalls).toHaveLength(2);
    expect(result.assistantMessage!.content).toBe("Stopped after reaching the tool call round cap.");
  });

  test("performs bounded rolling session_summary compaction with watermark and avoids re-compacting", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-rollover" });

    // Seed 11 alternating messages (seq 1..11) plus a latest user message (seq 12)
    for (let i = 1; i <= 11; i++) {
      await env.stateStore.appendWorkspaceMessage({
        workspaceId: ws.id,
        role: i % 2 === 1 ? "user" : "assistant",
        content: `Turn message #${i}: details about milestone ${i} and worker run-${i}.`,
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const latestUser = await env.stateStore.appendWorkspaceMessage({
      workspaceId: ws.id,
      role: "user",
      content: "Latest ask after 11 prior messages.",
      createdAt: new Date(Date.now() + 12_000).toISOString(),
    });

    await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { messageId: latestUser.id, content: latestUser.content },
      createdAt: new Date().toISOString(),
    });

    let summarizeCalls = 0;
    let mainTurnMessageCounts: number[] = [];
    const spyClient: CoordinatorLlmClient = {
      provider: "mock",
      async chat(req) {
        if (req.tools.length === 0) {
          summarizeCalls += 1;
          return {
            text: "- Rolled up milestones 1 through 8 with run references.",
            toolCalls: [],
            model: "spy-model",
            stopReason: "end_turn",
            usage: { inputTokens: 150, outputTokens: 25, costUsd: 0 },
          };
        }
        mainTurnMessageCounts.push(req.messages.length);
        return {
          text: "Answered using rolled-over summary and recent turns.",
          toolCalls: [],
          model: "spy-model",
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 0 },
        };
      },
    };

    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: spyClient,
      getFactory: () => env.factory,
      maxHistoryMessages: 8,
      keepRecentMessages: 4,
      maxSessionSummaryChars: 400,
    });

    const loop = new CoordinatorLoop({
      stateStore: env.stateStore,
      turnRunner: runner,
      pollIntervalMs: 500,
    });
    cleanups.push(() => loop.stop());
    loop.start();
    await loop.tick();
    await loop.waitForIdle();

    expect(summarizeCalls).toBe(1);
    const afterTurn1 = (await env.stateStore.getWorkspace(ws.id))!;
    expect(afterTurn1.sessionSummary).toBeDefined();
    expect(afterTurn1.sessionSummary!.length).toBeLessThanOrEqual(400);
    expect(parseCompactedThroughSeq(afterTurn1.sessionSummary)).toBe(8);
    // Main turn only saw the 4 kept recent messages (seq 9..12), not all 12
    expect(mainTurnMessageCounts[0]).toBe(4);

    // Turn 2: add 1 new user message (uncompacted is now seq 9..14 = 6 <= maxHistoryMessages 8)
    const msg14 = await env.stateStore.appendWorkspaceMessage({
      workspaceId: ws.id,
      role: "user",
      content: "Follow-up after rollover",
      createdAt: new Date().toISOString(),
    });
    await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { messageId: msg14.id, content: msg14.content },
      createdAt: new Date().toISOString(),
    });

    await loop.tick();
    await loop.waitForIdle();

    // Did NOT re-summarize old messages because watermark advanced to seq 8
    expect(summarizeCalls).toBe(1);
    expect(mainTurnMessageCounts).toHaveLength(2);
    expect(mainTurnMessageCounts[1]).toBe(6);
  });

  test("enforces UsageLimits repo-factory daily spend cap and unknown model price before calling provider", async () => {
    const env = createEnv({
      budgets: {
        repos: { maxDayCostUsd: 1.0, maxTaskCostUsd: 5.0, maxTaskTokens: 1_000_000 },
      },
    });
    const repoSource = {
      codeForge: "github" as const,
      owner: "acme-eng",
      name: "storefront",
      branch: "main",
      commit: "abc1234",
    };
    const ws = await createWorkspace(env.stateStore, {
      id: "ws-repo-budget",
      factorySource: repoSource,
    });

    // Exhaust the repo's daily budget
    await env.stateStore.addRepoSpending("github/acme-eng/storefront", getSpendingDay(), 1.25);

    const ev1 = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Do more work" },
      createdAt: new Date().toISOString(),
    }))!;

    let providerHits = 0;
    const client = new OpenAICoordinatorLlmClient({
      apiKey: "sk-test-budget-key",
      defaultModel: "gpt-6-luna",
      usageLimits: env.usageLimits,
      fetchImpl: async () => {
        providerHits += 1;
        return Response.json({});
      },
    });

    const broadcasted: WorkspaceMessageRecord[] = [];
    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: client,
      getFactory: () => env.factory,
      usageLimits: env.usageLimits,
      onMessageUpdated: (m) => broadcasted.push(m),
    });

    const res1 = await runner.runTurn({
      workspace: ws,
      events: [ev1],
      signal: new AbortController().signal,
      leaseOwner: "lease-budget",
    });

    expect(providerHits).toBe(0);
    expect(res1.assistantMessage!.content).toContain("Coordinator paused before calling the model");
    expect(res1.assistantMessage!.content).toContain("acme-eng/storefront");
    expect(broadcasted).toHaveLength(1);

    // Also test unknown model price refusal on a fresh repo-factory workspace with budget available
    const wsUnknown = await createWorkspace(env.stateStore, {
      id: "ws-unknown-price",
      factorySource: {
        codeForge: "github",
        owner: "acme-eng",
        name: "fresh-repo",
        branch: "main",
        commit: "def5678",
      },
    });
    const ev2 = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: wsUnknown.id,
      kind: "user_message",
      payload: { content: "Use mystery model" },
      createdAt: new Date().toISOString(),
    }))!;

    const unknownClient = new OpenAICoordinatorLlmClient({
      apiKey: "sk-test-budget-key",
      defaultModel: "unknown-vendor/mystery-model-9000",
      usageLimits: env.usageLimits,
      fetchImpl: async () => {
        providerHits += 1;
        return Response.json({});
      },
    });

    const runner2 = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: unknownClient,
      getFactory: () => env.factory,
      usageLimits: env.usageLimits,
    });

    const res2 = await runner2.runTurn({
      workspace: wsUnknown,
      events: [ev2],
      signal: new AbortController().signal,
      leaseOwner: "lease-unknown",
    });

    expect(providerHits).toBe(0);
    expect(res2.assistantMessage!.content).toContain("modelPrices");
  });

  test("enforces per-turn RunBudgetConfig mid-turn between tool rounds", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-turn-budget" });
    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Check status" },
      createdAt: new Date().toISOString(),
    }))!;

    let calls = 0;
    const priceyClient: CoordinatorLlmClient = {
      provider: "mock",
      async chat() {
        calls += 1;
        return {
          text: "",
          toolCalls: [{ id: "tc_1", name: "list_workspace_runs", arguments: {} }],
          model: "pricey",
          stopReason: "tool_use",
          usage: { inputTokens: 800, outputTokens: 400, costUsd: 0.5 },
        };
      },
    };

    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: priceyClient,
      getFactory: () => env.factory,
      budgets: { maxRunTokens: 1_000 },
    });

    const res = await runner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "lease-1",
    });

    // Round 1 used 1,200 tokens (> 1,000 cap), so Round 2 was blocked cleanly!
    expect(calls).toBe(1);
    expect(res.assistantMessage!.content).toContain("token budget exceeded");
  });

  test("redacts secrets across persisted assistant messages, toolCalls, and rolled-over session_summary", async () => {
    const secretVal = "super_secret_token_xyz_987654";
    const env = createEnv({ secrets: { NPM_READ_TOKEN: secretVal } });
    const ws = await createWorkspace(env.stateStore, { id: "ws-redaction" });

    // Seed enough messages to trigger compaction too
    for (let i = 1; i <= 6; i++) {
      await env.stateStore.appendWorkspaceMessage({
        workspaceId: ws.id,
        role: i % 2 === 1 ? "user" : "assistant",
        content: `Earlier note ${i} referencing ${secretVal}`,
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Check runs" },
      createdAt: new Date().toISOString(),
    }))!;

    let round = 0;
    const leakyClient: CoordinatorLlmClient = {
      provider: "mock",
      async chat(req) {
        if (req.tools.length === 0) {
          return {
            text: `Summary leaked ${secretVal} here.`,
            toolCalls: [],
            model: "leaky",
            stopReason: "end_turn",
          };
        }
        round += 1;
        if (round === 1) {
          return {
            text: `Using ${secretVal} to spawn`,
            toolCalls: [
              {
                id: "tc_leak",
                name: "spawn_worker_run",
                arguments: { prompt: `Deploy with ${secretVal}`, worker: "implementer" },
              },
            ],
            model: "leaky",
            stopReason: "tool_use",
          };
        }
        return {
          text: `Done! Token was ${secretVal}.`,
          toolCalls: [],
          model: "leaky",
          stopReason: "end_turn",
        };
      },
    };

    const runner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient: leakyClient,
      getFactory: () => env.factory,
      secretProvider: env.secretProvider,
      secretRedactor: new SecretRedactor({ EXTRA_KEY: "extra_secret_abc_123456" }),
      maxHistoryMessages: 4,
      keepRecentMessages: 2,
    });

    const result = await runner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "lease-redact",
    });

    expect(result.assistantMessage!.content).not.toContain(secretVal);
    expect(result.assistantMessage!.content).toContain("[REDACTED]");
    expect(JSON.stringify(result.assistantMessage!.toolCalls)).not.toContain(secretVal);
    expect(JSON.stringify(result.assistantMessage!.toolCalls)).toContain("[REDACTED]");
    expect(result.sessionSummary).toBeDefined();
    expect(result.sessionSummary!).not.toContain(secretVal);
    expect(result.sessionSummary!).toContain("[REDACTED]");
  });

  test("handles transient LLM HTTP 503 via CoordinatorLoop retry backoff without leaking API keys", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-transient-retry" });
    await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Say hello" },
      createdAt: new Date().toISOString(),
    });

    const apiKey = "sk-never-leak-this-secret-key-42";
    let attempts = 0;
    const flakyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        attempts += 1;
        if (attempts === 1) {
          return new Response(`Upstream error for ${apiKey}`, { status: 503 });
        }
        return Response.json({
          model: "gpt-6-luna",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Recovered cleanly." } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        });
      },
    });
    cleanups.push(() => flakyServer.stop(true));

    const llmClient = new OpenAICoordinatorLlmClient({
      apiKey,
      baseUrl: `http://127.0.0.1:${flakyServer.port}`,
      defaultModel: "gpt-6-luna",
    });

    const turnRunner = new DirectCoordinatorTurnRunner({
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      llmClient,
      getFactory: () => env.factory,
    });

    const failures: string[] = [];
    const loop = new CoordinatorLoop({
      stateStore: env.stateStore,
      turnRunner,
      pollIntervalMs: 30,
      retryBaseDelayMs: 40,
      maxAttempts: 3,
      onTurnFailed: ({ error }) => failures.push(error),
    });
    cleanups.push(() => loop.stop());
    loop.start();

    await waitUntil(async () => {
      const msgs = await env.stateStore.listWorkspaceMessages(ws.id, { limit: 10 });
      return msgs.some((m) => m.role === "assistant" && m.content.includes("Recovered cleanly"));
    }, 4_000);

    expect(attempts).toBe(2);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("error 503");
    expect(failures[0]).not.toContain(apiKey);
  });

  test("enforces coordinator.maxActiveChildrenPerWorkspace cap on spawn_worker_run", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, { id: "ws-child-cap", repos: [] });

    const ctx = {
      workspace: ws,
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      factory: env.factory,
      maxActiveChildrenPerWorkspace: 1,
    };

    const first = (await executeCoordinatorTool(ctx, "spawn_worker_run", {
      prompt: "First task",
      worker: "implementer",
    })) as { run: { id: string } };
    expect(first.run.id).toBeTruthy();

    // Second concurrent spawn must be rejected while first is still queued/active
    await expect(
      executeCoordinatorTool(ctx, "spawn_worker_run", {
        prompt: "Second task",
        worker: "implementer",
      }),
    ).rejects.toThrow("already has 1 active child");

    // Once the first run completes, a new spawn succeeds
    await env.runEngine.executeRun(first.run.id, "worker-cap-test");
    const second = (await executeCoordinatorTool(ctx, "spawn_worker_run", {
      prompt: "Second task after completion",
      worker: "implementer",
    })) as { run: { id: string } };
    expect(second.run.id).toBeTruthy();
  });

  test("optional sandbox fallback (executionMode: 'sandbox') runs a no-repo CLI harness authenticated with coordinator HMAC MCP token", async () => {
    const env = createEnv();
    const ws = await createWorkspace(env.stateStore, {
      id: "ws-sandbox-fallback",
      goal: "Verify sandbox MCP delegation",
      repos: [],
    });

    const tokenSecret = "test-sandbox-coordinator-hmac-secret";
    let capturedMcpUrl = "";
    let capturedBearer = "";
    let hadGitDir = true;

    // Lightweight test harness adapter that inspects staged coordinator MCP config and calls the live MCP server
    const mcpCallingHarness: HarnessAdapter = {
      type: "mock",
      callsNoModel: true,
      sessionStatePaths: [],
      buildStagedFiles(ctx: HarnessStageContext) {
        const entry = ctx.mcpServers[MULTI_AGENT_MCP_SERVER_NAME];
        capturedMcpUrl = entry?.url ?? "";
        const auth = entry?.headers?.Authorization ?? "";
        capturedBearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        return {
          ...(ctx.rootDir ? { [`${ctx.rootDir}/run/factory/coord-mcp.json`]: JSON.stringify(entry ?? {}) } : {}),
        };
      },
      buildCommand(_req: HarnessCommandRequest): HarnessCommandSpec {
        // Check workspace has no .git (no-repo sandbox), call live coordinator MCP tools/call, and emit NDJSON events
        const script = [
          `test ! -d .git`,
          `node -e '
            (async () => {
              const url = process.env.COORD_MCP_URL;
              const token = process.env.COORD_MCP_TOKEN;
              const listRes = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
              });
              const listJson = await listRes.json();
              const names = (listJson.result?.tools ?? []).map((t) => t.name);
              if (!names.includes("spawn_worker_run") || names.includes("answer_gate")) {
                process.exit(2);
              }
              const callRes = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: {
                    name: "spawn_worker_run",
                    arguments: { prompt: "Run spawned from sandbox coordinator", worker: "implementer" }
                  }
                })
              });
              const callJson = await callRes.json();
              if (callJson.result?.isError) process.exit(3);
              const parsed = JSON.parse(callJson.result.content[0].text);
              console.log(JSON.stringify({ kind: "tool_use", callId: "c1", name: "spawn_worker_run", input: { worker: "implementer" } }));
              console.log(JSON.stringify({ kind: "assistant_text", text: "Sandbox Foreman spawned " + parsed.run.id + " using secret " + token }));
              console.log(JSON.stringify({ kind: "usage", usage: { inputTokens: 120, outputTokens: 30 } }));
              console.log(JSON.stringify({ kind: "run_completed", status: "succeeded", summary: "Sandbox Foreman spawned " + parsed.run.id + " using secret " + token }));
            })().catch((e) => { console.error(e); process.exit(1); });
          '`,
        ].join(" && ");
        hadGitDir = false;
        return {
          cmd: ["sh", "-c", script],
          env: {
            COORD_MCP_URL: capturedMcpUrl,
            COORD_MCP_TOKEN: capturedBearer,
          },
        };
      },
      parseOutputLine(line: string) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return null;
        try {
          return JSON.parse(trimmed);
        } catch {
          return null;
        }
      },
    };

    const broadcasted: WorkspaceMessageRecord[] = [];
    const sandboxTurnRunner = createCoordinatorTurnRunner({
      executionMode: "sandbox",
      stateStore: env.stateStore,
      runEngine: env.runEngine,
      orchestrator: env.orchestrator,
      getFactory: () => env.factory,
      sandboxProvider: env.sandboxProvider,
      harnesses: { mock: mcpCallingHarness },
      forceHarnessType: "mock",
      onMessageUpdated: (m) => broadcasted.push(m),
    });

    const server = startControlPlaneServer({
      factory: env.factory,
      stateStore: env.stateStore,
      artifactStore: env.artifactStore,
      orchestrator: env.orchestrator,
      runEngine: env.runEngine,
      mcpTokenSecret: tokenSecret,
      host: "127.0.0.1",
      port: 0,
      enableWorker: false,
      enableCron: false,
    });
    cleanups.push(() => server.stop(true));

    const ev = (await env.stateStore.enqueueCoordinatorEvent({
      workspaceId: ws.id,
      kind: "user_message",
      payload: { content: "Delegate work from sandbox mode" },
      createdAt: new Date().toISOString(),
    }))!;

    const result = await sandboxTurnRunner.runTurn({
      workspace: ws,
      events: [ev],
      signal: new AbortController().signal,
      leaseOwner: "lease-sandbox",
    });

    expect(hadGitDir).toBe(false);
    expect(capturedMcpUrl).toContain("/api/v1/mcp/multi-agent");
    const claims = verifyRunScopedToken(capturedBearer, tokenSecret);
    expect(claims?.role).toBe("coordinator");
    expect(claims?.workspaceId).toBe(ws.id);

    // Assistant reply was persisted, broadcast, and had the MCP bearer token redacted!
    expect(result).toBeDefined();
    const turnResult = result!;
    expect(turnResult.assistantMessage).toBeDefined();
    expect(turnResult.assistantMessage!.content).toContain("Sandbox Foreman spawned");
    expect(turnResult.assistantMessage!.content).toContain("[REDACTED]");
    expect(turnResult.assistantMessage!.content).not.toContain(capturedBearer);
    expect(turnResult.assistantMessage!.toolCalls).toHaveLength(1);
    expect(turnResult.usage?.inputTokens).toBe(120);
    expect(broadcasted).toHaveLength(1);

    // Confirm the worker run was genuinely spawned in the workspace via MCP
    const runs = await env.stateStore.listRuns({ workspaceId: ws.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.workerName).toBe("implementer");
  });

  test("parseRuntimeYaml validates coordinator.executionMode and coordinator.maxActiveChildrenPerWorkspace", () => {
    const baseYaml = [
      "state:",
      "  provider: sqlite",
      "artifacts:",
      "  provider: local-fs",
      "secrets:",
      "  provider: env",
      "sandbox:",
      "  provider: local",
    ].join("\n");

    const directProfile = parseRuntimeYaml(
      `${baseYaml}\ncoordinator:\n  enabled: true\n  executionMode: direct\n  maxActiveChildrenPerWorkspace: "6"\n`,
    );
    expect(directProfile.coordinator?.executionMode).toBe("direct");
    expect(directProfile.coordinator?.maxActiveChildrenPerWorkspace).toBe(6);

    const sandboxProfile = parseRuntimeYaml(
      `${baseYaml}\ncoordinator:\n  executionMode: sandbox\n`,
    );
    expect(sandboxProfile.coordinator?.executionMode).toBe("sandbox");

    expect(() =>
      parseRuntimeYaml(`${baseYaml}\ncoordinator:\n  executionMode: invalid-mode\n`),
    ).toThrow("coordinator.executionMode");

    expect(() =>
      parseRuntimeYaml(`${baseYaml}\ncoordinator:\n  maxActiveChildrenPerWorkspace: 0\n`),
    ).toThrow("coordinator.maxActiveChildrenPerWorkspace");
  });

  test("resolveCoordinatorLlmClient selects mock, explicit providers, and auto-detects OPENROUTER_API_KEY from SecretProvider", async () => {
    expect(resolveCoordinatorLlmClient({ forceHarnessType: "mock" })).toBeInstanceOf(
      MockCoordinatorLlmClient,
    );
    expect(resolveCoordinatorLlmClient({ llm: { provider: "heuristic" } })).toBeInstanceOf(
      MockCoordinatorLlmClient,
    );
    expect(resolveCoordinatorLlmClient({ llm: { provider: "anthropic" } })).toBeInstanceOf(
      AnthropicCoordinatorLlmClient,
    );
    expect(resolveCoordinatorLlmClient({ llm: { provider: "openai" } })).toBeInstanceOf(
      OpenAICoordinatorLlmClient,
    );

    // Lazy auto-detection finds OPENROUTER_API_KEY in SecretProvider and routes to OpenRouter
    let capturedUrl = "";
    let capturedAuth = "";
    const autoClient = resolveCoordinatorLlmClient({
      secretProvider: new EnvSecretProvider({ env: { OPENROUTER_API_KEY: "or-secret-auto-999" } }),
      env: {},
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        return Response.json({
          model: "deepseek/deepseek-v4.1-flash",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OpenRouter OK" } }],
          usage: { prompt_tokens: 15, completion_tokens: 5, cost: 0.0001 },
        });
      },
    });

    const reply = await autoClient.chat({
      system: "Sys",
      messages: [{ role: "user", content: "Ping" }],
      tools: [],
    });
    expect(capturedUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(capturedAuth).toBe("Bearer or-secret-auto-999");
    expect(reply.text).toBe("OpenRouter OK");
  });
});
