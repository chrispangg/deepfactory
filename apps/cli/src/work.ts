import { approve, reply, revise, stop } from "./answer.ts";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import { didYouMeanSuffix } from "./did-you-mean.ts";
import { type Context, findWork, isWorkId, list, orNotFound, watch } from "./find-work.ts";
import { COMMAND } from "./names.ts";
import { chooseServer } from "./remotes.ts";
import { send } from "./send.ts";
import { createServerApi } from "./server-api.ts";
import { cleanText } from "./servers.ts";

type Flags = Record<string, string | boolean>;

interface WorkCommand {
  usage: string;
  flags: string[];
  /** The text comes first and has to be there. The ID never has to. */
  takes: Array<"text" | "id">;
  run: (context: Context, ...values: string[]) => Promise<number>;
}

const SERVER_FLAGS = [
  "remote",
  "server",
  "token",
  "json",
  "format",
  "jq",
  "exit-codes",
  "env-file",
  "idempotency-key",
  "yes",
];
const COMMANDS: Record<string, WorkCommand> = {
  send: {
    usage: 'send "<what to do>" [--branch <name>] [--no-pr] [--pushed-only] [--detach] [--wait]',
    flags: ["branch", "no-pr", "pushed-only", "detach", "wait"],
    takes: ["text"],
    run: send,
  },
  follow: { usage: "follow [id] [--wait]", flags: ["wait"], takes: ["id"], run: followWork },
  approve: { usage: 'approve [id] [--stage <name>] [--note "<text>"]', flags: ["note", "stage"], takes: ["id"], run: approve },
  revise: { usage: 'revise "<what to change>" [id] [--stage <name>]', flags: ["stage"], takes: ["text", "id"], run: revise },
  reply: { usage: 'reply "<message>" [id] [--stage <name>]', flags: ["stage"], takes: ["text", "id"], run: reply },
  stop: { usage: "stop [id]", flags: [], takes: ["id"], run: stop },
  list: { usage: "list [--all] [--limit <n>]", flags: ["all", "limit"], takes: [], run: list },
  open: { usage: "open [id]", flags: [], takes: ["id"], run: open },
};
const VALUE_FLAGS = ["branch", "limit", "note", "stage"];

/** Commands that work on a server and nowhere else. */
export const WORK_COMMANDS = new Set(Object.keys(COMMANDS));

export async function runWorkCommand(
  io: CliIo,
  command: string,
  positional: string[],
  flags: Flags,
  _repeated: Record<string, string[]>,
  exitMode: ExitMode,
): Promise<number> {
  const { usage, flags: ownFlags, takes, run } = COMMANDS[command]!;
  const fullUsage = `Usage: ${COMMAND} ${usage} [--remote <name>] [--json]`;
  const allowed = [...ownFlags, ...SERVER_FLAGS];
  // A flag with a typo could otherwise open a pull request that nobody wanted.
  const unknown = Object.keys(flags).find((flag) => !allowed.includes(flag));
  if (unknown) {
    const candidates = allowed.map((flag) => `--${flag}`);
    throw new CliError(
      `'${COMMAND} ${command}' has no --${cleanText(unknown)}.${didYouMeanSuffix(`--${unknown}`, candidates)}\n${fullUsage}`,
      2,
      "bad_input",
    );
  }
  const empty = [...VALUE_FLAGS, ...SERVER_FLAGS.filter((flag) => !["json", "jq", "env-file", "yes"].includes(flag))].find(
    (flag) => flags[flag] === true || flags[flag] === "",
  );
  if (empty) throw new CliError(`--${empty} needs a value.`, 2, "bad_input");

  const [text, id] = positional;
  if (takes[0] === "text") {
    const isSplit = positional.length > takes.length || (id !== undefined && !isWorkId(id));
    if (isSplit) throw new CliError(`Put the text in quotes.\n${fullUsage}`, 2, "bad_input");
    // An ID on its own is someone who forgot the text.
    if (!text?.trim() || (takes.includes("id") && isWorkId(text))) {
      throw new CliError(fullUsage, 2, "bad_input");
    }
  }
  if (positional.length > takes.length) throw new CliError(fullUsage, 2, "bad_input");

  const server = await chooseServer(io, flags);
  return run(
    { io, api: createServerApi(server), server, flags, exitMode },
    ...positional,
  );
}

async function followWork(context: Context, id?: string): Promise<number> {
  const found = await findWork(context, "follow", id);
  return orNotFound(context, found, watch(context, found));
}

async function open(context: Context, id?: string): Promise<number> {
  const url = context.api.getChatUrl(await findWork(context, "open", id));
  context.io.stdout(`${url}\n`);
  try {
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", url], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  } catch {
    // Without a browser, the link is enough.
  }
  return 0;
}
