import {
  type HarnessAdapter,
  type HarnessCommandRequest,
  type HarnessCommandSpec,
  type HarnessStageContext,
  type NormalizedEvent,
  resolveInSandbox,
} from "@deepagentsdk/factory-protocol";

export interface MockHarnessOptions {
  /** Base path for staged files inside the sandbox. */
  runtimeDir?: string;
  /** Optional canned assistant response text (defaults to echoing prompt + resumed state). */
  responseText?: string;
  /** Optional simulated failure exit code (defaults to 0). */
  exitCode?: number;
}

/**
 * Deterministic, zero-API-key HarnessAdapter that emits NormalizedEvent NDJSON using standard POSIX `sh`.
 * Works inside any Linux container or local process sandbox for fast CI and Blueprint/Gate verification.
 */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export class MockHarnessAdapter implements HarnessAdapter {
  readonly type = "mock";
  readonly callsNoModel = true;
  readonly sessionStatePaths: string[];

  readonly runtimeDir: string;
  readonly runtimeDirExplicit: boolean;
  private readonly options: MockHarnessOptions;
  private readonly responseText?: string;
  private readonly exitCode: number;

  constructor(options: MockHarnessOptions = {}) {
    this.options = { ...options };
    this.runtimeDir = (options.runtimeDir ?? "/run/factory/mock").replace(/\/+$/, "");
    this.runtimeDirExplicit = options.runtimeDir !== undefined;
    this.sessionStatePaths = [`${this.runtimeDir}/session.json`];
    this.responseText = options.responseText;
    this.exitCode = options.exitCode ?? 0;
  }

  withRuntimeDir(runtimeDir: string): MockHarnessAdapter {
    const normalized = runtimeDir.replace(/\/+$/, "");
    const clone = Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      options: { ...this.options, runtimeDir: normalized },
      runtimeDir: normalized,
      runtimeDirExplicit: true,
    }) as MockHarnessAdapter;
    (clone as { sessionStatePaths: string[] }).sessionStatePaths = [`${normalized}/session.json`];
    return clone;
  }

  buildStagedFiles(ctx: HarnessStageContext): Record<string, string> {
    const runtimeDir = resolveInSandbox(ctx.rootDir, this.runtimeDir);
    const files: Record<string, string> = {};
    const sortedSkills = [...ctx.skills].sort((a, b) => a.name.localeCompare(b.name));
    files[`${runtimeDir}/system-prompt.md`] = `${ctx.systemPrompt.trim()}\n`;
    files[`${runtimeDir}/config.json`] = `${JSON.stringify(
      {
        skills: sortedSkills.map((s) => s.name),
        mcpServers: Object.keys(ctx.mcpServers).sort(),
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
    const sessionId = req.resumeSessionId ?? "mock-session-1";
    const summary =
      this.responseText ??
      (req.resumeSessionId
        ? `[mock resumed ${sessionId}] Completed: ${req.prompt}`
        : `[mock] Completed: ${req.prompt}`);

    const events: NormalizedEvent[] = [
      {
        kind: "session_init",
        sessionId,
        harnessType: this.type,
      },
      {
        kind: "tool_use",
        callId: "mock-call-1",
        name: "workspace_check",
        input: { resumed: Boolean(req.resumeSessionId) },
      },
      {
        kind: "tool_result",
        callId: "mock-call-1",
        output: "workspace ok",
        isError: false,
      },
      {
        kind: "assistant_text",
        text: summary,
      },
      {
        kind: "usage",
        usage: { inputTokens: 100, outputTokens: 40, cachedInputTokens: req.resumeSessionId ? 80 : 0 },
      },
      {
        kind: "run_completed",
        status: this.exitCode === 0 ? "succeeded" : "failed",
        summary,
      },
    ];

    const payload = events.map((e) => JSON.stringify(e)).join("\n");
    const sessionFile = `${runtimeDir}/session.json`;
    const sessionState = JSON.stringify({ sessionId, lastPrompt: req.prompt });

    // Images that don't run as root can't always write here, and the mock works without this file.
    const saveSession = `(mkdir -p ${shellQuote(runtimeDir)} && printf '%s\\n' ${shellQuote(sessionState)} > ${shellQuote(sessionFile)}) 2>/dev/null`;
    const script = [
      `{ ${saveSession} || true; }`,
      `printf '%s\\n' ${shellQuote(payload)}`,
      `exit ${this.exitCode}`,
    ].join(" && ");

    return {
      cmd: ["sh", "-c", script],
      env: { ...req.authEnv },
    };
  }

  parseOutputLine(line: string): NormalizedEvent | null {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as NormalizedEvent;
      return typeof parsed.kind === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
}
