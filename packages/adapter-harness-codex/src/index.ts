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

/** What `config/read` returns of Codex's settings, which can come from its files or a wrapper script. */
interface CodexConfig {
  model_provider?: string | null;
  openai_base_url?: string | null;
  model_providers?: Record<string, CodexProvider> | null;
}

interface CodexProvider {
  base_url?: string | null;
  env_key?: string | null;
  requires_openai_auth?: boolean | null;
}

const CONFIG_REQUEST_ID = 2;

function parseConfigReply(output: string): CodexConfig | undefined {
  for (const line of output.split("\n")) {
    try {
      const reply = JSON.parse(line) as { id?: number; result?: { config?: CodexConfig } };
      if (reply.id === CONFIG_REQUEST_ID) return reply.result?.config;
    } catch {
      // Codex also logs plain text.
    }
  }
  return undefined;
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

  async findModelRoutes({ env, run }: HarnessModelRequest): Promise<ModelRoute[]> {
    const requests = [
      { id: 1, method: "initialize", params: { clientInfo: { name: "server", version: "1" } } },
      { method: "initialized" },
      { id: CONFIG_REQUEST_ID, method: "config/read", params: { includeLayers: false } },
    ];
    // Codex stops when its input ends, so keep that open until it has answered. If Codex exits first,
    // the next empty line ends this too.
    const script = '{ printf "%s\\n" "$2"; for i in $(seq 30); do sleep 1; echo; done; } | "$1" app-server';
    const input = requests.map((request) => JSON.stringify(request)).join("\n");
    const config = parseConfigReply(
      await run(["sh", "-c", script, "sh", this.binary, input], { until: `"id":${CONFIG_REQUEST_ID},` }),
    );
    if (!config) throw new ModelRouteError("Codex didn't say which model provider it uses");

    const openAiKey = ["CODEX_API_KEY", "OPENAI_API_KEY"].find((name) => env[name]);
    const id = config.model_provider || "openai";
    if (id === "openai") {
      if (!openAiKey) throw new ModelRouteError("Codex has no API key, so it signs in by itself");
      const upstream = config.openai_base_url || "https://api.openai.com/v1";
      return [{ id, api: "openai", upstream, keyName: openAiKey }];
    }

    const provider = config.model_providers?.[id];
    const envKey = provider?.env_key || (provider?.requires_openai_auth ? openAiKey : undefined);
    if (!provider?.base_url || !envKey) {
      throw new ModelRouteError(`Codex signs in to '${id}' without a key from its environment`);
    }
    // A wrapper script may set the provider's variable from the one it gets.
    const keyName = env[envKey] ? envKey : openAiKey;
    if (!keyName) throw new ModelRouteError(`Codex has no key for '${id}' (${envKey})`);
    return [{ id, api: "openai", upstream: provider.base_url, keyName }];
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
    for (const { id, url } of req.modelEndpoints ?? []) {
      // Keep the provider's name: Codex won't continue a conversation that began with another one.
      const setting = id === "openai" ? "openai_base_url" : `model_providers.${id}.base_url`;
      cmd.push("-c", `${setting}=${tomlString(url)}`);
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
