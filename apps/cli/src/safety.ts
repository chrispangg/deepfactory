import { randomUUID } from "node:crypto";
import { canAsk, confirm } from "./ask.ts";
import { CliError } from "./cli-error.ts";
import type { CliIo } from "./cli.ts";

type Flags = Record<string, string | boolean | string[]>;

/** Reads `--idempotency-key` or `DEEPFACTORY_IDEMPOTENCY_KEY`; never invents one. */
export function providedIdempotencyKey(
  flags: Flags,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw =
    typeof flags["idempotency-key"] === "string"
      ? flags["idempotency-key"]
      : env.DEEPFACTORY_IDEMPOTENCY_KEY;
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 255 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new CliError(
      "Idempotency keys must be 1-255 printable characters.",
      1,
      "bad_input",
    );
  }
  return trimmed;
}

/** Creates reuse a supplied key or generate one so an ambiguous failure can name it. */
export function idempotencyKeyForCreate(
  flags: Flags,
  env: Record<string, string | undefined> = process.env,
): { key: string; generated: boolean } {
  const provided = providedIdempotencyKey(flags, env);
  if (provided) return { key: provided, generated: false };
  return { key: `cli-${randomUUID()}`, generated: true };
}

export function idempotencyHeaders(key: string | undefined): Record<string, string> {
  return key ? { "Idempotency-Key": key } : {};
}

/** A hint for a failure after which the server may already have applied the mutation. */
export function ambiguousFailureHint(
  message: string,
  options: { checkCommand: string; retryCommand?: string; idempotencyKey?: string },
): string {
  const parts = [`${message} It may have started. Check with: ${options.checkCommand}`];
  if (options.retryCommand && options.idempotencyKey) {
    const separator = options.retryCommand.includes("--idempotency-key")
      ? ""
      : ` --idempotency-key ${options.idempotencyKey}`;
    parts.push(`Re-run with the same key: ${options.retryCommand}${separator}`);
  } else if (options.idempotencyKey) {
    parts.push(`Reuse this key if you retry: --idempotency-key ${options.idempotencyKey}`);
  }
  return parts.join(" ");
}

export interface DestructiveOptions {
  /** What the command is about to do, e.g. "delete task DF-1". */
  action: string;
  io?: CliIo;
}

/**
 * Destructive commands require `--yes` when stdin isn't a terminal.
 * Piped input (even "y") is never treated as consent, and nothing is read from stdin.
 */
export async function requireConfirmation(
  flags: Record<string, string | boolean>,
  options: DestructiveOptions,
): Promise<void> {
  if (flags.yes === true) return;
  if (!canAsk()) {
    throw new CliError(
      `Refusing to ${options.action} without --yes. Ask the user before re-running with --yes.`,
      1,
      "bad_input",
    );
  }
  if (!(await confirm(`This will ${options.action}. Continue?`))) {
    throw new CliError("Nothing was changed.", 1, "bad_input");
  }
}
