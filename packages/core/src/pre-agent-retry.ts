import type { HarnessAdapter, SandboxHandle } from "@deepagentsdk/factory-protocol";
import { isTransientPiConnectionError } from "./pi-harness.ts";

/** Total attempts for the pre-agent sandbox lifecycle (first try plus two fresh-sandbox retries). */
export const PRE_AGENT_MAX_ATTEMPTS = 3;
/** Base delay before the next fresh-sandbox attempt; exponential with jitter. */
export const PRE_AGENT_RETRY_BASE_DELAY_MS = 250;
export const PRE_AGENT_RETRY_MAX_DELAY_MS = 2_000;
export const PRE_AGENT_RETRY_JITTER = 0.2;

/** Event code for a non-fatal pre-agent lifecycle retry diagnostic. */
export const PRE_AGENT_RETRY_CODE = "PRE_AGENT_RETRY";
/** Classified cause for a pre-activity model connection/refusal failure. */
export const PRE_AGENT_MODEL_CONNECTION_CODE = "AGENT_MODEL_CONNECTION";

export interface PreAgentRetryOptions {
  /** Maximum pre-agent attempts, including the first one (default 3). */
  maxAttempts?: number;
  /** Base backoff delay in ms before a retry (default 250). */
  baseDelayMs?: number;
  /** Maximum backoff delay in ms (default 2000). */
  maxDelayMs?: number;
  /** Fractional jitter applied to each delay, 0 disables it (default 0.2). */
  jitter?: number;
}

export interface ResolvedPreAgentRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitter: number;
}

export interface PreAgentErrorClassification {
  /** Whether a fresh sandbox may succeed. */
  retryable: boolean;
  classification: "transient" | "fatal";
  /** Stable classified cause code (typed provider code when the provider supplies one). */
  code: string;
  /** Redacted, single-line reason suitable for events/logs. */
  reason: string;
  /** Placement/preflight metadata carried by typed provider errors. */
  metadata?: Record<string, unknown>;
  sandboxId?: string;
}

export interface PreAgentClassificationContext {
  /** The harness being staged, used to distinguish an explicit runtimeDir config from placement EACCES. */
  harness?: HarnessAdapter;
  /** Failure code reported by the runner when the error itself doesn't carry one. */
  errorCode?: string;
  /** Whether real agent activity (assistant text, tool calls/results) happened before this error. */
  sawAgentActivity?: boolean;
}

export interface PreAgentDiagnosticsInput {
  attempt: number;
  maxAttempts: number;
  classification: PreAgentErrorClassification;
  handle?: SandboxHandle | null;
  sandboxId?: string;
  harnessType?: string;
  extra?: Record<string, unknown>;
}

type ErrorLike = {
  name?: unknown;
  code?: unknown;
  message?: unknown;
  classification?: unknown;
  temporary?: unknown;
  fatal?: unknown;
  transient?: unknown;
  sandboxId?: unknown;
  metadata?: unknown;
  runtimeDir?: unknown;
  cause?: unknown;
};

function asErrorLike(error: unknown): ErrorLike {
  return typeof error === "object" && error !== null ? (error as ErrorLike) : {};
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) {
    const cause = error.cause !== undefined ? ` ${errorText(error.cause)}` : "";
    return `${error.message}${cause}`;
  }
  if (typeof error === "object" && error !== null) {
    const obj = error as ErrorLike;
    if (typeof obj.message === "string") return obj.message;
  }
  return String(error ?? "unknown error");
}

/** Removes credentials/tokens from diagnostic text and keeps it to one bounded line. */
export function sanitizeDiagnosticText(text: string, maxLength = 1_000): string {
  let out = String(text ?? "")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(
      /\b(password|passwd|secret|token|api[_-]?key)(\s*[=:]\s*)([^\s,;]+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(
      /\bauthorization(\s*[=:]\s*)(?!bearer\s+\[REDACTED\])([^\s,;]+)/gi,
      "authorization$1[REDACTED]",
    )
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > maxLength) out = `${out.slice(0, maxLength - 3)}...`;
  return out;
}

/** Recursively sanitize diagnostic metadata before it is persisted or logged. */
export function sanitizeDiagnosticValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return sanitizeDiagnosticText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeDiagnosticValue(item, seen));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = sanitizeDiagnosticValue(entry, seen);
  }
  return out;
}

