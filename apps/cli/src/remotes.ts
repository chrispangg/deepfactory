import { canAsk, confirm } from "./ask.ts";
import { CliError } from "./cli-error.ts";
import type { CliIo } from "./cli.ts";
import { isInRepo, runGit } from "./git.ts";
import { COMMAND, ENV_PREFIX, SETTINGS_NAME } from "./names.ts";
import { cleanText, connect, findServer, forgetServer, normalizeAddress, parseServerAddress } from "./servers.ts";

type Flags = Record<string, string | boolean>;
type Scope = "--local" | "--global";

const DEFAULT_KEY = `${SETTINGS_NAME}.remote`;
const urlKey = (name: string) => `${SETTINGS_NAME}.${name}.url`;
const isName = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name);

/**
 * Names and addresses live in Git's own settings. A clone never brings those along, and Git can already
 * choose them by folder.
 */
function gitConfig(args: string[]): { exitCode: number; stdout: string } {
  const { exitCode, stdout, stderr } = runGit(["config", ...args]);
  // 1 means that nothing matched.
  if (exitCode > 1) throw new CliError(`Git couldn't use its settings: ${cleanText(stderr)}`);
  return { exitCode, stdout };
}

function readSetting(key: string, scope?: Scope): string | undefined {
  const { exitCode, stdout } = gitConfig([...(scope ? [scope] : []), "-z", "--get", key]);
  return exitCode === 0 ? stdout.replace(/\0$/, "") : undefined;
}

function getScope(flags: Flags): Scope {
  if (flags.global) return "--global";
  if (!isInRepo()) {
    throw new CliError("This folder isn't a Git repo. Go to one, or add --global to use it for every repo.");
  }
  return "--local";
}

function readRemotes(): { addresses: Map<string, string>; defaultName: string | undefined } {
  const { stdout } = gitConfig(["-z", "--get-regexp", `^${SETTINGS_NAME}\\..+\\.url$`]);
  const addresses = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    const [key = "", ...value] = entry.split("\n");
    const name = key.slice(SETTINGS_NAME.length + 1, -".url".length);
    if (isName(name)) addresses.set(name, normalizeAddress(value.join("\n")));
  }
  return { addresses, defaultName: readSetting(DEFAULT_KEY) };
}

function findRemote(name: string): string {
  const { addresses } = readRemotes();
  const address = addresses.get(name);
  if (address) return address;
  throw new CliError(
    addresses.size > 0
      ? `There's no remote called '${cleanText(name)}'. You have: ${[...addresses.keys()].join(", ")}.`
      : `There's no remote called '${cleanText(name)}'. Add one: ${COMMAND} remote add <name> <address>`,
  );
}

export interface ServerChoice {
  serverUrl: string | undefined;
  serverHeaders: (json?: boolean) => Record<string, string>;
}

/** The server that a command was told to use, if any. A saved key only goes to the address it was saved for. */
export function resolveServer(flags: Flags): ServerChoice {
  let serverUrl: string | undefined;
  let key: string | undefined;
  if (typeof flags.remote === "string") {
    if (flags.server || flags.token) {
      throw new CliError(`Use either --remote, or --server and --token.`);
    }
    serverUrl = findRemote(flags.remote);
    const server = findServer(serverUrl);
    if (!server) {
      throw new CliError(
        `You haven't connected to ${cleanText(serverUrl)} on this machine, so nothing was sent. If '${flags.remote}' should go there, run: ${COMMAND} remote login ${flags.remote}`,
      );
    }
    key = server.credential?.key;
  } else {
    serverUrl = (typeof flags.server === "string" ? flags.server : process.env[`${ENV_PREFIX}SERVER_URL`])
      ?.trim()
      .replace(/\/+$/, "");
    key = (typeof flags.token === "string" ? flags.token : process.env[`${ENV_PREFIX}API_TOKEN`])?.trim();
  }
  return {
    serverUrl,
    serverHeaders: (json = false) => ({
      ...(json ? { "content-type": "application/json" } : {}),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    }),
  };
}

