import {
  type HarnessAdapter,
  type HarnessCommandRequest,
  type HarnessCommandSpec,
  type HarnessStageContext,
  type NormalizedEvent,
  resolveInSandbox,
} from "@specfoundry/protocol";

export interface ClaudeCodeAdapterOptions {
  /** Base directory inside the sandbox for staged runtime files (outside git repos). */
  runtimeDir?: string;
  /** Binary name or absolute path to the Claude Code CLI. */
  binary?: string;
  /** Skip interactive permission prompts inside isolated sandboxes (default true). */
  dangerouslySkipPermissions?: boolean;
}

export class ClaudeCodeHarnessAdapter implements HarnessAdapter {
  readonly type = "claude-code";
  readonly sessionStatePaths = ["/root/.claude/projects", "/home/agent/.claude/projects"];
  readonly environmentAuthKeys = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
  ];

  private readonly runtimeDir: string;
  private readonly binary: string;
  private readonly skipPermissions: boolean;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/claude").replace(/\/+$/, "");
    this.binary = options.binary ?? "claude";
    this.skipPermissions = options.dangerouslySkipPermissions ?? true;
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
    if (req.reasoningLevel) {
      env.CLAUDE_CODE_EFFORT_LEVEL = req.reasoningLevel;
    }
    // Anthropic-compatible gateway (e.g. OpenRouter's https://openrouter.ai/api) authenticates with
    // a bearer ANTHROPIC_AUTH_TOKEN. A real ANTHROPIC_API_KEY alongside it makes Claude Code treat
    // the request as direct-Anthropic, so blank it as the gateway instructions require.
    if (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_AUTH_TOKEN) {
      env.ANTHROPIC_API_KEY = "";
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
      if (obj.usage && typeof obj.usage === "object" && !isError && !summary) {
        const u = obj.usage as Record<string, unknown>;
        return {
          kind: "usage",
          usage: {
            inputTokens: Number(u.input_tokens ?? 0),
            outputTokens: Number(u.output_tokens ?? 0),
            ...(typeof u.cache_read_input_tokens === "number"
              ? { cachedInputTokens: u.cache_read_input_tokens }
              : {}),
            ...(typeof obj.total_cost_usd === "number" ? { costUsd: obj.total_cost_usd } : {}),
          },
        };
      }
      return {
        kind: "run_completed",
        status: isError ? "failed" : "succeeded",
        ...(summary ? { summary } : {}),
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
