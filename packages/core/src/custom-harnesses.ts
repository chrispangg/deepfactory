import {
  type HarnessAdapter,
  type HarnessCommandRequest,
  type HarnessCommandSpec,
  type HarnessModelRequest,
  type HarnessSessionRequest,
  type HarnessStageContext,
  type ModelRoute,
  ModelRouteError,
  type NormalizedEvent,
  resolveInSandbox,
} from "@deepagentsdk/factory-protocol";
import { withBothSettingNames } from "@deepagentsdk/factory-protocol";

export function formatPromptWithSkills(
  systemPrompt: string,
  skills: HarnessStageContext["skills"],
  runtimeDir: string,
): { sortedSkills: HarnessStageContext["skills"]; content: string } {
  const sortedSkills = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  const skillIndex =
    sortedSkills.length > 0
      ? [
          "",
          "# Available Skills",
          ...sortedSkills.map((s) => `- ${s.name}: ${runtimeDir}/skills/${s.name}/SKILL.md`),
        ].join("\n")
      : "";

  return {
    sortedSkills,
    content: `${systemPrompt.trim()}${skillIndex}\n`,
  };
}

export function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractUsageNumbers(raw: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
} {
  const cacheObj =
    raw.cache && typeof raw.cache === "object" && !Array.isArray(raw.cache)
      ? (raw.cache as Record<string, unknown>)
      : undefined;

  const inputTokens = Number(
    raw.inputTokens ?? raw.input_tokens ?? raw.input ?? raw.promptTokenCount ?? 0,
  );
  const outputTokens = Number(
    raw.outputTokens ?? raw.output_tokens ?? raw.output ?? raw.candidatesTokenCount ?? 0,
  );
  const cachedRaw =
    raw.cachedInputTokens ??
    raw.cached_input_tokens ??
    raw.cache_read_input_tokens ??
    raw.cachedContentTokenCount ??
    cacheObj?.read;
  const costRaw = raw.costUsd ?? raw.cost_usd ?? raw.total_cost_usd ?? raw.cost;

  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(typeof cachedRaw === "number" && Number.isFinite(cachedRaw)
      ? { cachedInputTokens: cachedRaw }
      : {}),
    ...(typeof costRaw === "number" && Number.isFinite(costRaw) ? { costUsd: costRaw } : {}),
  };
}

// ---------------------------------------------------------------------------
// 1. OpenCodeHarnessAdapter
// ---------------------------------------------------------------------------

export interface OpenCodeAdapterOptions {
  /** Base directory inside the sandbox for staged runtime files. */
  runtimeDir?: string;
  /** Binary name or absolute path to the OpenCode CLI. */
  binary?: string;
}

/** The providers OpenCode can use with a key, by the name in front of the model: `openai/gpt-5.5`. */
const OPENCODE_PROVIDERS: Array<ModelRoute & { /** What OpenCode adds to `upstream` in its base URL. */ path?: string }> = [
  { id: "anthropic", api: "anthropic", upstream: "https://api.anthropic.com", path: "/v1", keyName: "ANTHROPIC_API_KEY" },
  { id: "openai", api: "openai", upstream: "https://api.openai.com/v1", keyName: "OPENAI_API_KEY" },
  { id: "google", api: "gemini", upstream: "https://generativelanguage.googleapis.com", path: "/v1beta", keyName: "GEMINI_API_KEY" },
  { id: "openrouter", api: "openai", upstream: "https://openrouter.ai/api/v1", keyName: "OPENROUTER_API_KEY" },
  { id: "deepseek", api: "openai", upstream: "https://api.deepseek.com", keyName: "DEEPSEEK_API_KEY" },
];

export class OpenCodeHarnessAdapter implements HarnessAdapter {
  readonly type = "opencode";
  readonly sessionStatePaths: string[];

  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly options: OpenCodeAdapterOptions;
  private readonly sessionFile: string;
  private readonly binary: string;

