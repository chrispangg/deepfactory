import { createHmac, timingSafeEqual } from "node:crypto";
import type { RunMailboxKind, RunRecord, StateStore } from "@specfoundry/protocol";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";

export const MULTI_AGENT_MCP_PATH = "/api/v1/mcp/multi-agent";
export const MULTI_AGENT_MCP_SERVER_NAME = "specfoundry-agents";

export interface RunScopedTokenPayload {
  runId: string;
  /** When the token was issued, in milliseconds. It stops working once the run ends after this. */
  iat: number;
  exp: number;
}

const TOKEN_PREFIX = "sf_run_";

function toBase64Url(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function signPayload(encodedPayload: string, secret: string): string {
  return toBase64Url(createHmac("sha256", secret).update(encodedPayload).digest());
}

/**
 * Mints a stateless HMAC-SHA256 bearer token scoped strictly to a single Cloud Agent Run.
 * Passed into the sandbox's `specfoundry-agents` MCP headers so an in-sandbox agent
 * can spawn children and exchange mailbox messages without being able to spoof another runId.
 */
export function createRunScopedToken(
  runId: string,
  secret: string,
  ttlSec = 24 * 60 * 60,
): string {
  const payload: RunScopedTokenPayload = {
    runId,
    iat: Date.now(),
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  };
  const encoded = toBase64Url(JSON.stringify(payload));
  const sig = signPayload(encoded, secret);
  return `${TOKEN_PREFIX}${encoded}.${sig}`;
}

export function verifyRunScopedToken(
  token: string,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): RunScopedTokenPayload | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0) return null;

  const encoded = body.slice(0, dotIdx);
  const providedSig = body.slice(dotIdx + 1);
  const expectedSig = signPayload(encoded, secret);

  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fromBase64Url(encoded).toString("utf8")) as Partial<RunScopedTokenPayload>;
    const { runId, iat, exp } = parsed;
    // Tokens from versions before `iat` could have been committed to a repository, so none are accepted.
    if (typeof runId !== "string" || typeof iat !== "number" || typeof exp !== "number") return null;
    if (exp < nowSec) return null;
    return { runId, iat, exp };
  } catch {
    return null;
  }
}

