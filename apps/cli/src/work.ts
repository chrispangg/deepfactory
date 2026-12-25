import type { CliIo } from "./cli.ts";
import { CliError } from "./cli-error.ts";
import { type Context, findWork, list, watch } from "./find-work.ts";
import { COMMAND } from "./names.ts";
import { chooseServer } from "./remotes.ts";
import { send } from "./send.ts";
import { createServerApi, RefusedError } from "./server-api.ts";
import { cleanText } from "./servers.ts";

type Flags = Record<string, string | boolean>;

const SERVER_FLAGS = ["remote", "server", "token", "json", "env-file"];
const COMMANDS: Record<string, { usage: string; flags: string[]; run: (context: Context, argument?: string) => Promise<number> }> = {
  send: {
    usage: 'send "<what to do>" [--branch <name>] [--no-pr] [--pushed-only] [--detach] [--wait]',
    flags: ["branch", "no-pr", "pushed-only", "detach", "wait"],
    run: send,
  },
  follow: { usage: "follow [id] [--wait]", flags: ["wait"], run: followWork },
  list: { usage: "list [--all] [--limit <n>]", flags: ["all", "limit"], run: list },
  open: { usage: "open [id]", flags: [], run: open },
};
const VALUE_FLAGS = ["branch", "limit"];

/** Commands that work on a server and nowhere else. */
export const WORK_COMMANDS = new Set(Object.keys(COMMANDS));

export async function runWorkCommand(io: CliIo, command: string, positional: string[], flags: Flags): Promise<number> {
  const { usage, flags: ownFlags, run } = COMMANDS[command]!;
  const fullUsage = `Usage: ${COMMAND} ${usage} [--remote <name>] [--json]`;
  // A flag with a typo could otherwise open a pull request that nobody wanted.
  const unknown = Object.keys(flags).find((flag) => ![...ownFlags, ...SERVER_FLAGS].includes(flag));
  if (unknown) throw new CliError(`'${COMMAND} ${command}' has no --${cleanText(unknown)}.\n${fullUsage}`);
  const empty = VALUE_FLAGS.find((flag) => flags[flag] === true || flags[flag] === "");
  if (empty) throw new CliError(`--${empty} needs a value.`);
  if (command === "send" && positional.length > 1) {
    throw new CliError(`Put what to do in quotes: ${COMMAND} send "fix the login page"`);
  }
  const maxArguments = command === "list" ? 0 : 1;
  if (positional.length > maxArguments || (command === "send" && !positional[0]?.trim())) throw new CliError(fullUsage);

  const server = chooseServer(flags);
  return run({ io, api: createServerApi(server), server, flags }, positional[0]);
}

async function followWork(context: Context, id?: string): Promise<number> {
  const found = await findWork(context, "follow", id);
  try {
    return await watch(context, found);
  } catch (err) {
    if (err instanceof RefusedError && err.status === 404) {
      throw new CliError(`There's no ${found} on ${context.api.name}.`);
    }
    throw err;
  }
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