  readonly environmentAuthKeys = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
  ];

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.options = { ...options };
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/opencode").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.binary = options.binary ?? "opencode";
    // OpenCode's own data folder also holds its logins, so save an export of the session instead.
    this.sessionFile = `${this.runtimeDir}/session.json`;
    this.sessionStatePaths = [this.sessionFile];
  }

  withRuntimeDir(runtimeDir: string): OpenCodeHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    const clone = Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      options: { ...this.options, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
      sessionFile: `${normalized}/session.json`,
    }) as OpenCodeHarnessAdapter;
    (clone as { sessionStatePaths: string[] }).sessionStatePaths = [`${normalized}/session.json`];
    return clone;
  }

  async findModelRoutes({ env, model }: HarnessModelRequest): Promise<ModelRoute[]> {
    const routes = OPENCODE_PROVIDERS.filter(({ keyName }) => env[keyName]);
    const provider = model?.includes("/") ? model.split("/")[0]! : undefined;
    if (provider && !routes.some(({ id }) => id === provider)) {
      throw new ModelRouteError(
        OPENCODE_PROVIDERS.some(({ id }) => id === provider)
          ? `OpenCode has no API key for '${provider}'`
          : `the server doesn't support OpenCode's provider '${provider}'`,
      );
    }
    if (routes.length === 0) throw new ModelRouteError("OpenCode has no API key the server knows");
    return routes.map(({ id, api, upstream, keyName }) => ({ id, api, upstream, keyName }));
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};
    const { sortedSkills, content } = formatPromptWithSkills(
      ctx.systemPrompt,
      ctx.skills,
      runtimeDir,
    );

    const instructionsPath = `${runtimeDir}/instructions.md`;
    files[instructionsPath] = content;

    const mcp: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(ctx.mcpServers).sort()) {
      const entry = ctx.mcpServers[name]!;
      if (entry.url) {
        mcp[name] = {
          type: "remote",
          url: entry.url,
          ...(entry.headers ? { headers: entry.headers } : {}),
          enabled: true,
        };
      } else if (entry.command) {
        mcp[name] = {
          type: "local",
          command: [entry.command, ...(entry.args ?? [])],
          ...(entry.env ? { environment: entry.env } : {}),
          enabled: true,
        };
      }
    }

    files[`${runtimeDir}/opencode.json`] = `${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        instructions: [instructionsPath],
        mcp,
      },
      null,
      2,
    )}\n`;

    for (const skill of sortedSkills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }

    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    const cmd: string[] = [this.binary, "run", "--format", "json"];

    if (req.model && req.model.trim().length > 0) {
      cmd.push("--model", req.model);
    }

    if (req.resumeSessionId) {
      cmd.push("--session", req.resumeSessionId);
    }

    cmd.push(req.prompt);

    const env: Record<string, string> = {
      ...(req.authEnv.GEMINI_API_KEY
        ? { GOOGLE_GENERATIVE_AI_API_KEY: req.authEnv.GEMINI_API_KEY }
        : {}),
      ...req.authEnv,
      OPENCODE_CONFIG: `${runtimeDir}/opencode.json`,
    };
    if (req.modelEndpoints?.length) {
      // OpenCode reads this after every settings file, including one in the repository.
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        provider: Object.fromEntries(
          req.modelEndpoints.map(({ id, url }) => {
            const path = OPENCODE_PROVIDERS.find((provider) => provider.id === id)?.path ?? "";
            return [id, { options: { baseURL: `${url}${path}` } }];
          }),
        ),
      });
    }
    if (req.reasoningLevel) {
      env.OPENCODE_REASONING_EFFORT = req.reasoningLevel;
    }

    return { cmd, env };
  }

  buildSessionExport({ sessionId, rootDir }: HarnessSessionRequest): HarnessCommandSpec {
    const file = resolveInSandbox(rootDir, this.sessionFile);
    // Leave no file behind on failure: an older export would quietly drop the latest messages.
    const script =
      '"$1" export "$2" > "$3.new" && mv "$3.new" "$3" || { rm -f "$3.new" "$3"; exit 1; }';
    return { cmd: ["sh", "-c", script, "sh", this.binary, sessionId, file], env: {} };
  }

  buildSessionImport({ rootDir }: HarnessSessionRequest): HarnessCommandSpec {
    const file = resolveInSandbox(rootDir, this.sessionFile);
    return { cmd: [this.binary, "import", file], env: {} };
  }

  isResumeFailure(output: string): boolean {
    return output.includes("Session not found");
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const obj = parseJsonObject(line);
    if (!obj) return null;

    const eventType = typeof obj.type === "string" ? obj.type : "";
    const part =
      obj.part && typeof obj.part === "object" && !Array.isArray(obj.part)
        ? (obj.part as Record<string, unknown>)
        : undefined;

    if (
      eventType === "session" ||
      eventType === "session.created" ||
      eventType === "session_start" ||
      eventType === "step_start" ||
      eventType === "init"
    ) {
      const sessionId =
        typeof obj.sessionID === "string"
          ? obj.sessionID
          : typeof obj.sessionId === "string"
            ? obj.sessionId
            : typeof obj.session_id === "string"
              ? obj.session_id
              : typeof part?.sessionID === "string"
                ? part.sessionID
                : undefined;
      if (sessionId) {
        const model =
          typeof obj.model === "string"
            ? obj.model
            : typeof part?.model === "string"
              ? part.model
              : undefined;
        return {
          kind: "session_init",
          sessionId,
          harnessType: this.type,
          ...(model ? { model } : {}),
        };
      }
    }

    if (eventType === "text" || eventType === "assistant" || eventType === "message") {
      const text =
        typeof part?.text === "string"
          ? part.text
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.content === "string"
              ? obj.content
              : undefined;
      if (text !== undefined) {
        return { kind: "assistant_text", text };
      }
    }

    if (eventType === "tool_use" || eventType === "tool.call" || eventType === "tool_call") {
      const state =
        part?.state && typeof part.state === "object" && !Array.isArray(part.state)
          ? (part.state as Record<string, unknown>)
          : undefined;
      const callId =
        typeof part?.callID === "string"
          ? part.callID
          : typeof part?.id === "string"
            ? part.id
            : typeof obj.callID === "string"
              ? obj.callID
              : typeof obj.callId === "string"
                ? obj.callId
                : typeof obj.id === "string"
                  ? obj.id
                  : "tool-call";
      const name =
        typeof part?.tool === "string"
          ? part.tool
          : typeof obj.tool === "string"
            ? obj.tool
            : typeof obj.name === "string"
              ? obj.name
              : "tool";

      if (state && (state.status === "completed" || state.status === "error") && "output" in state) {
        return {
          kind: "tool_result",
          callId,
          output:
            typeof state.output === "string" ? state.output : JSON.stringify(state.output ?? ""),
          isError: state.status === "error" || Boolean(state.error),
        };
      }

      const input = state?.input ?? part?.input ?? obj.input ?? obj.args ?? {};
      return {
        kind: "tool_use",
        callId,
        name,
        input,
      };
    }

    if (eventType === "tool_result" || eventType === "tool.result") {
      const callId =
        typeof part?.callID === "string"
          ? part.callID
          : typeof obj.callID === "string"
            ? obj.callID
            : typeof obj.callId === "string"
              ? obj.callId
              : typeof obj.id === "string"
                ? obj.id
                : "tool-call";
      const rawOutput = part?.output ?? obj.output ?? obj.result ?? obj.content ?? "";
      return {
        kind: "tool_result",
        callId,
        output: typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput),
        isError: obj.isError === true || obj.is_error === true || Boolean(obj.error),
      };
    }

    if (eventType === "step_finish" || eventType === "usage") {
      const tokenObj =
        part?.tokens && typeof part.tokens === "object"
          ? ({
              ...(part.tokens as Record<string, unknown>),
              ...(typeof part.cost === "number" ? { cost: part.cost } : {}),
            } as Record<string, unknown>)
          : obj.tokens && typeof obj.tokens === "object"
            ? (obj.tokens as Record<string, unknown>)
            : obj.usage && typeof obj.usage === "object"
              ? (obj.usage as Record<string, unknown>)
              : obj;
      return {
        kind: "usage",
        usage: extractUsageNumbers(tokenObj),
      };
    }

    if (
      eventType === "done" ||
      eventType === "result" ||
      eventType === "session.idle" ||
      eventType === "completed"
    ) {
      const isError =
        obj.is_error === true || obj.isError === true || obj.status === "error" || obj.status === "failed";
      const summary =
        typeof obj.summary === "string"
          ? obj.summary
          : typeof obj.result === "string"
            ? obj.result
            : typeof part?.text === "string"
              ? part.text
              : undefined;
      return {
        kind: "run_completed",
        status: isError ? "failed" : "succeeded",
        ...(summary ? { summary } : {}),
      };
    }

    if (eventType === "error") {
      const errObj =
        obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
          ? (obj.error as Record<string, unknown>)
          : obj;
      return {
        kind: "error",
        code: typeof errObj.code === "string" ? errObj.code : "OPENCODE_ERROR",
        message:
          typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj),
        fatal: true,
      };
    }

    return null;
  }
}

