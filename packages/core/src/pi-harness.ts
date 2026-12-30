import {
  type HarnessAdapter,
  type HarnessCommandRequest,
  type HarnessCommandSpec,
  type HarnessModelRequest,
  type HarnessStageContext,
  type ModelRoute,
  ModelRouteError,
  type NormalizedEvent,
  resolveInSandbox,
  type UsageMetrics,
} from "@deepagentsdk/factory-protocol";
import { formatPromptWithSkills, parseJsonObject } from "./custom-harnesses.ts";

export interface PiAdapterOptions {
  /** Base directory inside the sandbox for staged runtime files. */
  runtimeDir?: string;
  /** Binary name or absolute path to Pi. */
  binary?: string;
}

/** The providers Pi can use with a key, by the name in front of the model: `openai/gpt-5.5`. */
const PI_PROVIDERS: Array<ModelRoute & { /** What Pi's base URL has after `upstream`. */ path?: string }> = [
  { id: "anthropic", api: "anthropic", upstream: "https://api.anthropic.com", keyName: "ANTHROPIC_API_KEY" },
  { id: "openai", api: "openai", upstream: "https://api.openai.com/v1", keyName: "OPENAI_API_KEY" },
  { id: "google", api: "gemini", upstream: "https://generativelanguage.googleapis.com", path: "/v1beta", keyName: "GEMINI_API_KEY" },
  { id: "openrouter", api: "openai", upstream: "https://openrouter.ai/api/v1", keyName: "OPENROUTER_API_KEY" },
  { id: "deepseek", api: "openai", upstream: "https://api.deepseek.com", keyName: "DEEPSEEK_API_KEY" },
];

/** Pi calls OpenRouter's Claude models with Anthropic's API, except for the batch ones. */
const OPENROUTER_CLAUDE = /^openrouter\/~?anthropic\/(?!.*:batch)/;

/** Verified against Pi's settings schema and defaults (`retry.maxRetries`, `retry.baseDelayMs`). */
const PI_SETTINGS = {
  retry: { enabled: true, maxRetries: 4, baseDelayMs: 3000 },
};

/** Whether Pi's failure text is a transient model-connection failure. */
export function isTransientPiConnectionError(message: string | undefined): boolean {
  return typeof message === "string" && /connection error|ECONNREFUSED|ETIMEDOUT/i.test(message);
}

