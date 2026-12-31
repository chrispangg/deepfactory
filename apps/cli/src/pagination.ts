import { CliError } from "./cli-error.ts";
import { emitNotice, isJsonOutput } from "./output.ts";

type Flags = Record<string, string | boolean>;

export interface CursorFlags {
  limit?: number;
  cursor?: string;
}

export function parseCursorFlags(flags: Flags, defaultLimit = 50, maxLimit = 200): CursorFlags {
  let limit: number | undefined;
  if (flags.limit !== undefined) {
    if (typeof flags.limit !== "string" || !/^\d+$/.test(flags.limit.trim())) {
      throw new CliError("--limit needs a whole number above 0.", 1, "bad_input");
    }
    const parsed = Number(flags.limit);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new CliError("--limit needs a whole number above 0.", 1, "bad_input");
    }
    limit = Math.min(parsed, maxLimit);
  } else {
    limit = defaultLimit;
  }
  let cursor: string | undefined;
  if (flags.cursor !== undefined) {
    if (typeof flags.cursor !== "string" || !flags.cursor.trim()) {
      throw new CliError("--cursor needs a value.", 1, "bad_input");
    }
    cursor = flags.cursor.trim();
  }
  return { ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}) };
}

/** Emits the documented truncation notice on stderr, leaving stdout pure JSON/text. */
export function emitMoreResultsNotice(
  io: { stderr: (text: string) => void },
  flags: Flags,
  nextCursor: string | undefined,
  commandHint: string,
): void {
  if (!nextCursor) return;
  if (isJsonOutput(flags)) {
    emitNotice(io, { notice: "more_results", nextCursor });
    return;
  }
  io.stderr(`More: ${commandHint} --cursor ${nextCursor}\n`);
}
