import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type {
  GateRecord,
  IncomingHttpRequest,
  NormalizedEvent,
  RunRecord,
  ScoreRecord,
  SecretProvider,
  StateStore,
  TaskRecord,
} from "@specfoundry/protocol";
import type { CompiledFactory, ResolvedBlueprintStage } from "@specfoundry/spec";
import { AutomationDispatcher } from "./automation-dispatcher.ts";
import { CronScheduler } from "./cron.ts";
import type { BlueprintOrchestrator } from "./orchestrator.ts";
import { verifyAndNormalizeGitHubWebhook, verifyCustomWebhook } from "./webhook-ingress.ts";

export interface BlueprintGraphNode {
  id: string;
  label: string;
  kind: "start" | "end" | "leaf" | "scope";
  worker?: string;
  scopePath: string[];
  gates: Array<{ name: string; prompt: string; outputs: string; when?: string }>;
  prompt?: string;
  inputs?: string;
  outputs?: string;
}

export interface BlueprintGraphEdge {
  id: string;
  source: string;
  target: string;
  when?: string;
  conditional: boolean;
}

export interface BlueprintGraphPayload {
  rootWorker?: string;
  nodes: BlueprintGraphNode[];
  edges: BlueprintGraphEdge[];
}

export interface LiveStreamMessage {
  type: "connected" | "task_updated" | "event" | "gate_opened" | "gate_answered" | "scores_updated";
  taskId?: string;
  payload: unknown;
  ts: string;
}

export class ControlPlaneEventBus {
  private readonly listeners = new Set<(msg: LiveStreamMessage) => void>();

  subscribe(fn: (msg: LiveStreamMessage) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  publish(msg: Omit<LiveStreamMessage, "ts">): void {
    const full: LiveStreamMessage = { ...msg, ts: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // Ignore disconnected subscriber errors
      }
    }
  }
}

export function buildBlueprintGraph(factory: CompiledFactory): BlueprintGraphPayload {
  if (!factory.blueprint) {
    return {
      rootWorker: factory.foreman,
      nodes: [
        { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
        {
          id: "__foreman__",
          label: factory.foreman,
          kind: "leaf",
          worker: factory.foreman,
          scopePath: [],
          gates: [],
          prompt: factory.workers[factory.foreman]?.prompt,
        },
        { id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] },
      ],
      edges: [
        { id: "e-start-foreman", source: "__start__", target: "__foreman__", conditional: false },
        { id: "e-foreman-end", source: "__foreman__", target: "__end__", conditional: false },
      ],
    };
  }

  const nodes: BlueprintGraphNode[] = [
    { id: "__start__", label: "Start", kind: "start", scopePath: [], gates: [] },
  ];
  const edges: BlueprintGraphEdge[] = [];

  for (const edge of factory.blueprint.start) {
    edges.push({
      id: `e-__start__-${edge.stage}`,
      source: "__start__",
      target: edge.stage,
      ...(edge.when ? { when: edge.when } : {}),
      conditional: Boolean(edge.when),
    });
  }

  const walkStages = (
    stages: Record<string, ResolvedBlueprintStage>,
    scopePath: string[],
    scopeEndTarget: string,
  ) => {
    for (const stage of Object.values(stages)) {
      if (stage.kind === "leaf") {
        nodes.push({
          id: stage.name,
          label: stage.name,
          kind: "leaf",
          worker: stage.worker,
          scopePath,
          gates: stage.gates.map((g) => ({
            name: g.name,
            prompt: g.prompt,
            outputs: g.outputs,
            ...(g.when ? { when: g.when } : {}),
          })),
          prompt: stage.prompt,
          ...(stage.inputs ? { inputs: stage.inputs } : {}),
          ...(stage.outputs ? { outputs: stage.outputs } : {}),
        });
      } else {
        nodes.push({
          id: stage.name,
          label: stage.name,
          kind: "scope",
          worker: stage.worker,
          scopePath,
          gates: stage.gates.map((g) => ({
            name: g.name,
            prompt: g.prompt,
            outputs: g.outputs,
            ...(g.when ? { when: g.when } : {}),
          })),
        });
        for (const innerStart of stage.start) {
          edges.push({
            id: `e-${stage.name}-entry-${innerStart.stage}`,
            source: stage.name,
            target: innerStart.stage,
            ...(innerStart.when ? { when: innerStart.when } : {}),
            conditional: Boolean(innerStart.when),
          });
        }
        walkStages(stage.stages, [...scopePath, stage.name], scopeEndTarget);
      }

      for (let idx = 0; idx < stage.to.length; idx++) {
        const edge = stage.to[idx]!;
        const target = edge.stage === "end" ? scopeEndTarget : edge.stage;
        edges.push({
          id: `e-${stage.name}-${target}-${idx}`,
          source: stage.name,
          target,
          ...(edge.when ? { when: edge.when } : {}),
          conditional: Boolean(edge.when),
        });
      }
    }
  };

  walkStages(factory.blueprint.stages, [], "__end__");
  nodes.push({ id: "__end__", label: "End", kind: "end", scopePath: [], gates: [] });

  return {
    rootWorker: factory.blueprint.worker,
    nodes,
    edges,
  };
}