export class PiHarnessAdapter implements HarnessAdapter {
  readonly type = "pi";
  readonly sessionStatePaths: string[];
  readonly environmentAuthKeys = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
  ];

  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly options: PiAdapterOptions;
  private readonly binary: string;

  constructor(options: PiAdapterOptions = {}) {
    this.options = { ...options };
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/pi").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.binary = options.binary ?? "pi";
    this.sessionStatePaths = [`${this.runtimeDir}/sessions`];
  }

  withRuntimeDir(runtimeDir: string): PiHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    const clone = Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      options: { ...this.options, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
    }) as PiHarnessAdapter;
    (clone as { sessionStatePaths: string[] }).sessionStatePaths = [`${normalized}/sessions`];
    return clone;
  }

  async findModelRoutes({ env, model }: HarnessModelRequest): Promise<ModelRoute[]> {
    const provider = model?.includes("/") ? model.split("/")[0]! : undefined;
    const anthropicKey = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].find((name) => env[name]);
    if (anthropicKey === "ANTHROPIC_OAUTH_TOKEN" && (!provider || provider === "anthropic")) {
      throw new ModelRouteError("Pi signs in with a Claude subscription");
    }

    const routes = PI_PROVIDERS.flatMap(({ id, api, upstream, keyName }): ModelRoute[] => {
      if (id === "anthropic") {
        const canUse = anthropicKey && anthropicKey !== "ANTHROPIC_OAUTH_TOKEN";
        return canUse ? [{ id, api, upstream, keyName: anthropicKey }] : [];
      }
      if (!env[keyName]) return [];
      if (id === "openrouter" && model && OPENROUTER_CLAUDE.test(model)) {
        return [{ id, api: "anthropic", upstream: "https://openrouter.ai/api", keyName }];
      }
      return [{ id, api, upstream, keyName }];
    });
    if (provider && !routes.some(({ id }) => id === provider)) {
      throw new ModelRouteError(
        PI_PROVIDERS.some(({ id }) => id === provider)
          ? `Pi has no API key for '${provider}'`
          : `the server doesn't support Pi's provider '${provider}'`,
      );
    }
    if (routes.length === 0) throw new ModelRouteError("Pi has no API key the server knows");
    return routes;
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const { sortedSkills, content } = formatPromptWithSkills(ctx.systemPrompt, ctx.skills, runtimeDir);
    const files: Record<string, string> = { [`${runtimeDir}/system-prompt.md`]: content };

    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(ctx.mcpServers).sort()) {
      const { url, headers, command, args, env } = ctx.mcpServers[name]!;
      // Pi otherwise hides MCP tools behind a tool that runs code, and doesn't wait for their server.
      const exposure = "direct";
      if (url) mcpServers[name] = { url, ...(headers ? { headers } : {}), exposure };
      else if (command) mcpServers[name] = { command, ...(args ? { args } : {}), ...(env ? { env } : {}), exposure };
    }
    files[`${runtimeDir}/agent/mcp.json`] = `${JSON.stringify({ mcpServers }, null, 2)}\n`;
    files[`${runtimeDir}/agent/settings.json`] = `${JSON.stringify(PI_SETTINGS, null, 2)}\n`;

    if (ctx.modelEndpoints) {
      const providers = Object.fromEntries(
        ctx.modelEndpoints.map(({ id, url }) => {
          const path = PI_PROVIDERS.find((provider) => provider.id === id)?.path ?? "";
          return [id, { baseUrl: `${url}${path}` }];
        }),
      );
      files[`${runtimeDir}/agent/models.json`] = `${JSON.stringify({ providers }, null, 2)}\n`;
    }

    for (const skill of sortedSkills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }
    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    const cmd = [
      this.binary,
      "--mode",
      "json",
      "--session-dir",
      `${runtimeDir}/sessions`,
      "--append-system-prompt",
      `${runtimeDir}/system-prompt.md`,
      // Whether to load the repository's own Pi settings and extensions, which can run anything.
      req.containerIsolation ? "--approve" : "--no-approve",
    ];
    if (req.model?.trim()) cmd.push("--model", req.model);
    if (req.reasoningLevel) cmd.push("--thinking", req.reasoningLevel);
    if (req.resumeSessionId) {
      // A session belongs to a folder, and with `rootDir` that's a new one each time. Pi would ask
      // whether to continue in another folder, but it doesn't ask before copying the session.
      cmd.push(req.rootDir ? "--fork" : "--session", req.resumeSessionId);
    }
    // Pi takes an argument that starts with "@" as the name of a file to read.
    cmd.push("--", req.prompt.startsWith("@") ? ` ${req.prompt}` : req.prompt);

    return {
      cmd,
      env: {
        ...req.authEnv,
        PI_CODING_AGENT_DIR: `${runtimeDir}/agent`,
        // Only stops Pi's own requests at startup, such as its search for updates.
        PI_OFFLINE: "1",
      },
    };
  }

  isResumeFailure(output: string): boolean {
    return output.includes("No session found matching");
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const event = parseJsonObject(line) as PiEvent | null;
    switch (event?.type) {
      case "session":
        return event.id ? { kind: "session_init", sessionId: event.id, harnessType: this.type } : null;
      case "message_update": {
        const { type, content } = event.assistantMessageEvent ?? {};
        return type === "text_end" && content ? { kind: "assistant_text", text: content } : null;
      }
      case "message_end":
        return event.message?.role === "assistant" ? readUsage(event.message.usage) : null;
      case "compaction_end":
        return readUsage(event.result?.usage);
      case "tool_execution_start":
        return { kind: "tool_use", callId: event.toolCallId, name: event.toolName, input: event.args ?? {} };
      case "tool_execution_end":
        return {
          kind: "tool_result",
          callId: event.toolCallId,
          output: (event.result?.content ?? []).map(({ type, text }) => text ?? `[${type}]`).join("\n"),
          isError: event.isError === true,
        };
      case "auto_retry_start":
        return {
          kind: "error",
          code: "PI_RETRY",
          message: `Pi is trying again (${event.attempt} of ${event.maxAttempts}): ${readProviderError(event.errorMessage)}`,
          fatal: false,
        };
      case "agent_end": {
        if (event.willRetry) return null;
        const { stopReason, errorMessage } = event.messages?.filter(({ role }) => role === "assistant").at(-1) ?? {};
        if (stopReason === "error") {
          return { kind: "run_completed", status: "failed", summary: readProviderError(errorMessage) };
        }
        return { kind: "run_completed", status: stopReason === "aborted" ? "cancelled" : "succeeded" };
      }
      default:
        return null;
    }
  }
}

interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost?: { total?: number };
}

interface PiMessage {
  role: string;
  usage?: PiUsage;
  stopReason?: string;
  errorMessage?: string;
}

/** The lines of `pi --mode json` that are read here, from docs/json.md in Pi's package. */
type PiEvent =
  | { type: "session"; id?: string }
  | { type: "message_update"; assistantMessageEvent?: { type: string; content?: string } }
  | { type: "message_end"; message?: PiMessage }
  | { type: "compaction_end"; result?: { usage?: PiUsage } }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args?: unknown }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      result?: { content?: Array<{ type: string; text?: string }> };
      isError?: boolean;
    }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; errorMessage?: string }
  | { type: "agent_end"; messages?: PiMessage[]; willRetry?: boolean };

function readUsage(usage: PiUsage | undefined): NormalizedEvent | null {
  if (!usage) return null;
  // Pi's `input` leaves out what was cached.
  const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  if (inputTokens + usage.output === 0) return null;
  const metrics: UsageMetrics = { inputTokens, outputTokens: usage.output, cachedInputTokens: usage.cacheRead };
  if (usage.cost?.total) metrics.costUsd = usage.cost.total;
  return { kind: "usage", usage: metrics };
}

/** Takes the message out of the provider's reply: `400 {"error":{"message":"Your credit is too low"}}`. */
function readProviderError(text = "Pi's model request failed."): string {
  const [, status, body = ""] = text.match(/^(\d{3}) (\{.*\})$/s) ?? [];
  const reply = parseJsonObject(body) as { error?: { message?: unknown } } | null;
  const message = reply?.error?.message;
  return typeof message === "string" ? `${message} (HTTP ${status})` : text;
}