export function resolvePreAgentRetryOptions(
  options: PreAgentRetryOptions = {},
): ResolvedPreAgentRetryOptions {
  const maxAttempts =
    typeof options.maxAttempts === "number" && Number.isFinite(options.maxAttempts)
      ? Math.max(1, Math.floor(options.maxAttempts))
      : PRE_AGENT_MAX_ATTEMPTS;
  const baseDelayMs =
    typeof options.baseDelayMs === "number" && Number.isFinite(options.baseDelayMs)
      ? Math.max(0, options.baseDelayMs)
      : PRE_AGENT_RETRY_BASE_DELAY_MS;
  const maxDelayMs =
    typeof options.maxDelayMs === "number" && Number.isFinite(options.maxDelayMs)
      ? Math.max(baseDelayMs, options.maxDelayMs)
      : Math.max(baseDelayMs, PRE_AGENT_RETRY_MAX_DELAY_MS);
  const jitter =
    typeof options.jitter === "number" && Number.isFinite(options.jitter)
      ? Math.min(1, Math.max(0, options.jitter))
      : PRE_AGENT_RETRY_JITTER;
  return { maxAttempts, baseDelayMs, maxDelayMs, jitter };
}

/** Exponential backoff with mild symmetric jitter. `attempt` is the failed attempt number (1-based). */
export function preAgentRetryDelayMs(
  attempt: number,
  options: ResolvedPreAgentRetryOptions,
  random: () => number = Math.random,
): number {
  if (options.baseDelayMs <= 0) return 0;
  const exponential = Math.min(
    options.maxDelayMs,
    options.baseDelayMs * 2 ** Math.max(0, attempt - 1),
  );
  const spread = exponential * options.jitter;
  return Math.max(0, Math.round(exponential - spread + random() * spread * 2));
}

const CLONE_BRANCH_FATAL = /no branch called|remote branch .* not found|branch .* does not exist/i;
const CLONE_COMMIT_FATAL = /doesn't have commit|does not have commit|unknown revision/i;
const REPO_MISSING_FATAL =
  /repository not found|repo not found|does not appear to be a git repository|not a git repository|invalid repository|missing repository|repository .* missing|repository .* does not exist|remote: repository not found/i;
const AUTH_FATAL =
  /authentication failed|invalid username or password|could not read username|permission denied \(publickey\)|host key verification failed|permission to .* denied|access denied|not authorized|bad credentials|invalid (?:token|credentials)|token .*expired|the requested url returned error: (?:401|403)|returned error: (?:401|403)|remote: .*(?:401|403|forbidden)/i;
const CONFIG_FATAL =
  /isn't allowed|is not allowed|unsupported|invalid (?:config|configuration|hook|factory|model|repo)|has no worker called|has no runner called|missing secret|hasn't been given these secrets|requires either 'cloneurl'|hooks aren't allowed|only runs with agents/i;
const TRANSIENT_NETWORK =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|EAGAIN)\b/i;
const TRANSIENT_DETAIL =
  /could not resolve host|temporary failure in name resolution|name or service not known|network is unreachable|failed to connect|connection (?:refused|reset|timed out|closed|aborted)|operation timed out|timed?\s*out|timeout|tls handshake|ssl.*(?:connect|handshake)|handshake timeout|early eof|unexpected disconnect|remote end hung up|rpc failed|index-pack failed|the requested url returned error: (?:5\d\d|429)|sandbox (?:disconnected|unavailable)|seed daemon: command timed out|daemond:.*(?:timed out|timeout|unavailable)|destination path .* already exists|workspace .*not empty|resource temporarily unavailable|sandbox create (?:is )?unresolved|retry the same idempotency key|sandbox create outcome unknown|create_outcome_unknown/i;

function codeFromTypedError(error: ErrorLike): string | undefined {
  return typeof error.code === "string" && error.code.length > 0 ? error.code : undefined;
}

function isComputeSdkSandboxError(error: ErrorLike, code: string | undefined): boolean {
  return (
    error.name === "ComputeSdkSandboxError" ||
    (typeof code === "string" && code.startsWith("computesdk."))
  );
}

function isHarnessStagingError(error: ErrorLike, code: string | undefined): boolean {
  return (
    error.name === "HarnessStagingError" ||
    (code === "HARNESS_RUNTIME_DIR_UNWRITABLE" && error.transient === true)
  );
}

function isSandboxStagingError(error: ErrorLike, code: string | undefined): boolean {
  return error.name === "SandboxStagingError" || code === "SANDBOX_STAGING_PERMISSION_DENIED";
}

function isWorkspaceNotEmptyError(error: ErrorLike, code: string | undefined): boolean {
  return error.name === "WorkspaceNotEmptyError" || code === "WORKSPACE_NOT_EMPTY";
}

