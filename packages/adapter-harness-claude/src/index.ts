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

const ANTHROPIC_API = "https://api.anthropic.com";

export interface ClaudeCodeAdapterOptions {
  /** Base directory inside the sandbox for staged runtime files (outside git repos). */
  runtimeDir?: string;
  /** Binary name or absolute path to the Claude Code CLI. */
  binary?: string;
  /** Skip interactive permission prompts inside isolated sandboxes (default true). */
  dangerouslySkipPermissions?: boolean;
}

/** Claude Code reports cached input apart from the rest. Here `inputTokens` is all of it, as for other agents. */
function readUsage(usage: Record<string, unknown>, costUsd: unknown): UsageMetrics {
  const cached = Number(usage.cache_read_input_tokens ?? 0);
  return {
    inputTokens: Number(usage.input_tokens ?? 0) + Number(usage.cache_creation_input_tokens ?? 0) + cached,
    outputTokens: Number(usage.output_tokens ?? 0),
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(typeof costUsd === "number" ? { costUsd } : {}),
  };
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly type = "claude-code";
  readonly sessionStatePaths = ["/root/.claude/projects", "/home/agent/.claude/projects"];
  readonly environmentAuthKeys = ["ANTHROPIC_API_KEY"];

  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly options: ClaudeCodeAdapterOptions;
  private readonly binary: string;
  private readonly skipPermissions: boolean;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.options = { ...options };
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/claude").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.binary = options.binary ?? "claude";
    this.skipPermissions = options.dangerouslySkipPermissions ?? true;
  }

  withRuntimeDir(runtimeDir: string): ClaudeCodeHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    return Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      options: { ...this.options, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
    }) as ClaudeCodeHarnessAdapter;
  }

  async findModelRoutes({ env }: HarnessModelRequest): Promise<ModelRoute[]> {
    if (env.CLAUDE_CODE_OAUTH_TOKEN) {
      throw new ModelRouteError("Claude Code signs in with a Claude subscription");
    }
    for (const name of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      if (env[name] && !/^(0|false)$/i.test(env[name])) {
        throw new ModelRouteError(`Claude Code signs in to a cloud provider (${name})`);
      }
    }
    // Claude Code prefers the first when both are set.
    const keyName = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].find((name) => env[name]);
    if (!keyName) throw new ModelRouteError("Claude Code has no API key, so it signs in by itself");
    return [{ id: "anthropic", api: "anthropic", upstream: env.ANTHROPIC_BASE_URL || ANTHROPIC_API, keyName }];
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};

    const sortedSkills = [...ctx.skills].sort((a, b) => a.name.localeCompare(b.name));
    const skillIndex =
      sortedSkills.length > 0
        ? [
            "",
            "# Available Skills",
            ...sortedSkills.map(
              (s) => `- ${s.name}: ${runtimeDir}/skills/${s.name}/SKILL.md`,
            ),
          ].join("\n")
        : "";

    files[`${runtimeDir}/system-prompt.md`] = `${ctx.systemPrompt.trim()}${skillIndex}\n`;

    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(ctx.mcpServers).sort()) {
      const entry = ctx.mcpServers[name]!;
      if (entry.url) {
        mcpServers[name] = {
          type: entry.url.includes("/mcp/") ? "http" : "sse",
          url: entry.url,
          ...(entry.headers ? { headers: entry.headers } : {}),
        };
      } else if (entry.command) {
        mcpServers[name] = {
          command: entry.command,
          ...(entry.args ? { args: entry.args } : {}),
          ...(entry.env ? { env: entry.env } : {}),
        };
      }
    }
    files[`${runtimeDir}/mcp.json`] = `${JSON.stringify({ mcpServers }, null, 2)}\n`;

    for (const skill of sortedSkills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }

    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    const cmd: string[] = [
      this.binary,
      "-p",
      req.prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--append-system-prompt-file",
      `${runtimeDir}/system-prompt.md`,
      "--mcp-config",
      `${runtimeDir}/mcp.json`,
    ];

    if (this.skipPermissions) {
      cmd.push("--dangerously-skip-permissions");
    }

    if (req.model && req.model.trim().length > 0) {
      cmd.push("--model", req.model);
    }

    if (req.resumeSessionId) {
      cmd.push("--resume", req.resumeSessionId);
    }

    const env: Record<string, string> = { ...req.authEnv };
    if (this.skipPermissions && req.containerIsolation) {
      // Claude Code refuses to skip permissions as root without this. The default sandbox image
      // has its own user, but many people's own images run as root.
      env.IS_SANDBOX = "1";
    }
    const [endpoint] = req.modelEndpoints ?? [];
    if (endpoint) {
      env.ANTHROPIC_BASE_URL = endpoint.url;
      // Claude Code otherwise loads every MCP tool up front when it doesn't recognize the address.
      if (endpoint.upstream === ANTHROPIC_API) env.ENABLE_TOOL_SEARCH ??= "true";
    }
    if (req.reasoningLevel) {
      env.CLAUDE_CODE_EFFORT_LEVEL = req.reasoningLevel;
    }

    return { cmd, env };
  }

  isResumeFailure(output: string): boolean {
    return output.includes("No conversation found with session ID");
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return null;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return null;
    }

    if (obj.type === "system" && obj.subtype === "init" && typeof obj.session_id === "string") {
      return {
        kind: "session_init",
        sessionId: obj.session_id,
        harnessType: this.type,
        ...(typeof obj.model === "string" ? { model: obj.model } : {}),
      };
    }

    if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use" && typeof b.name === "string") {
          return {
            kind: "tool_use",
            callId: typeof b.id === "string" ? b.id : "unknown",
            name: b.name,
            input: b.input ?? {},
          };
        }
        if (b.type === "text" && typeof b.text === "string") {
          return {
            kind: "assistant_text",
            text: b.text,
          };
        }
      }
    }

    if (obj.type === "user" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      const content = Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result") {
          return {
            kind: "tool_result",
            callId: typeof b.tool_use_id === "string" ? b.tool_use_id : "unknown",
            output: typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""),
            isError: b.is_error === true,
          };
        }
      }
    }

    if (obj.type === "result") {
      const isError = obj.is_error === true || obj.subtype === "error";
      const summary = typeof obj.result === "string" ? obj.result : undefined;
      return {
        kind: "run_completed",
        status: isError ? "failed" : "succeeded",
        ...(summary ? { summary } : {}),
        ...(obj.usage && typeof obj.usage === "object"
          ? { usage: readUsage(obj.usage as Record<string, unknown>, obj.total_cost_usd) }
          : {}),
      };
    }

    if (obj.type === "error") {
      return {
        kind: "error",
        code: typeof obj.code === "string" ? obj.code : "CLAUDE_ERROR",
        message: typeof obj.message === "string" ? obj.message : JSON.stringify(obj),
        fatal: true,
      };
    }

    return null;
  }
}