// ---------------------------------------------------------------------------
// 2. GeminiCliHarnessAdapter
// ---------------------------------------------------------------------------

export interface GeminiCliAdapterOptions {
  /** Base directory inside the sandbox for staged runtime files. */
  runtimeDir?: string;
  /** Binary name or absolute path to the Gemini CLI. */
  binary?: string;
  /** Enable non-interactive auto-approval inside isolated sandboxes (default true). */
  yolo?: boolean;
}

export class GeminiCliHarnessAdapter implements HarnessAdapter {
  readonly type = "gemini-cli";
  readonly sessionStatePaths = ["/root/.gemini/tmp", "/home/agent/.gemini/tmp"];
  readonly environmentAuthKeys = ["GEMINI_API_KEY"];

  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly options: GeminiCliAdapterOptions;
  private readonly binary: string;
  private readonly yolo: boolean;

  constructor(options: GeminiCliAdapterOptions = {}) {
    this.options = { ...options };
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/gemini").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.binary = options.binary ?? "gemini";
    this.yolo = options.yolo ?? true;
  }

  withRuntimeDir(runtimeDir: string): GeminiCliHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    return Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      options: { ...this.options, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
    }) as GeminiCliHarnessAdapter;
  }

  async findModelRoutes({ env }: HarnessModelRequest): Promise<ModelRoute[]> {
    if (/^(1|true)$/i.test(env.GOOGLE_GENAI_USE_VERTEXAI ?? "")) {
      throw new ModelRouteError("Gemini CLI signs in to Vertex AI");
    }
    if (!env.GEMINI_API_KEY) {
      throw new ModelRouteError("Gemini CLI has no GEMINI_API_KEY, so it signs in by itself");
    }
    const upstream = env.GOOGLE_GEMINI_BASE_URL || "https://generativelanguage.googleapis.com";
    return [{ id: "google", api: "gemini", upstream, keyName: "GEMINI_API_KEY" }];
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};
    const { sortedSkills, content } = formatPromptWithSkills(
      ctx.systemPrompt,
      ctx.skills,
      runtimeDir,
    );

    const geminiMdPath = `${runtimeDir}/GEMINI.md`;
    files[geminiMdPath] = content;

    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const name of Object.keys(ctx.mcpServers).sort()) {
      const entry = ctx.mcpServers[name]!;
      if (entry.url) {
        mcpServers[name] = {
          httpUrl: entry.url,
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

    files[`${runtimeDir}/.gemini/settings.json`] = `${JSON.stringify(
      {
        contextFileName: geminiMdPath,
        mcpServers,
        // With another address, Gemini CLI otherwise expects a different kind of sign-in.
        ...(ctx.modelEndpoints ? { security: { auth: { selectedType: "gemini-api-key" } } } : {}),
      },
      null,
      2,
    )}\n`;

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
    ];

    if (this.yolo) {
      cmd.push("--yolo");
    }

    if (req.model && req.model.trim().length > 0) {
      cmd.push("--model", req.model);
    }

    if (req.resumeSessionId) {
      cmd.push("--resume", req.resumeSessionId);
    }

    const env: Record<string, string> = {
      ...req.authEnv,
      ...(req.rootDir ? { GEMINI_CLI_HOME: runtimeDir } : {}),
      GEMINI_SYSTEM_MD: `${runtimeDir}/GEMINI.md`,
    };
    const [endpoint] = req.modelEndpoints ?? [];
    if (endpoint) env.GOOGLE_GEMINI_BASE_URL = endpoint.url;
    if (this.yolo && req.containerIsolation) {
      // Gemini CLI won't run headless in a folder nobody has marked as trusted.
      env.GEMINI_CLI_TRUST_WORKSPACE = "true";
    }
    if (req.reasoningLevel) {
      env.GEMINI_REASONING_EFFORT = req.reasoningLevel;
    }

    if (!req.rootDir) {
      // Gemini CLI only takes system settings that root owns, and these belong to the agent. So make
      // them its user settings, unless the image has some. A link, because each turn stages them anew.
      const script = 'mkdir -p ~/.gemini; ln -s "$0" ~/.gemini/settings.json 2>/dev/null; exec "$@"';
      cmd.unshift("sh", "-c", script, `${runtimeDir}/.gemini/settings.json`);
    }

    return { cmd, env };
  }

  isResumeFailure(output: string): boolean {
    return output.includes("Error resuming session");
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const obj = parseJsonObject(line);
    if (!obj) return null;

    const eventType = typeof obj.type === "string" ? obj.type : "";

    if (eventType === "init") {
      const sessionId =
        typeof obj.session_id === "string"
          ? obj.session_id
          : typeof obj.sessionId === "string"
            ? obj.sessionId
            : undefined;
      if (sessionId) {
        return {
          kind: "session_init",
          sessionId,
          harnessType: this.type,
          ...(typeof obj.model === "string" ? { model: obj.model } : {}),
        };
      }
    }

    if (eventType === "message") {
      const role = typeof obj.role === "string" ? obj.role : "";
      if ((role === "assistant" || role === "model") && typeof obj.content === "string") {
        return {
          kind: "assistant_text",
          text: obj.content,
        };
      }
    }

    if (eventType === "tool_use") {
      const name =
        typeof obj.tool_name === "string"
          ? obj.tool_name
          : typeof obj.name === "string"
            ? obj.name
            : "tool";
      const callId =
        typeof obj.tool_id === "string"
          ? obj.tool_id
          : typeof obj.callId === "string"
            ? obj.callId
            : typeof obj.id === "string"
              ? obj.id
              : "gemini-tool";
      return {
        kind: "tool_use",
        callId,
        name,
        input: obj.parameters ?? obj.input ?? {},
      };
    }

    if (eventType === "tool_result") {
      const callId =
        typeof obj.tool_id === "string"
          ? obj.tool_id
          : typeof obj.callId === "string"
            ? obj.callId
            : typeof obj.id === "string"
              ? obj.id
              : "gemini-tool";
      const rawOutput = obj.output ?? obj.result ?? "";
      return {
        kind: "tool_result",
        callId,
        output: typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput),
        isError: obj.status === "error" || obj.is_error === true || obj.isError === true,
      };
    }

    if (eventType === "usage" || eventType === "stats") {
      const statsObj =
        obj.stats && typeof obj.stats === "object"
          ? (obj.stats as Record<string, unknown>)
          : obj.usage && typeof obj.usage === "object"
            ? (obj.usage as Record<string, unknown>)
            : obj;
      return {
        kind: "usage",
        usage: extractUsageNumbers(statsObj),
      };
    }

    if (eventType === "result") {
      const isError =
        obj.status === "error" ||
        obj.status === "failed" ||
        obj.is_error === true ||
        obj.isError === true;
      const summary =
        typeof obj.response === "string"
          ? obj.response
          : typeof obj.result === "string"
            ? obj.result
            : typeof obj.summary === "string"
              ? obj.summary
              : undefined;

      if (
        !isError &&
        !summary &&
        obj.status === undefined &&
        obj.stats &&
        typeof obj.stats === "object"
      ) {
        return {
          kind: "usage",
          usage: extractUsageNumbers(obj.stats as Record<string, unknown>),
        };
      }

      return {
        kind: "run_completed",
        status: isError ? "failed" : "succeeded",
        ...(summary ? { summary } : {}),
      };
    }

    if (eventType === "error") {
      return {
        kind: "error",
        code: typeof obj.code === "string" ? obj.code : "GEMINI_CLI_ERROR",
        message: typeof obj.message === "string" ? obj.message : JSON.stringify(obj),
        fatal: true,
      };
    }

    return null;
  }
}

