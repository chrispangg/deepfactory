import { CliError, FAILURE_CODES, type ExitMode } from "./cli-error.ts";

type Flags = Record<string, string | boolean | string[]>;

/** Global flags shared by every command that talks to a server or formats output. */
export const GLOBAL_OUTPUT_VALUE_FLAGS = [
  "format",
  "jq",
  "exit-codes",
  "idempotency-key",
] as const;

export function isJsonOutput(flags: Flags): boolean {
  return flags.json === true || flags.format === "json";
}

/**
 * Normalizes `--json` / `--format text|json` / `--jq`.
 * `--format` wins when both `--json` and `--format text` are given.
 */
export function normalizeOutputFlags(flags: Record<string, string | boolean>): void {
  const format = flags.format;
  if (format === true || format === "") {
    throw new CliError("--format needs a value: text or json.", 1, "bad_input");
  }
  if (typeof format === "string" && format !== "text" && format !== "json") {
    throw new CliError("--format must be 'text' or 'json'.", 1, "bad_input");
  }
  if (flags.jq === true || flags.jq === "") {
    throw new CliError("--jq needs a filter expression.", 1, "bad_input");
  }
  if (typeof flags.jq === "string") {
    if (flags.format === "text") {
      throw new CliError("--jq only works with JSON output; remove --format text.", 1, "bad_input");
    }
    flags.format = "json";
    flags.json = true;
    return;
  }
  if (flags.format === "json") flags.json = true;
  if (flags.format === "text") delete flags.json;
}

export function writeJson(io: { stdout: (text: string) => void }, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

export function writeJsonLine(io: { stdout: (text: string) => void }, value: unknown): void {
  io.stdout(`${JSON.stringify(value)}\n`);
}

export interface DeprecationNotice {
  deprecated: string;
  replacement: string;
  removeIn: string;
}

export function warnDeprecation(
  io: { stderr: (text: string) => void },
  flags: Flags,
  notice: DeprecationNotice,
): void {
  if (isJsonOutput(flags)) {
    io.stderr(`${JSON.stringify(notice)}\n`);
    return;
  }
  io.stderr(
    `Warning: ${notice.deprecated} is deprecated. Use ${notice.replacement} instead (removed in ${notice.removeIn}).\n`,
  );
}

/** Writes a machine-readable notice to stderr so stdout stays pure JSON. */
export function emitNotice(io: { stderr: (text: string) => void }, value: Record<string, unknown>): void {
  io.stderr(`${JSON.stringify(value)}\n`);
}

export function secretValuesFrom(
  flags: Record<string, string | boolean | string[]>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const values: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length >= 4) values.push(value.trim());
  };
  add(flags.token);
  add(env.DEEPFACTORY_API_TOKEN);
  return [...new Set(values)];
}

/** Removes API keys/tokens from text that is about to reach a terminal or a log. */
export function redactSecrets(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("***");
  }
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 ***");
  out = out.replace(/([?&](?:token|api_key|key)=)[^&\s]+/gi, "$1***");
  return out;
}

export interface ErrorOutputOptions {
  mode: ExitMode;
  exitCode: number;
  secrets?: string[];
}

/** Writes a command error to stderr only, keeping stdout free of errors. */
export function writeCliError(
  io: { stderr: (text: string) => void },
  flags: Flags,
  err: unknown,
  options: ErrorOutputOptions,
): void {
  const error = err instanceof Error ? err : new Error(String(err));
  const isCli = err instanceof CliError;
  const kind = isCli ? err.kind : "unexpected";
  const code = (isCli && err.code) || FAILURE_CODES[kind];
  const nextCommand = isCli ? err.nextCommand : undefined;
  let message = redactSecrets(error.message, options.secrets);
  if (
    (code === "INVALID_PATH" || code === "FORBIDDEN_SECRET_PATH") &&
    !/Allowed Library paths/i.test(message)
  ) {
    message += " Allowed Library paths: MEMORY.md, preferences.md, docs/*, plans/*, internal/*, media/*.";
  }
  if (isJsonOutput(flags)) {
    io.stderr(
      `${JSON.stringify({
        error: message,
        code,
        exitCode: options.exitCode,
        ...(nextCommand ? { nextCommand } : {}),
      })}\n`,
    );
    return;
  }
  const next = nextCommand && !message.includes(nextCommand) ? `\nNext: ${nextCommand}` : "";
  io.stderr(`${message}${next}\n`);
}