export interface ChosenServer extends ServerChoice {
  serverUrl: string;
  /** The remote's name, or the address for a server without one. */
  name: string;
  isRemote: boolean;
  /** The flag that chooses the same server again. Empty when it's chosen without one. */
  sameServer: string;
}

/**
 * The server for a command that always needs one: the one it was told to use, then this repo's default,
 * then the one for every repo.
 */
export function chooseServer(flags: Flags): ChosenServer {
  const told = resolveServer(flags);
  if (typeof flags.remote === "string") {
    const sameServer = ` --remote ${flags.remote}`;
    return { ...told, serverUrl: told.serverUrl!, name: flags.remote, isRemote: true, sameServer };
  }
  if (told.serverUrl) {
    if (!URL.canParse(told.serverUrl) || !/^https?:/.test(told.serverUrl)) {
      throw new CliError("The server's address must start with http:// or https://.");
    }
    const sameServer = flags.server ? ` --server ${told.serverUrl}` : "";
    return { ...told, serverUrl: told.serverUrl, name: new URL(told.serverUrl).host, isRemote: false, sameServer };
  }
  if (flags.token) throw new CliError("--token also needs --server.");

  const { addresses, defaultName } = readRemotes();
  const names = [...addresses.keys()];
  const name = defaultName ?? (names.length === 1 ? names[0] : undefined);
  if (!name) {
    throw new CliError(
      names.length === 0
        ? `You haven't connected to a server yet. Connect to one: ${COMMAND} remote add local http://localhost:4310`
        : `Which server? You have: ${names.join(", ")}. Add --remote <name>, or choose a default: ${COMMAND} remote use <name>`,
    );
  }
  return { ...chooseServer({ ...flags, remote: name }), sameServer: "" };
}

const USAGE = `Usage:
  ${COMMAND} remote [--json]                          List your servers
  ${COMMAND} remote add <name> <address> [--global]   Connect to a server
  ${COMMAND} remote use <name> [--global]             Choose the default
  ${COMMAND} remote login <name>                      Sign in again, or with another key
  ${COMMAND} remote remove <name> [--global] [--forget-key]
`;

export async function runRemoteCommand(io: CliIo, positional: string[], flags: Flags): Promise<number> {
  const [action = "list", name, typedAddress, ...rest] = positional;
  const needsAddress = action === "add";
  if (action === "list" && !name) return listRemotes(io, Boolean(flags.json));
  if (
    !["add", "use", "login", "remove"].includes(action) ||
    !name ||
    needsAddress !== Boolean(typedAddress) ||
    rest.length > 0
  ) {
    io.stderr(USAGE);
    return 2;
  }

  if (action === "add") return addRemote(io, name, typedAddress!, flags);
  if (action === "login") return logIn(io, name, flags);
  if (action === "remove") return removeRemote(io, name, flags);

  findRemote(name);
  const scope = getScope(flags);
  gitConfig([scope, DEFAULT_KEY, name]);
  const own = scope === "--global" && isInRepo() ? readSetting(DEFAULT_KEY, "--local") : undefined;
  io.stdout(`'${name}' is now the default for ${scope === "--global" ? "every repo" : "this repo"}.\n`);
  if (own && own !== name) io.stdout(`This repo has its own default, '${cleanText(own)}', and still uses it.\n`);
  return 0;
}