export interface MultiAgentMcpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MULTI_AGENT_MCP_TOOLS: MultiAgentMcpToolDef[] = [
  {
    name: "spawn_child_run",
    description:
      "Spawn a child Cloud Agent Run to handle a delegated subtask in parallel or synchronously. Respects factory spawnableBy permissions and posts results back to your mailbox upon completion.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Detailed instructions for the child agent.",
        },
        title: {
          type: "string",
          description: "Optional short title for the child run.",
        },
        worker: {
          type: "string",
          description: "Optional factory worker profile name to assign to the child run.",
        },
        harness: {
          type: "string",
          description: "Optional harness adapter override (e.g. claude-code, codex).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        wait: {
          type: "boolean",
          description:
            "If true, execute/wait for the child run to finish and return its summary immediately. Defaults to false (async background spawn).",
        },
      },
    },
  },
  {
    name: "list_child_runs",
    description:
      "List all child Cloud Agent Runs spawned by the current run, including status, title, branch/PR outcome, and latest summary.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_child_run",
    description:
      "Inspect detailed status, output summary, diff stats, and the workspace unified diff (truncated to 40k characters) plus untracked files for a specific child run (or parent run).",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "The ID of the child (or parent) run to inspect.",
        },
      },
    },
  },
  {
    name: "send_mailbox_message",
    description:
      "Post a durable message into the inter-agent mailbox addressed to one of your child runs or your parent run.",
    inputSchema: {
      type: "object",
      required: ["toRunId", "body"],
      properties: {
        toRunId: {
          type: "string",
          description: "Target run ID (must be one of your child runs or your parent run).",
        },
        body: {
          type: "string",
          description: "Message content.",
        },
        kind: {
          type: "string",
          enum: ["message", "question", "status", "result"],
          description: "Message category (defaults to 'message').",
        },
      },
    },
  },
  {
    name: "read_mailbox",
    description:
      "Read durable mailbox messages sent to or from the current run (including automatic result reports from completed child runs).",
    inputSchema: {
      type: "object",
      properties: {
        unreadOnly: {
          type: "boolean",
          description: "When true, return only unread incoming messages addressed to this run.",
        },
        markAsRead: {
          type: "boolean",
          description: "When true, mark returned incoming messages as read.",
        },
      },
    },
  },
  {
    name: "wait_for_children",
    description:
      "Wait until the specified child runs (or all child runs of the current run) reach a terminal status (succeeded, failed, or cancelled) and return their summaries.",
    inputSchema: {
      type: "object",
      properties: {
        runIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of child run IDs to wait for. Omit to wait for all children.",
        },
        timeoutSec: {
          type: "number",
          description: "Maximum seconds to wait (1 to 120, default 60).",
        },
      },
    },
  },
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function jsonRpcOk(id: string | number | null | undefined, result: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      result,
    }),
    {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  httpStatus = 200,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    }),
    {
      status: httpStatus,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

function summarizeRunForMcp(run: RunRecord): Record<string, unknown> {
  return {
    id: run.id,
    parentRunId: run.parentRunId ?? null,
    title: run.title ?? null,
    workerName: run.workerName,
    harnessType: run.harnessType,
    status: run.status,
    summary: typeof run.outputs?.summary === "string" ? run.outputs.summary : null,
    gitOutcome: run.gitOutcome ?? null,
    usage: run.usage ?? null,
    errorCode: run.errorCode ?? null,
    errorMessage: run.errorMessage ?? null,
    createdAt: run.createdAt ?? run.startedAt,
    finishedAt: run.finishedAt ?? null,
  };
}

function isTerminalStatus(status: RunRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/** A child's diff can be far larger than a tool result should carry; the patch is cut, not dropped. */
const MAX_DIFF_CHARS = 40_000;

/**
 * Truncates a unified diff to `limit` characters at a line boundary and says how much was left out.
 * The full patch stays available from `GET /api/v1/runs/:id/diff`.
 */
export function truncateDiff(text: string, limit = MAX_DIFF_CHARS): string {
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf("\n", limit);
  const head = text.slice(0, cut > 0 ? cut : limit);
  return `${head}\n… [diff truncated: showing ${head.length} of ${text.length} characters]`;
}

export interface MultiAgentMcpServerOptions {
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  tokenSecret: string;
  /** Polling interval in ms used by wait_for_children (default 200ms). */
  pollIntervalMs?: number;
}

/**
 * Streamable HTTP JSON-RPC 2.0 MCP server enabling live agents inside any sandbox
 * (Claude Code, Codex, custom harnesses) to autonomously spawn child runs,
 * inspect child progress, wait for completion, and exchange durable mailbox messages.
 */
export class MultiAgentMcpServer {
  private readonly stateStore: StateStore;
  private readonly runEngine: CloudAgentRunEngine;
  private readonly tokenSecret: string;
  private readonly pollIntervalMs: number;

  constructor(options: MultiAgentMcpServerOptions) {
    this.stateStore = options.stateStore;
    this.runEngine = options.runEngine;
    this.tokenSecret = options.tokenSecret;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
  }

  private async assertRelatedRun(callerRun: RunRecord, targetRunId: string): Promise<RunRecord> {
    if (targetRunId === callerRun.id) return callerRun;
    const target = await this.stateStore.getRun(targetRunId);
    if (!target) {
      throw new Error(`Run '${targetRunId}' not found.`);
    }
    const isChild = target.parentRunId === callerRun.id;
    const isParent = callerRun.parentRunId === target.id;
    if (!isChild && !isParent) {
      throw new Error(
        `Access denied: run '${targetRunId}' is not a direct child or parent of run '${callerRun.id}'.`,
      );
    }
    return target;
  }

  async handleHttpRequest(req: Request): Promise<Response> {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed. Use POST with JSON-RPC 2.0." }), {
        status: 405,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const authHeader = req.headers.get("authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const verified = verifyRunScopedToken(bearer, this.tokenSecret);
    if (!verified) {
      return jsonRpcError(null, -32001, "Missing or invalid run-scoped MCP Bearer token.", 401);
    }

    const callerRun = await this.stateStore.getRun(verified.runId);
    if (!callerRun) {
      return jsonRpcError(null, -32001, `Caller run '${verified.runId}' no longer exists.`, 401);
    }

    // A finished run can start again for a reply, with a new token. `finishedAt` still holds the
    // previous end then, which keeps the old token from working again.
    if (
      isTerminalStatus(callerRun.status) ||
      (callerRun.finishedAt && verified.iat <= Date.parse(callerRun.finishedAt))
    ) {
      return jsonRpcError(null, -32001, "This token stopped working when its run ended.", 401);
    }

    let rpc: JsonRpcRequest;
    try {
      rpc = (await req.json()) as JsonRpcRequest;
    } catch {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON-RPC payload.", 400);
    }

    const method = rpc.method ?? "";

    if (method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }

    if (method === "ping") {
      return jsonRpcOk(rpc.id, {});
    }

    if (method === "initialize") {
      return jsonRpcOk(rpc.id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: {
          name: MULTI_AGENT_MCP_SERVER_NAME,
          version: "0.2.0",
        },
      });
    }

    if (method === "tools/list") {
      return jsonRpcOk(rpc.id, { tools: MULTI_AGENT_MCP_TOOLS });
    }

    if (method === "tools/call") {
      const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
      const args =
        rpc.params?.arguments && typeof rpc.params.arguments === "object"
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};

      try {
        const result = await this.invokeTool(callerRun, toolName, args);
        return jsonRpcOk(rpc.id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        return jsonRpcOk(rpc.id, {
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
          isError: true,
        });
      }
    }

    return jsonRpcError(rpc.id, -32601, `Method '${method}' not found.`);
  }

  private async invokeTool(
    callerRun: RunRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (toolName === "spawn_child_run") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) throw new Error("Tool argument 'prompt' is required.");

      const wait = args.wait === true;
      const spawned = await this.runEngine.spawnChildRun(
        callerRun.id,
        {
          prompt,
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.worker === "string" ? { worker: args.worker } : {}),
          ...(typeof args.harness === "string" ? { harness: args.harness } : {}),
          ...(typeof args.model === "string" ? { model: args.model } : {}),
        },
        { deferWake: wait },
      );

      if (wait) {
        const finalRun = await this.runEngine.executeRun(spawned.run.id, `mcp-parent:${callerRun.id}`);
        return {
          run: summarizeRunForMcp(finalRun),
          mailboxMessageId: spawned.mailbox.id,
        };
      }

      return {
        run: summarizeRunForMcp(spawned.run),
        mailboxMessageId: spawned.mailbox.id,
      };
    }

    if (toolName === "list_child_runs") {
      const children = await this.runEngine.listChildRuns(callerRun.id);
      return {
        parentRunId: callerRun.id,
        children: children.map(summarizeRunForMcp),
      };
    }

    if (toolName === "get_child_run") {
      const targetId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!targetId) throw new Error("Tool argument 'runId' is required.");
      const target = await this.assertRelatedRun(callerRun, targetId);
      const diff = await this.runEngine.getRunDiff(target.id);
      return {
        run: summarizeRunForMcp(target),
        diffStats: diff?.stats ?? null,
        ...(diff
          ? {
              branchName: diff.branchName ?? null,
              baseSha: diff.baseSha ?? null,
              unifiedDiff: truncateDiff(diff.unifiedDiff),
              untrackedFiles: diff.untrackedFiles,
            }
          : {}),
      };
    }

    if (toolName === "send_mailbox_message") {
      const toRunId = typeof args.toRunId === "string" ? args.toRunId.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!toRunId || !body) throw new Error("Tool arguments 'toRunId' and 'body' are required.");

      await this.assertRelatedRun(callerRun, toRunId);
      const kind = (
        typeof args.kind === "string" &&
        ["message", "question", "status", "result"].includes(args.kind)
          ? args.kind
          : "message"
      ) as RunMailboxKind;

      const message = await this.runEngine.postMailboxMessage({
        fromRunId: callerRun.id,
        toRunId,
        body,
        kind,
      });
      return { message };
    }

    if (toolName === "read_mailbox") {
      const unreadOnly = args.unreadOnly === true;
      const markAsRead = args.markAsRead === true;
      const all = await this.runEngine.listMailboxMessages(callerRun.id);
      const filtered = unreadOnly
        ? all.filter((m) => m.toRunId === callerRun.id && !m.readAt)
        : all;

      if (markAsRead) {
        const now = new Date().toISOString();
        for (const m of filtered) {
          if (m.toRunId === callerRun.id && !m.readAt) {
            await this.stateStore.markMailboxRead(m.id, now);
            m.readAt = now;
          }
        }
      }
      return { runId: callerRun.id, messages: filtered };
    }

    if (toolName === "wait_for_children") {
      const requestedIds = Array.isArray(args.runIds)
        ? args.runIds.map(String).filter(Boolean)
        : undefined;
      const timeoutSec = Math.min(
        120,
        Math.max(1, typeof args.timeoutSec === "number" ? args.timeoutSec : 60),
      );
      const deadline = Date.now() + timeoutSec * 1000;

      // Verify all requested IDs belong to this caller
      if (requestedIds) {
        for (const id of requestedIds) {
          await this.assertRelatedRun(callerRun, id);
        }
      }

      while (true) {
        const children = await this.runEngine.listChildRuns(callerRun.id);
        const scoped = requestedIds
          ? children.filter((c) => requestedIds.includes(c.id))
          : children;

        const allDone = scoped.every((c) => isTerminalStatus(c.status));
        if (allDone || Date.now() >= deadline) {
          const mailbox = await this.runEngine.listMailboxMessages(callerRun.id);
          const childIds = new Set(scoped.map((c) => c.id));
          return {
            completed: allDone,
            timedOut: !allDone,
            children: scoped.map(summarizeRunForMcp),
            results: mailbox.filter(
              (m) => m.toRunId === callerRun.id && childIds.has(m.fromRunId) && m.kind === "result",
            ),
          };
        }

        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
    }

    throw new Error(`Unknown MCP tool '${toolName}'.`);
  }
}

export function buildMultiAgentSystemPromptHint(runId: string): string {
  return [
    "",
    "# Multi-Agent Orchestration (SpecFoundry)",
    `You are running as Cloud Agent Run \`${runId}\` with the \`${MULTI_AGENT_MCP_SERVER_NAME}\` MCP server connected.`,
    "When a task benefits from parallel or specialized delegation, you can call:",
    "- `spawn_child_run` to launch a child sub-agent run (set `wait: true` to block for its result, or `wait: false` to run in parallel)",
    "- `wait_for_children` / `list_child_runs` / `get_child_run` to track child progress and outcomes",
    "- `get_child_run` returns each child's `unifiedDiff` and `untrackedFiles`: apply that patch to your own workspace (`git apply`) when you need the child's changes, since every child runs in its own sandbox",
    "- `read_mailbox` / `send_mailbox_message` to exchange durable messages with child runs or your parent run",
  ].join("\n");
}