// ---------------------------------------------------------------------------
// 3. CustomCliHarnessAdapter (declarative config from runtime.yaml)
// ---------------------------------------------------------------------------

export interface CustomHarnessConfig {
  /** Unique harness identifier referenced in worker.md or CLI `--harness`. */
  type: string;
  /** Executable binary name or absolute path. */
  binary: string;
  /** Optional base directory inside the sandbox for staged config files. */
  runtimeDir?: string;
  /**
   * Optional argument template supporting placeholders:
   * `{{prompt}}`, `{{model}}`, `{{resumeSessionId}}`, `{{reasoningLevel}}`,
   * `{{runtimeDir}}`, `{{systemPromptFile}}`, `{{mcpConfigFile}}`.
   */
  argsTemplate?: string[];
  /** Optional flag preceding the prompt when `{{prompt}}` is not in `argsTemplate` (e.g. `"-p"`). */
  promptFlag?: string;
  /** Optional flag preceding the model when `{{model}}` is not in `argsTemplate` (e.g. `"--model"`). */
  modelFlag?: string;
  /** Optional flag preceding resumeSessionId when `{{resumeSessionId}}` is not in `argsTemplate` (e.g. `"--resume"`). */
  resumeFlag?: string;
  /** Static environment variables injected into the custom CLI invocation. */
  env?: Record<string, string>;
  /** Output parsing mode: `"ndjson"` (structured JSON lines) or `"plain"` (plain text lines). */
  outputFormat?: "ndjson" | "plain";
  /** Optional sandbox paths containing resumable session state for checkpoints. */
  sessionStatePaths?: string[];
}