function listRemotes(io: CliIo, isJson: boolean): number {
  const { addresses, defaultName } = readRemotes();
  const remotes = [...addresses].map(([name, address]) => {
    const server = findServer(address);
    return {
      name,
      url: cleanText(address),
      isDefault: name === defaultName,
      isConnected: server !== undefined,
      ...(server?.user ? { user: server.user, role: server.role } : {}),
    };
  });
  if (isJson) {
    io.stdout(`${JSON.stringify({ remotes }, null, 2)}\n`);
    return 0;
  }
  if (remotes.length === 0) {
    io.stdout(`No servers yet. Add one: ${COMMAND} remote add local http://localhost:4310\n`);
    return 0;
  }
  const nameWidth = Math.max(...remotes.map(({ name }) => name.length));
  const urlWidth = Math.max(...remotes.map(({ url }) => url.length));
  for (const { name, url, isDefault, isConnected, user, role } of remotes) {
    const account = !isConnected ? "not connected on this machine" : user ? `${user} (${role})` : "no sign-in";
    io.stdout(`${isDefault ? "*" : " "} ${name.padEnd(nameWidth)}  ${url.padEnd(urlWidth)}  ${account}\n`);
  }
  return 0;
}

async function addRemote(io: CliIo, name: string, typedAddress: string, flags: Flags): Promise<number> {
  if (!isName(name)) throw new CliError("A remote's name can have letters, numbers, '-' and '_'.");
  const address = parseServerAddress(typedAddress, { allowHttp: Boolean(flags["allow-http"]) });
  const scope = getScope(flags);
  const current = readSetting(urlKey(name), scope);
  if (current && normalizeAddress(current) !== address) {
    throw new CliError(
      `'${name}' is already ${cleanText(current)}. Choose another name, or first run: ${COMMAND} remote remove ${name}${flags.global ? " --global" : ""}`,
    );
  }

  const result = await connect(address, { needsNewKey: false, keyFromStdin: Boolean(flags["key-stdin"]) });
  gitConfig([scope, urlKey(name), address]);
  io.stdout(`${result}\n`);
  if (!readSetting(DEFAULT_KEY)) {
    gitConfig([scope, DEFAULT_KEY, name]);
    io.stdout(`'${name}' is the default for ${scope === "--global" ? "every repo" : "this repo"}.\n`);
  }
  return 0;
}

async function logIn(io: CliIo, name: string, flags: Flags): Promise<number> {
  const saved = findRemote(name);
  const isKnown = findServer(saved) !== undefined;
  // Nobody typed this address just now, and a downloaded folder can come with Git settings of its own.
  const address = parseServerAddress(saved, { allowHttp: isKnown || Boolean(flags["allow-http"]) });
  if (!isKnown) {
    const place = `'${name}' is ${address}, which you haven't connected to on this machine.`;
    if (!canAsk()) {
      throw new CliError(`${place} Nothing was sent. To connect, run this in a terminal.`);
    }
    if (!(await confirm(`${place} Connect to it?`))) throw new CliError("Nothing was sent.");
  }
  io.stdout(`${await connect(address, { needsNewKey: true, keyFromStdin: Boolean(flags["key-stdin"]) })}\n`);
  return 0;
}

function removeRemote(io: CliIo, name: string, flags: Flags): number {
  const address = findRemote(name);
  const scope = getScope(flags);
  if (readSetting(urlKey(name), scope) === undefined) {
    throw new CliError(
      scope === "--global"
        ? `'${name}' is only set for this repo. Leave out --global.`
        : `'${name}' is set for every repo. To remove it from all of them, add --global.`,
    );
  }
  gitConfig([scope, "--remove-section", `${SETTINGS_NAME}.${name}`]);
  if (readSetting(DEFAULT_KEY, scope) === name) gitConfig([scope, "--unset", DEFAULT_KEY]);
  io.stdout(`Removed '${name}'.\n`);

  if (flags["forget-key"]) {
    forgetServer(address);
    io.stdout(`Deleted what was saved for ${cleanText(address)}. Other repos that use it have to log in again.\n`);
  } else if (findServer(address)?.credential) {
    io.stdout(`Your key for ${cleanText(address)} is still saved for your other repos. --forget-key deletes it too.\n`);
  }
  return 0;
}
