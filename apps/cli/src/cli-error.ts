export type FailureKind =
  | "bad_input"
  | "auth"
  | "not_found"
  | "conflict"
  | "timeout"
  | "unavailable"
  | "rate_limited"
  | "approval_required"
  | "work_failed"
  | "unexpected";

export type ExitMode = "legacy" | "agent";

export const AGENT_EXIT_CODES: Record<FailureKind, number> = {
  bad_input: 1,
  auth: 2,
  not_found: 3,
  conflict: 4,
  timeout: 5,
  unavailable: 6,
  rate_limited: 7,
  approval_required: 8,
  work_failed: 9,
  unexpected: 1,
};

export const FAILURE_CODES: Record<FailureKind, string> = {
  bad_input: "BAD_INPUT",
  auth: "AUTH",
  not_found: "NOT_FOUND",
  conflict: "CONFLICT",
  timeout: "TIMEOUT",
  unavailable: "UNAVAILABLE",
  rate_limited: "RATE_LIMITED",
  approval_required: "APPROVAL_REQUIRED",
  work_failed: "WORK_FAILED",
  unexpected: "UNEXPECTED",
};

export interface CliErrorOptions {
  /** A concrete next command or action to show after the message. */
  nextCommand?: string;
  /** Machine-readable code, such as a server's `code` field. */
  code?: string;
}

/** Ends the command with a message for the person who ran it. */
export class CliError extends Error {
  override readonly name = "CliError";
  readonly kind: FailureKind;
  readonly nextCommand?: string;
  readonly code?: string;

  constructor(
    message: string,
    /** 2 means that the command couldn't start, so nothing was sent or changed. */
    readonly exitCode = 2,
    kind: FailureKind = "bad_input",
    options: CliErrorOptions = {},
  ) {
    super(message);
    this.kind = kind;
    this.nextCommand = options.nextCommand;
    this.code = options.code;
  }
}

export function isFailureKind(value: unknown): value is FailureKind {
  return typeof value === "string" && Object.hasOwn(AGENT_EXIT_CODES, value);
}

export function parseExitMode(raw: string | undefined | boolean): ExitMode | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "agent") return "agent";
  if (normalized === "legacy") return "legacy";
  return undefined;
}

/** Agent mode is opt-in by flag or env; `--exit-codes` wins over the env. */
export function resolveExitMode(
  flagValue: string | boolean | undefined,
  env: Record<string, string | undefined> = process.env,
): ExitMode {
  if (flagValue !== undefined) {
    if (typeof flagValue !== "string") {
      throw new CliError("--exit-codes needs a value: legacy or agent.", 1, "bad_input");
    }
    const parsed = parseExitMode(flagValue);
    if (!parsed) {
      throw new CliError("--exit-codes must be 'legacy' or 'agent'.", 1, "bad_input");
    }
    return parsed;
  }
  const fromEnv = env.DEEPFACTORY_EXIT_CODES?.trim().toLowerCase();
  if (fromEnv && fromEnv !== "legacy" && fromEnv !== "agent") {
    throw new CliError("DEEPFACTORY_EXIT_CODES must be 'legacy' or 'agent'.", 1, "bad_input");
  }
  return fromEnv === "agent" ? "agent" : "legacy";
}

export function exitCodeFor(kind: FailureKind, legacyCode: number, mode: ExitMode): number {
  return mode === "agent" ? AGENT_EXIT_CODES[kind] : legacyCode;
}

export function classifyHttpStatus(status: number): FailureKind {
  if (status === 408) return "timeout";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "unavailable";
  if (status >= 400) return "bad_input";
  return "unexpected";
}

export function classifyFetchError(err: unknown): FailureKind {
  if (isFailureKind((err as { kind?: unknown } | null)?.kind)) {
    return (err as { kind: FailureKind }).kind;
  }
  const name = (err as { name?: unknown } | null)?.name;
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /\b(?:timed?\s*out|timeout|ETIMEDOUT|aborted)\b/i.test(message)
  ) {
    return "timeout";
  }
  return "unavailable";
}

/** Adds a next action unless the message already names one. */
export function withNextMessage(message: string, nextCommand?: string): string {
  if (!nextCommand) return message;
  return `${message.replace(/[.\s]+$/, "")}. Next: ${nextCommand}`;
}
