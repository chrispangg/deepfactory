import type {
  HarnessAdapter,
  InlineSubagentRecord,
  InlineSubagentStatus,
} from "@deepagentsdk/factory-protocol";

/** Defaults for in-sandbox (shared-workspace) subagents. */
export const DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT = 10;
export const DEFAULT_INLINE_SUBAGENT_MAX_PER_RUN = 24;
export const DEFAULT_INLINE_SUBAGENT_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_INLINE_SUBAGENT_MAX_SUMMARY_CHARS = 4_000;

export interface InlineSubagentsConfig {
  /** Set to false to refuse new in-sandbox subagents (the MCP tool remains listed and returns an error). */
  enabled?: boolean;
  /**
   * Maximum inline subagents working at the same time in one parent run. Defaults to 10.
   * Concurrent inline subagents share one working tree, so parallel ones must edit disjoint
   * files or be read-only unless the operator lowers the limit.
   */
  maxConcurrentPerRun?: number;
  /** Maximum inline subagents a parent run may start over its lifetime. Defaults to 24. */
  maxPerRun?: number;
  /** Wall-clock limit for one inline subagent process. Defaults to 10 minutes. */
  timeoutMs?: number;
  /** Maximum characters of a subagent's summary kept in its record and returned to the parent. */
  maxSummaryChars?: number;
}

export interface ResolvedInlineSubagentsConfig {
  enabled: boolean;
  maxConcurrentPerRun: number;
  maxPerRun: number;
  timeoutMs: number;
  maxSummaryChars: number;
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

export function resolveInlineSubagentsConfig(
  config: InlineSubagentsConfig | undefined,
): ResolvedInlineSubagentsConfig {
  return {
    enabled: config?.enabled !== false,
    maxConcurrentPerRun: positiveInt(
      config?.maxConcurrentPerRun,
      DEFAULT_INLINE_SUBAGENT_MAX_CONCURRENT,
    ),
    maxPerRun: positiveInt(config?.maxPerRun, DEFAULT_INLINE_SUBAGENT_MAX_PER_RUN),
    timeoutMs: positiveInt(config?.timeoutMs, DEFAULT_INLINE_SUBAGENT_TIMEOUT_MS),
    maxSummaryChars: positiveInt(
      config?.maxSummaryChars,
      DEFAULT_INLINE_SUBAGENT_MAX_SUMMARY_CHARS,
    ),
  };
}

export function deriveInlineSubagentTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? prompt.trim();
  return firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 69)}...`;
}

/** Keeps a subagent's result compact in both the tool reply and the parent run's outputs. */
export function compressInlineSubagentSummary(
  text: string | undefined,
  maxChars: number,
): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  const suffix = "\n...[subagent summary truncated]";
  const keep = Math.max(0, maxChars - suffix.length);
  return `${trimmed.slice(0, keep)}${suffix}`;
}

/** Reads the inline subagent records persisted in a run's `outputs` JSON. */
export function readInlineSubagentRecords(outputs: unknown): InlineSubagentRecord[] {
  if (!outputs || typeof outputs !== "object") return [];
  const raw = (outputs as Record<string, unknown>).inlineSubagents;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is InlineSubagentRecord => {
    if (!item || typeof item !== "object") return false;
    const record = item as Partial<InlineSubagentRecord>;
    return (
      typeof record.id === "string" &&
      typeof record.parentRunId === "string" &&
      typeof record.prompt === "string" &&
      typeof record.status === "string"
    );
  });
}

const TERMINAL_SUBAGENT_STATUSES = new Set<InlineSubagentStatus>([
  "succeeded",
  "failed",
  "cancelled",
]);

export function isTerminalInlineSubagent(status: InlineSubagentStatus): boolean {
  return TERMINAL_SUBAGENT_STATUSES.has(status);
}

/**
 * Gives a subagent its own staged runtime directory. Built-in adapters implement
 * `withRuntimeDir`; a stateless adapter may safely share its behavior, while an adapter that
 * owns staged/session paths without `withRuntimeDir` is refused instead of clobbering the parent.
 */
export function isolateSubagentHarness(
  harness: HarnessAdapter,
  runtimeDir: string,
): HarnessAdapter {
  const normalized = runtimeDir.replace(/\/+$/, "");
  if (typeof harness.withRuntimeDir === "function") {
    return harness.withRuntimeDir(normalized);
  }
  const hasRuntimeState =
    harness.runtimeDir !== undefined || harness.sessionStatePaths.length > 0;
  if (hasRuntimeState) {
    throw new Error(
      `Agent '${harness.type}' can't run an in-sandbox subagent because it doesn't implement withRuntimeDir(), so its staged runtime/session files can't be isolated from the parent. Use spawn_child_run for a separate sandbox, or add withRuntimeDir() to the adapter.`,
    );
  }
  // Stateless adapter: clone with runtimeDir set for adapters that consult it, without mutating the parent.
  return Object.assign(Object.create(Object.getPrototypeOf(harness) as object), harness, {
    runtimeDir: normalized,
    runtimeDirExplicit: true,
    sessionStatePaths: [],
  }) as HarnessAdapter;
}

export function inlineSubagentRuntimeDir(parentRuntimeDir: string, subagentId: string): string {
  return `${parentRuntimeDir.replace(/\/+$/, "")}/subagents/${subagentId}`;
}

export function buildInlineSubagentSystemPrompt(params: {
  parentRunId: string;
  subagentId: string;
  basePrompt: string;
  workspaceContext?: string;
}): string {
  const base = params.basePrompt.trim() || "You are a focused software engineering subagent.";
  const workspaceContext = params.workspaceContext?.trim();
  return [
    base,
    ...(workspaceContext ? ["", workspaceContext] : []),
    "",
    "# In-Sandbox Subagent (DeepFactory)",
    `You are running as inline subagent \`${params.subagentId}\` inside parent Cloud Agent Run \`${params.parentRunId}\`.`,
    "You share the parent's sandbox, working directory, git repository and environment. Files you create or edit are immediately visible in the parent's workspace; there is no copy-back or apply step.",
    "",
    "Rules:",
    "- Work only on the task you were given. Do not reset, checkout, stash, clean, rebase or delete the parent's files or uncommitted changes.",
    "- Other subagents may be running concurrently in this same working tree (up to 10 by default). Edit only files that are disjoint from other agents' work, or stay read-only; never rewrite a shared file another agent may be editing.",
    "- Do not create branches, push, open pull requests, or commit unless your task explicitly asks; leave your edits in the working tree.",
    "- Run relevant checks if useful, then finish with a concise summary of what you changed and what you found.",
    "- You don't have the parent's `deepfactory-agents` MCP bridge, so you can't start further subagents or child runs.",
  ].join("\n");
}

/** The compact shape returned to parent agents by MCP tools. */
export function presentInlineSubagent(record: InlineSubagentRecord): Record<string, unknown> {
  return {
    id: record.id,
    parentRunId: record.parentRunId,
    mode: "inline",
    title: record.title ?? null,
    prompt: record.prompt,
    workerName: record.workerName,
    harnessType: record.harnessType,
    model: record.model ?? null,
    reasoningLevel: record.reasoningLevel ?? null,
    status: record.status,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt ?? null,
    durationMs: record.durationMs ?? null,
    harnessSessionId: record.harnessSessionId ?? null,
    summary: record.summary ?? null,
    result: record.summary ?? null,
    errorCode: record.errorCode ?? null,
    errorMessage: record.errorMessage ?? null,
    usage: record.usage ?? null,
  };
}
