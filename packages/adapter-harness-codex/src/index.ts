import {
  type HarnessAdapter,
  type HarnessCommandRequest,
  type HarnessCommandSpec,
  type HarnessStageContext,
  type NormalizedEvent,
  resolveInSandbox,
} from "@specfoundry/protocol";

export interface CodexAdapterOptions {
  runtimeDir?: string;
  binary?: string;
  fullAuto?: boolean;
  /** OpenAI-compatible API base URL (e.g. https://openrouter.ai/api/v1). Defaults to OPENAI_BASE_URL. */
  baseUrl?: string;
  /** Wire protocol used with the custom provider. Codex removed "chat"; default "responses". */
  wireApi?: "responses" | "chat";
  /** Provider id written to `model_providers.<id>`. Reserved ids: openai, ollama, lmstudio. */
  providerName?: string;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export class CodexHarnessAdapter implements HarnessAdapter {
  readonly type = "codex";
  readonly sessionStatePaths: string[];

  private readonly runtimeDir: string;
  private readonly binary: string;
  private readonly fullAuto: boolean;
  private readonly baseUrl?: string;
  private readonly wireApi: string;
  private readonly providerName: string;

  readonly environmentAuthKeys = ["OPENAI_API_KEY", "OPENAI_BASE_URL"];

  constructor(options: CodexAdapterOptions = {}) {
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/codex").replace(/\/+$/, "");
    // Codex keeps its login in `auth.json` next to this folder, so don't save the whole directory.
    this.sessionStatePaths = [`${this.runtimeDir}/sessions`];
    this.binary = options.binary ?? "codex";
    this.fullAuto = options.fullAuto ?? true;
    const configured = (options.baseUrl ?? "").trim();
    this.baseUrl = configured.length > 0 ? configured.replace(/\/+$/, "") : undefined;
    this.wireApi = options.wireApi ?? "responses";
    this.providerName = options.providerName ?? "openai-compatible";
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};
    const sortedSkills = [...ctx.skills].sort((a, b) => a.name.localeCompare(b.name));

    const skillLines =
      sortedSkills.length > 0
        ? [
            "",
            "# Available Skills",
            ...sortedSkills.map((s) => `- ${s.name}: ${runtimeDir}/skills/${s.name}/SKILL.md`),
          ].join("\n")
        : "";

    files[`${runtimeDir}/instructions.md`] = `${ctx.systemPrompt.trim()}${skillLines}\n`;

    const tomlLines: string[] = [
      `model_instructions_file = ${tomlString(`${runtimeDir}/instructions.md`)}`,
    ];

    // Custom OpenAI-compatible endpoint (OpenRouter, LiteLLM, vLLM, ...). Codex only honors
    // model_provider/model_providers in its user-level config, which is this file via CODEX_HOME.
    if (this.baseUrl) {
      tomlLines.push(
        `model_provider = ${tomlString(this.providerName)}`,
        "",
        `[model_providers.${this.providerName}]`,
        `name = ${tomlString(this.providerName)}`,
        `base_url = ${tomlString(this.baseUrl)}`,
        `wire_api = ${tomlString(this.wireApi)}`,
        `env_key = ${tomlString("OPENAI_API_KEY")}`,
      );
    }

    for (const name of Object.keys(ctx.mcpServers).sort()) {
      const entry = ctx.mcpServers[name]!;
      tomlLines.push("", `[mcp_servers.${tomlString(name)}]`);
      if (entry.url) {
        tomlLines.push(`url = ${tomlString(entry.url)}`);
        if (entry.headers && Object.keys(entry.headers).length > 0) {
          const pairs = Object.keys(entry.headers)
            .sort()
            .map((k) => `${tomlString(k)} = ${tomlString(entry.headers![k]!)}`)
            .join(", ");
          tomlLines.push(`http_headers = { ${pairs} }`);
        }
      } else if (entry.command) {
        tomlLines.push(`command = ${tomlString(entry.command)}`);
        if (entry.args && entry.args.length > 0) {
          tomlLines.push(`args = [${entry.args.map(tomlString).join(", ")}]`);
        }
      }
    }

    files[`${runtimeDir}/config.toml`] = `${tomlLines.join("\n")}\n`;

    for (const skill of sortedSkills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }

    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    const cmd: string[] = [this.binary, "exec"];

    if (req.resumeSessionId) {
      cmd.push("resume", req.resumeSessionId);
    }

    // Runs without a repository start in an empty folder, which Codex otherwise refuses.
    cmd.push("--json", "--skip-git-repo-check");
    if (this.fullAuto) {
      // Codex's own sandbox can't start inside a container, so there the container takes its place.
      if (req.containerIsolation) cmd.push("--dangerously-bypass-approvals-and-sandbox");
      else cmd.push("-c", 'sandbox_mode="workspace-write"');
    }
    if (req.model && req.model.trim().length > 0) {
      cmd.push("--model", req.model);
    }
    if (req.reasoningLevel) {
      cmd.push("-c", `model_reasoning_effort=${req.reasoningLevel}`);
    }
    cmd.push(req.prompt);

    return {
      cmd,
      env: {
        // `codex exec` reads its key only from CODEX_API_KEY.
        ...(req.authEnv.OPENAI_API_KEY ? { CODEX_API_KEY: req.authEnv.OPENAI_API_KEY } : {}),
        ...req.authEnv,
        ...(this.baseUrl ? { OPENAI_BASE_URL: this.baseUrl } : {}),
        CODEX_HOME: runtimeDir,
      },
    };
  }

  isResumeFailure(output: string): boolean {
    return /thread\/resume failed|no rollout found/.test(output);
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

    if (obj.type === "thread.started" && typeof obj.thread_id === "string") {
      return {
        kind: "session_init",
        sessionId: obj.thread_id,
        harnessType: this.type,
      };
    }

    if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        return { kind: "assistant_text", text: item.text };
      }
      if (item.type === "command_execution") {
        return {
          kind: "tool_result",
          callId: typeof item.id === "string" ? item.id : "cmd",
          output: typeof item.aggregated_output === "string" ? item.aggregated_output : "",
          isError: typeof item.exit_code === "number" && item.exit_code !== 0,
        };
      }
    }

    if (obj.type === "item.started" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.type === "command_execution") {
        return {
          kind: "tool_use",
          callId: typeof item.id === "string" ? item.id : "cmd",
          name: "command_execution",
          input: { command: item.command },
        };
      }
    }

    if (obj.type === "turn.completed") {
      if (obj.usage && typeof obj.usage === "object") {
        const u = obj.usage as Record<string, unknown>;
        return {
          kind: "usage",
          usage: {
            inputTokens: Number(u.input_tokens ?? 0),
            outputTokens: Number(u.output_tokens ?? 0),
            ...(typeof u.cached_input_tokens === "number"
              ? { cachedInputTokens: u.cached_input_tokens }
              : {}),
          },
        };
      }
      return { kind: "run_completed", status: "succeeded" };
    }

    if (obj.type === "turn.failed" || obj.type === "error") {
      const errObj = (obj.error ?? obj) as Record<string, unknown>;
      return {
        kind: "error",
        code: typeof errObj.code === "string" ? errObj.code : "CODEX_ERROR",
        message: typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj),
        fatal: true,
      };
    }

    return null;
  }
}