/**
 * Classifies a pre-agent lifecycle error as retryable transient placement/network failure or fatal
 * configuration/auth/data failure. Typed provider/staging errors keep their own codes.
 */
export function classifyPreAgentError(
  error: unknown,
  context: PreAgentClassificationContext = {},
): PreAgentErrorClassification {
  const err = asErrorLike(error);
  const rawReason = errorText(error);
  const reason = sanitizeDiagnosticText(rawReason);
  const code = codeFromTypedError(err);
  const errorMetadata =
    typeof err.metadata === "object" && err.metadata !== null
      ? (err.metadata as Record<string, unknown>)
      : undefined;
  const sandboxId = typeof err.sandboxId === "string" ? err.sandboxId : undefined;

  if (isComputeSdkSandboxError(err, code)) {
    const providerClassification =
      err.classification === "fatal" || err.fatal === true
        ? "fatal"
        : err.classification === "temporary" || err.temporary === true
          ? "temporary"
          : err.classification === undefined && err.fatal !== true && err.temporary !== false
            ? "temporary"
            : "fatal";
    return {
      retryable: providerClassification === "temporary",
      classification: providerClassification === "temporary" ? "transient" : "fatal",
      code: code ?? "computesdk.preflight-failed",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  if (isHarnessStagingError(err, code)) {
    // An explicitly configured runtimeDir that cannot be written is a configuration error; the
    // default /run/factory path failing on a non-root placement is retried on a fresh sandbox.
    const explicitConfig = context.harness?.runtimeDirExplicit === true;
    return {
      retryable: !explicitConfig,
      classification: explicitConfig ? "fatal" : "transient",
      code: code ?? "HARNESS_RUNTIME_DIR_UNWRITABLE",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  if (isSandboxStagingError(err, code)) {
    return {
      retryable: true,
      classification: "transient",
      code: code ?? "SANDBOX_STAGING_PERMISSION_DENIED",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  if (isWorkspaceNotEmptyError(err, code)) {
    return {
      retryable: true,
      classification: "transient",
      code: "WORKSPACE_NOT_EMPTY",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  if (err.name === "ModelRouteError" || err.name === "HookStagingError") {
    return {
      retryable: false,
      classification: "fatal",
      code: code ?? (err.name === "ModelRouteError" ? "MODEL_ROUTE_UNAVAILABLE" : "HOOK_STAGING_FAILED"),
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  // Fatal, user/data/configuration failures take precedence over broad network-looking text.
  if (CLONE_BRANCH_FATAL.test(rawReason)) {
    return { retryable: false, classification: "fatal", code: "REPO_BRANCH_NOT_FOUND", reason };
  }
  if (CLONE_COMMIT_FATAL.test(rawReason)) {
    return { retryable: false, classification: "fatal", code: "REPO_COMMIT_NOT_FOUND", reason };
  }
  if (REPO_MISSING_FATAL.test(rawReason)) {
    return { retryable: false, classification: "fatal", code: "REPO_NOT_FOUND", reason };
  }
  if (AUTH_FATAL.test(rawReason)) {
    return { retryable: false, classification: "fatal", code: "REPO_AUTH_FAILED", reason };
  }
  if (CONFIG_FATAL.test(rawReason)) {
    return { retryable: false, classification: "fatal", code: "INVALID_CONFIGURATION", reason };
  }
  if (
    /\bEACCES\b|\bEPERM\b|permission denied|operation not permitted|read-only file system/i.test(
      rawReason,
    )
  ) {
    return { retryable: false, classification: "fatal", code: "PERMISSION_DENIED", reason };
  }

  const failureCode = code ?? context.errorCode;
  const harnessReportedFailure =
    failureCode === "HARNESS_REPORTED_FAILURE" ||
    context.errorCode === "HARNESS_REPORTED_FAILURE" ||
    err.name === "HarnessReportedFailure" ||
    /\bHARNESS_REPORTED_FAILURE\b/.test(rawReason) ||
    /^Agent '[^']+' failed:/i.test(rawReason);
  if (harnessReportedFailure) {
    const transientPreActivity =
      context.sawAgentActivity !== true && isTransientPiConnectionError(rawReason);
    return {
      retryable: transientPreActivity,
      classification: transientPreActivity ? "transient" : "fatal",
      code: transientPreActivity
        ? PRE_AGENT_MODEL_CONNECTION_CODE
        : failureCode === "HARNESS_REPORTED_FAILURE"
          ? failureCode
          : "HARNESS_REPORTED_FAILURE",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  if (TRANSIENT_NETWORK.test(rawReason) || TRANSIENT_DETAIL.test(rawReason)) {
    const cloneLike = /clone|repository|git|remote|fetch|index-pack|rpc failed/i.test(rawReason);
    const workspaceLike = /destination path .* already exists|workspace .*not empty/i.test(rawReason);
    return {
      retryable: true,
      classification: "transient",
      code: workspaceLike
        ? "WORKSPACE_NOT_CLEAN"
        : cloneLike
          ? "REPO_CLONE_TRANSIENT"
          : "SANDBOX_TRANSIENT_ERROR",
      reason,
      ...(errorMetadata ? { metadata: errorMetadata } : {}),
      ...(sandboxId ? { sandboxId } : {}),
    };
  }

  return {
    retryable: false,
    classification: "fatal",
    code: "RUN_EXECUTION_ERROR",
    reason,
    ...(errorMetadata ? { metadata: errorMetadata } : {}),
    ...(sandboxId ? { sandboxId } : {}),
  };
}

/** Classification for a Pi/model connection failure observed before any agent activity. */
export function classifyPreAgentModelConnection(
  message: string | undefined,
  extra: { sandboxId?: string; metadata?: Record<string, unknown> } = {},
): PreAgentErrorClassification {
  return {
    retryable: true,
    classification: "transient",
    code: PRE_AGENT_MODEL_CONNECTION_CODE,
    reason: sanitizeDiagnosticText(message ?? "Agent couldn't reach its model before doing any work."),
    ...(extra.sandboxId ? { sandboxId: extra.sandboxId } : {}),
    ...(extra.metadata ? { metadata: extra.metadata } : {}),
  };
}

/** Stable run errorCode for a classified pre-agent failure, preserving typed error codes. */
export function preAgentRunErrorCode(
  error: unknown,
  classification: PreAgentErrorClassification,
): string {
  const err = asErrorLike(error);
  const code = codeFromTypedError(err);
  if (isComputeSdkSandboxError(err, code) && code) return code;
  if (isHarnessStagingError(err, code) && code) return code;
  if (isSandboxStagingError(err, code) && code) return code;
  if (isWorkspaceNotEmptyError(err, code) && code) return code;
  return classification.code || "RUN_EXECUTION_ERROR";
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Builds safe, redactable placement/failure diagnostics for events, logs and run outputs. */
export function buildPreAgentDiagnostics(input: PreAgentDiagnosticsInput): Record<string, unknown> {
  const { attempt, maxAttempts, classification } = input;
  const handleMetadata = recordValue(input.handle?.metadata);
  const errorMetadata = recordValue(classification.metadata);
  const meta = { ...(handleMetadata ?? {}), ...(errorMetadata ?? {}) };
  const placement = recordValue(meta.placement);

  const diagnostics: Record<string, unknown> = {
    attempt,
    attempts: attempt,
    maxAttempts,
    classification: classification.classification,
    retryable: classification.retryable,
    code: classification.code,
    reason: sanitizeDiagnosticText(classification.reason),
  };
  const sandboxId = classification.sandboxId ?? input.sandboxId ?? input.handle?.sandboxId;
  if (sandboxId) diagnostics.sandboxId = sandboxId;
  if (input.harnessType) diagnostics.harnessType = input.harnessType;

  const pick = (target: string, ...sources: unknown[]) => {
    for (const value of sources) {
      if (value !== undefined && value !== null && value !== "") {
        diagnostics[target] = value;
        return;
      }
    }
  };
  pick("targetRef", meta.targetRef, input.handle?.providerId);
  pick("template", meta.template);
  pick("provider", meta.provider, placement?.provider);
  pick("providerSandboxId", meta.providerSandboxId, placement?.providerSandboxId);
  pick("region", meta.region, placement?.region);
  pick("image", meta.image, placement?.image);
  pick("requestedImage", meta.requestedImage, placement?.requestedImage);
  pick("placement", meta.placement);
  pick("platformStatus", meta.platformStatus, placement?.platformStatus);
  const preflight = recordValue(meta.preflight);
  pick("sandboxUid", meta.sandboxUid, meta.uid, preflight?.sandboxUid, preflight?.uid);
  if (preflight) diagnostics.preflight = preflight;

  if (input.extra) Object.assign(diagnostics, input.extra);
  return sanitizeDiagnosticValue(diagnostics) as Record<string, unknown>;
}