export class CustomCliHarnessAdapter implements HarnessAdapter {
  readonly type: string;
  readonly sessionStatePaths: string[];

  private readonly binary: string;
  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly config: CustomHarnessConfig;
  private readonly argsTemplate: string[];
  private readonly promptFlag?: string;
  private readonly modelFlag?: string;
  private readonly resumeFlag?: string;
  private readonly staticEnv: Record<string, string>;
  private readonly outputFormat: "ndjson" | "plain";

  constructor(config: CustomHarnessConfig) {
    if (!config.type || config.type.trim().length === 0) {
      throw new Error("CustomHarnessConfig requires a non-empty 'type'.");
    }
    if (!config.binary || config.binary.trim().length === 0) {
      throw new Error(`CustomHarnessConfig '${config.type}' requires a non-empty 'binary'.`);
    }

    this.config = { ...config };
    this.type = config.type.trim();
    this.binary = config.binary.trim();
    this.runtimeDir = (config.runtimeDir ?? `/run/factory/custom/${this.type}`).replace(/\/+$/, "");
    this.runtimeDirExplicit = config.runtimeDir !== undefined;
    this.argsTemplate = [...(config.argsTemplate ?? [])];
    this.promptFlag = config.promptFlag;
    this.modelFlag = config.modelFlag;
    this.resumeFlag = config.resumeFlag;
    this.staticEnv = { ...(config.env ?? {}) };
    this.outputFormat = config.outputFormat === "plain" ? "plain" : "ndjson";
    this.sessionStatePaths = [...(config.sessionStatePaths ?? [])];
  }