export interface ControlPlaneRuntimeInfo {
  state: string;
  artifacts: string;
  secrets: string;
  sandbox: string;
  harnesses: string[];
  defaultHarnessOverride?: string;
}

export interface ControlPlaneDeps {
  factory: CompiledFactory;
  stateStore: StateStore;
  orchestrator: BlueprintOrchestrator;
  secretProvider?: SecretProvider;
  eventBus?: ControlPlaneEventBus;
  /** Optional built web UI directory (e.g. apps/web/dist) for single-binary `specfoundry serve`. */
  staticDir?: string;
  /** Whether startControlPlaneServer starts the UTC cron polling loop. Defaults to true. */
  enableCron?: boolean;
  /** Active pluggable provider summary exposed on /api/health. */
  runtimeInfo?: ControlPlaneRuntimeInfo;
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isCrossSiteWrite(req: Request): boolean {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) return false;
  const fetchSite = req.headers.get("sec-fetch-site");
  if (!fetchSite) return false;
  return fetchSite !== "same-origin" && fetchSite !== "none";
}

function serveStaticFile(staticDir: string, pathname: string): Response | null {
  const root = resolve(staticDir);
  if (!existsSync(root)) return null;

  const cleanPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = resolve(root, cleanPath);
  if (!resolved.startsWith(root)) {
    return new Response("Forbidden", { status: 403 });
  }

  let filePath = resolved;
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    const fallback = join(root, "index.html");
    if (!existsSync(fallback)) return null;
    filePath = fallback;
  }

  const ext = extname(filePath);
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const body = readFileSync(filePath);
  return new Response(body, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

export interface TaskListItem {
  task: TaskRecord;
  runsCount: number;
  activeStage?: string;
  openGate?: GateRecord;
  scores: ScoreRecord[];
}

export function createControlPlaneHandler(deps: ControlPlaneDeps): (req: Request) => Promise<Response> {
  const eventBus = deps.eventBus ?? new ControlPlaneEventBus();
  const blueprintGraph = buildBlueprintGraph(deps.factory);

  const broadcastOutcome = (outcome: {
    task: TaskRecord;
    openGate?: GateRecord;
    scores: ScoreRecord[];
  }) => {
    eventBus.publish({ type: "task_updated", taskId: outcome.task.id, payload: outcome.task });
    if (outcome.openGate) {
      eventBus.publish({ type: "gate_opened", taskId: outcome.task.id, payload: outcome.openGate });
    }
    if (outcome.scores.length > 0) {
      eventBus.publish({ type: "scores_updated", taskId: outcome.task.id, payload: outcome.scores });
    }
  };

  const executeTaskAndBroadcast = async (taskId: string) => {
    const outcome = await deps.orchestrator.runUntilBlocked(taskId);
    broadcastOutcome(outcome);
    return outcome;
  };

  const dispatcher = new AutomationDispatcher({
    factory: deps.factory,
    orchestrator: deps.orchestrator,
    runSync: true,
    onTaskUpdated: broadcastOutcome,
  });

  const toIncomingRequest = async (req: Request, pathname: string): Promise<IncomingHttpRequest> => {
    const headers: Record<string, string | undefined> = {};
    req.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const rawBody = new Uint8Array(await req.arrayBuffer());
    return { method: req.method, path: pathname, headers, rawBody };
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const { pathname } = url;

    // === External Webhook Ingress (authenticated via HMAC signature / secret token) ===
    if (pathname === "/webhooks/github" && req.method === "POST") {
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      const incoming = await toIncomingRequest(req, pathname);
      const verified = await verifyAndNormalizeGitHubWebhook({
        factoryName: deps.factory.name,
        req: incoming,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
      });
      if (!verified.ok) {
        return jsonResponse({ error: verified.error }, verified.status);
      }
      if (verified.duplicate) {
        return jsonResponse({
          accepted: true,
          duplicate: true,
          deliveryId: verified.event.deliveryId,
          event: verified.event.event,
          dispatched: [],
        });
      }
      const dispatched = await dispatcher.dispatch(verified.event);
      return jsonResponse({
        accepted: true,
        duplicate: false,
        deliveryId: verified.event.deliveryId,
        event: verified.event.event,
        dispatched: dispatched.map((d) => ({
          automation: d.automationName,
          taskId: d.task.id,
          status: d.task.status,
        })),
      });
    }

    const customWebhookMatch = pathname.match(/^\/webhooks\/([^/]+)$/);
    if (customWebhookMatch && req.method === "POST") {
      const webhookName = decodeURIComponent(customWebhookMatch[1]!);
      const webhook = deps.factory.webhooks[webhookName];
      if (!webhook) {
        return jsonResponse({ error: `Unknown webhook '${webhookName}'.` }, 404);
      }
      if (!deps.secretProvider) {
        return jsonResponse({ error: "No SecretProvider configured for webhook ingress." }, 500);
      }
      const incoming = await toIncomingRequest(req, pathname);
      const verified = await verifyCustomWebhook({
        factoryName: deps.factory.name,
        webhook,
        req: incoming,
        queryParams: url.searchParams,
        secretProvider: deps.secretProvider,
        stateStore: deps.stateStore,
      });
      if (!verified.ok) {
        return jsonResponse({ error: verified.error }, verified.status);
      }
      if (verified.duplicate) {
        return jsonResponse({
          accepted: true,
          duplicate: true,
          deliveryId: verified.event.deliveryId,
          event: verified.event.event,
          dispatched: [],
        });
      }
      const dispatched = await dispatcher.dispatch(verified.event);
      return jsonResponse({
        accepted: true,
        duplicate: false,
        deliveryId: verified.event.deliveryId,
        event: verified.event.event,
        dispatched: dispatched.map((d) => ({
          automation: d.automationName,
          taskId: d.task.id,
          status: d.task.status,
        })),
      });
    }

    if (isCrossSiteWrite(req)) {
      return jsonResponse(
        { error: "Cross-site state-changing request rejected (Sec-Fetch-Site policy)." },
        403,
      );
    }

    // === API Routes ===
    if (pathname === "/api/health" && req.method === "GET") {
      try {
        await deps.stateStore.listTasks(1);
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            error: `StateStore health check failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
          503,
        );
      }

      return jsonResponse({
        ok: true,
        factoryName: deps.factory.name,
        schemaVersion: deps.factory.schemaVersion,
        counts: {
          workers: Object.keys(deps.factory.workers).length,
          runners: Object.keys(deps.factory.runners).length,
          stages: deps.factory.blueprint
            ? Object.keys(deps.factory.blueprint.stageIndex).length
            : 0,
          scorers: Object.keys(deps.factory.scorers).length,
        },
        ...(deps.runtimeInfo ? { runtime: deps.runtimeInfo } : {}),
      });
    }

    if (pathname === "/api/factory" && req.method === "GET") {
      return jsonResponse({
        factory: deps.factory,
        blueprintGraph,
      });
    }

    if (pathname === "/api/events/stream" && req.method === "GET") {
      const taskFilter = url.searchParams.get("taskId");
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (msg: LiveStreamMessage) => {
            if (taskFilter && msg.taskId && msg.taskId !== taskFilter) return;
            const payload = `event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
            controller.enqueue(encoder.encode(payload));
          };

          send({
            type: "connected",
            payload: { factoryName: deps.factory.name },
            ts: new Date().toISOString(),
          });

          unsubscribe = eventBus.subscribe(send);
          heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keep-alive\n\n"));
            } catch {
              if (heartbeat) clearInterval(heartbeat);
            }
          }, 15_000);
        },
        cancel() {
          unsubscribe?.();
          if (heartbeat) clearInterval(heartbeat);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }

    if (pathname === "/api/tasks" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const tasks = await deps.stateStore.listTasks(Number.isFinite(limit) ? limit : 50);
      const items: TaskListItem[] = await Promise.all(
        tasks.map(async (task) => {
          const [runs, gates, scores] = await Promise.all([
            deps.stateStore.listRunsForTask(task.id),
            deps.stateStore.listGatesForTask(task.id),
            deps.stateStore.listScoresForTask(task.id),
          ]);
          const topFrame = task.scopeStack[task.scopeStack.length - 1];
          return {
            task,
            runsCount: runs.length,
            ...(topFrame ? { activeStage: topFrame.currentStage } : {}),
            ...(gates.find((g) => g.status === "open")
              ? { openGate: gates.find((g) => g.status === "open") }
              : {}),
            scores,
          };
        }),
      );
      return jsonResponse({ tasks: items });
    }

    if (pathname === "/api/tasks" && req.method === "POST") {
      let body: { prompt?: string; startStage?: string; triggerSource?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const prompt = body.prompt?.trim();
      if (!prompt) {
        return jsonResponse({ error: "Field 'prompt' is required." }, 400);
      }

      try {
        const task = await deps.orchestrator.startTask(deps.factory, {
          prompt,
          triggerSource: body.triggerSource ?? "web",
          ...(body.startStage ? { startStage: body.startStage } : {}),
        });
        eventBus.publish({ type: "task_updated", taskId: task.id, payload: task });

        const sync = url.searchParams.get("sync") !== "false";
        if (sync) {
          const outcome = await executeTaskAndBroadcast(task.id);
          return jsonResponse(outcome, 201);
        }

        void executeTaskAndBroadcast(task.id).catch((err) => {
          eventBus.publish({
            type: "event",
            taskId: task.id,
            payload: {
              kind: "error",
              code: "ORCHESTRATOR_ERROR",
              message: err instanceof Error ? err.message : String(err),
              fatal: true,
            } satisfies NormalizedEvent,
          });
        });

        return jsonResponse({ task }, 201);
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    }

    const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskDetailMatch && req.method === "GET") {
      const taskId = decodeURIComponent(taskDetailMatch[1]!);
      const task = await deps.stateStore.getTask(taskId);
      if (!task) return jsonResponse({ error: `Task '${taskId}' not found.` }, 404);

      const [runs, gates, events, scores] = await Promise.all([
        deps.stateStore.listRunsForTask(taskId),
        deps.stateStore.listGatesForTask(taskId),
        deps.stateStore.listEvents({ taskId }),
        deps.stateStore.listScoresForTask(taskId),
      ]);
      return jsonResponse({ task, runs, gates, events, scores });
    }

    if (pathname === "/api/gates" && req.method === "GET") {
      const includeAll = url.searchParams.get("all") === "true";
      const tasks = await deps.stateStore.listTasks(100);
      const taskMap = new Map(tasks.map((t) => [t.id, t]));

      let gates: GateRecord[];
      if (includeAll) {
        const nested = await Promise.all(
          tasks.map((t) => deps.stateStore.listGatesForTask(t.id)),
        );
        gates = nested.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      } else {
        gates = await deps.stateStore.listOpenGates();
      }

      const enriched = await Promise.all(
        gates.map(async (gate) => {
          const task = taskMap.get(gate.taskId) ?? (await deps.stateStore.getTask(gate.taskId));
          const runs = await deps.stateStore.listRunsForTask(gate.taskId);
          const run: RunRecord | undefined = runs.find((r) => r.id === gate.runId);
          return {
            gate,
            taskPrompt: task?.prompt ?? "",
            taskStatus: task?.status ?? "unknown",
            stageOutput:
              run?.outputs && typeof run.outputs.summary === "string"
                ? run.outputs.summary
                : undefined,
          };
        }),
      );

      return jsonResponse({ gates: enriched });
    }

    const gateRespondMatch = pathname.match(/^\/api\/gates\/([^/]+)\/respond$/);
    if (gateRespondMatch && req.method === "POST") {
      const gateId = decodeURIComponent(gateRespondMatch[1]!);
      let body: { answer?: string; note?: string; answeredBy?: string };
      try {
        body = (await req.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body." }, 400);
      }

      const answer = body.answer?.trim();
      if (!answer) {
        return jsonResponse({ error: "Field 'answer' is required." }, 400);
      }

      try {
        const answeredGate = await deps.orchestrator.respondToGate(gateId, {
          answer,
          ...(body.note?.trim() ? { note: body.note.trim() } : {}),
          answeredBy: body.answeredBy?.trim() || "web-reviewer",
        });

        eventBus.publish({
          type: "gate_answered",
          taskId: answeredGate.taskId,
          payload: answeredGate,
        });

        const outcome = await executeTaskAndBroadcast(answeredGate.taskId);
        return jsonResponse({
          gate: answeredGate,
          ...outcome,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("not found") ? 404 : 400;
        return jsonResponse({ error: msg }, status);
      }
    }

    if (pathname === "/api/automations" && req.method === "GET") {
      return jsonResponse({
        automations: Object.values(deps.factory.automations),
        webhooks: Object.values(deps.factory.webhooks),
      });
    }

    const triggerMatch = pathname.match(/^\/api\/automations\/([^/]+)\/trigger$/);
    if (triggerMatch && req.method === "POST") {
      const name = decodeURIComponent(triggerMatch[1]!);
      let payload: Record<string, unknown> = {};
      try {
        const text = await req.text();
        if (text.trim()) payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }
      try {
        const result = await dispatcher.triggerByName(name, payload);
        return jsonResponse(result, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, msg.includes("Unknown automation") ? 404 : 400);
      }
    }

    if (pathname === "/api/scores" && req.method === "GET") {
      const taskIdParam = url.searchParams.get("taskId");
      const tasks = taskIdParam
        ? ([await deps.stateStore.getTask(taskIdParam)].filter(Boolean) as TaskRecord[])
        : await deps.stateStore.listTasks(100);

      const rows: Array<{ score: ScoreRecord; taskPrompt: string }> = [];
      for (const task of tasks) {
        const scores = await deps.stateStore.listScoresForTask(task.id);
        for (const score of scores) {
          rows.push({ score, taskPrompt: task.prompt });
        }
      }

      const total = rows.length;
      const passed = rows.filter((r) => r.score.passed).length;
      const avgScore =
        total > 0 ? rows.reduce((sum, r) => sum + r.score.score, 0) / total : null;

      return jsonResponse({
        scores: rows,
        summary: {
          total,
          passed,
          failed: total - passed,
          passRate: total > 0 ? passed / total : null,
          avgScore,
        },
      });
    }

    if (pathname.startsWith("/api/")) {
      return jsonResponse({ error: `Not found: ${req.method} ${pathname}` }, 404);
    }

    if (deps.staticDir) {
      const staticRes = serveStaticFile(deps.staticDir, pathname);
      if (staticRes) return staticRes;
    }

    return new Response(
      "SpecFoundry Control Plane API is running. Visit /api/health or start the web UI.",
      { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  };
}

export interface StartServerOptions extends ControlPlaneDeps {
  host?: string;
  port?: number;
}

export function startControlPlaneServer(options: StartServerOptions) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4310;
  const eventBus = options.eventBus ?? new ControlPlaneEventBus();
  const handler = createControlPlaneHandler({ ...options, eventBus });

  let cronScheduler: CronScheduler | null = null;
  if (options.enableCron !== false) {
    const dispatcher = new AutomationDispatcher({
      factory: options.factory,
      orchestrator: options.orchestrator,
      runSync: true,
      onTaskUpdated: (outcome) => {
        eventBus.publish({ type: "task_updated", taskId: outcome.task.id, payload: outcome.task });
        if (outcome.openGate) {
          eventBus.publish({ type: "gate_opened", taskId: outcome.task.id, payload: outcome.openGate });
        }
        if (outcome.scores.length > 0) {
          eventBus.publish({ type: "scores_updated", taskId: outcome.task.id, payload: outcome.scores });
        }
      },
    });
    cronScheduler = new CronScheduler({
      factory: options.factory,
      stateStore: options.stateStore,
      onTrigger: async (event) => {
        await dispatcher.dispatch(event);
      },
    });
    cronScheduler.start();
  }

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    fetch: handler,
  });

  const origStop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    cronScheduler?.stop();
    return origStop(closeActiveConnections);
  };

  return server;
}