  withRuntimeDir(runtimeDir: string): CustomCliHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    return Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      config: { ...this.config, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
    }) as CustomCliHarnessAdapter;
  }

  async findModelRoutes(): Promise<ModelRoute[]> {
    throw new ModelRouteError("DeepFactory can't send a custom agent's model requests through the server");
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};
    const { sortedSkills, content } = formatPromptWithSkills(
      ctx.systemPrompt,
      ctx.skills,
      runtimeDir,
    );

    const systemPromptPath = `${runtimeDir}/system-prompt.md`;
    const mcpConfigPath = `${runtimeDir}/mcp.json`;
    files[systemPromptPath] = content;

    const mcpServers: Record<string, unknown> = {};
    for (const name of Object.keys(ctx.mcpServers).sort()) {
      mcpServers[name] = ctx.mcpServers[name]!;
    }
    files[mcpConfigPath] = `${JSON.stringify({ mcpServers }, null, 2)}\n`;

    files[`${runtimeDir}/harness.json`] = `${JSON.stringify(
      {
        type: this.type,
        binary: this.binary,
        outputFormat: this.outputFormat,
        systemPromptPath,
        mcpConfigPath,
      },
      null,
      2,
    )}\n`;

    for (const skill of sortedSkills) {
      files[`${runtimeDir}/skills/${skill.name}/SKILL.md`] = skill.content;
    }

    return files;
  }

  buildCommand(req: HarnessCommandRequest): HarnessCommandSpec {
    const runtimeDir = resolveInSandbox(req.rootDir, this.runtimeDir);
    const systemPromptFile = `${runtimeDir}/system-prompt.md`;
    const mcpConfigFile = `${runtimeDir}/mcp.json`;

    const vars: Record<string, string> = {
      prompt: req.prompt,
      model: req.model ?? "",
      resumeSessionId: req.resumeSessionId ?? "",
      reasoningLevel: req.reasoningLevel ?? "",
      runtimeDir,
      systemPromptFile,
      mcpConfigFile,
    };

    let templateUsedPrompt = false;
    let templateUsedModel = false;
    let templateUsedResume = false;

    const cmd: string[] = [this.binary];
    for (const rawArg of this.argsTemplate) {
      if (rawArg.includes("{{prompt}}")) templateUsedPrompt = true;
      if (rawArg.includes("{{model}}")) templateUsedModel = true;
      if (rawArg.includes("{{resumeSessionId}}")) templateUsedResume = true;

      const rendered = rawArg.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? "");
      cmd.push(rendered);
    }

    if (req.model && req.model.trim().length > 0 && this.modelFlag && !templateUsedModel) {
      cmd.push(this.modelFlag, req.model);
    }

    if (req.resumeSessionId && this.resumeFlag && !templateUsedResume) {
      cmd.push(this.resumeFlag, req.resumeSessionId);
    }

    if (!templateUsedPrompt) {
      if (this.promptFlag) {
        cmd.push(this.promptFlag, req.prompt);
      } else {
        cmd.push(req.prompt);
      }
    }

    const env: Record<string, string> = {
      ...this.staticEnv,
      ...req.authEnv,
      ...withBothSettingNames({
        DEEPFACTORY_RUNTIME_DIR: runtimeDir,
        DEEPFACTORY_SYSTEM_PROMPT_FILE: systemPromptFile,
        DEEPFACTORY_MCP_CONFIG_FILE: mcpConfigFile,
      }),
    };

    return { cmd, env };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    if (this.outputFormat === "plain") {
      const trimmed = line.trim();
      if (!trimmed) return null;
      return {
        kind: "assistant_text",
        text: line.trimEnd(),
      };
    }

    const obj = parseJsonObject(line);
    if (!obj) return null;

    // 1. Direct DeepFactory NormalizedEvent JSON passthrough
    if (typeof obj.kind === "string") {
      switch (obj.kind) {
        case "session_init":
          if (typeof obj.sessionId === "string") {
            return {
              kind: "session_init",
              sessionId: obj.sessionId,
              harnessType: this.type,
              ...(typeof obj.model === "string" ? { model: obj.model } : {}),
            };
          }
          break;
        case "assistant_text":
          if (typeof obj.text === "string") {
            return { kind: "assistant_text", text: obj.text };
          }
          break;
        case "tool_use":
          if (typeof obj.name === "string") {
            return {
              kind: "tool_use",
              callId: typeof obj.callId === "string" ? obj.callId : "custom-tool",
              name: obj.name,
              input: obj.input ?? {},
            };
          }
          break;
        case "tool_result":
          return {
            kind: "tool_result",
            callId: typeof obj.callId === "string" ? obj.callId : "custom-tool",
            output: typeof obj.output === "string" ? obj.output : JSON.stringify(obj.output ?? ""),
            isError: obj.isError === true,
          };
        case "usage":
          if (obj.usage && typeof obj.usage === "object") {
            return {
              kind: "usage",
              usage: extractUsageNumbers(obj.usage as Record<string, unknown>),
            };
          }
          break;
        case "run_completed":
          return {
            kind: "run_completed",
            status:
              obj.status === "failed" ||
              obj.status === "paused_on_gate" ||
              obj.status === "cancelled"
                ? obj.status
                : "succeeded",
            ...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
          };
        case "error":
          return {
            kind: "error",
            code: typeof obj.code === "string" ? obj.code : "CUSTOM_CLI_ERROR",
            message: typeof obj.message === "string" ? obj.message : JSON.stringify(obj),
            fatal: obj.fatal !== false,
          };
      }
    }

    // 2. Generic NDJSON CLI event shapes (type-based)
    const eventType = typeof obj.type === "string" ? obj.type : "";
    if (eventType === "init" || eventType === "session" || eventType === "session_init") {
      const sessionId =
        typeof obj.session_id === "string"
          ? obj.session_id
          : typeof obj.sessionId === "string"
            ? obj.sessionId
            : undefined;
      if (sessionId) {
        return {
          kind: "session_init",
          sessionId,
          harnessType: this.type,
          ...(typeof obj.model === "string" ? { model: obj.model } : {}),
        };
      }
    }

    if (eventType === "text" || eventType === "assistant" || eventType === "message") {
      const text =
        typeof obj.text === "string"
          ? obj.text
          : typeof obj.content === "string"
            ? obj.content
            : undefined;
      if (text !== undefined) {
        return { kind: "assistant_text", text };
      }
    }

    if (eventType === "tool_use" || eventType === "tool_call") {
      return {
        kind: "tool_use",
        callId: typeof obj.callId === "string" ? obj.callId : typeof obj.id === "string" ? obj.id : "custom-tool",
        name: typeof obj.name === "string" ? obj.name : typeof obj.tool === "string" ? obj.tool : "tool",
        input: obj.input ?? obj.args ?? {},
      };
    }

    if (eventType === "tool_result") {
      const rawOutput = obj.output ?? obj.result ?? "";
      return {
        kind: "tool_result",
        callId: typeof obj.callId === "string" ? obj.callId : typeof obj.id === "string" ? obj.id : "custom-tool",
        output: typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput),
        isError: obj.isError === true || obj.is_error === true || obj.status === "error",
      };
    }

    if (eventType === "usage") {
      const u =
        obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : obj;
      return { kind: "usage", usage: extractUsageNumbers(u) };
    }

    if (eventType === "result" || eventType === "done" || eventType === "completed") {
      const isError =
        obj.isError === true || obj.is_error === true || obj.status === "error" || obj.status === "failed";
      const summary =
        typeof obj.summary === "string"
          ? obj.summary
          : typeof obj.result === "string"
            ? obj.result
            : undefined;
      return {
        kind: "run_completed",
        status: isError ? "failed" : "succeeded",
        ...(summary ? { summary } : {}),
      };
    }

    if (eventType === "error") {
      return {
        kind: "error",
        code: typeof obj.code === "string" ? obj.code : "CUSTOM_CLI_ERROR",
        message: typeof obj.message === "string" ? obj.message : JSON.stringify(obj),
        fatal: true,
      };
    }

    return null;
  }
}
