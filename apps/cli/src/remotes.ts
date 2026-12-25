import { canAsk, confirm } from "./ask.ts";
import { CliError } from "./cli-error.ts";
import type { CliIo } from "./cli.ts";
import { isInRepo, requireOwnRepo, requireRepo, runGit } from "./git.ts";
import { COMMAND, ENV_PREFIX, SETTINGS_NAME } from "./names.ts";
import {
  cleanText,
  connect,
  findServer,
  forgetServer,
  isThisMachine,
  normalizeAddress,
  parseServerAddress,
} from "./servers.ts";
import { isRemoteName, readSuggestions, SUGGESTIONS_FILE } from "./suggestions.ts";

type Flags = Record<string, string | boolean>;
type Scope = "--local" | "--global";

const DEFAULT_KEY = `${SETTINGS_NAME}.remote`;
const urlKey = (name: string) => `${SETTINGS_NAME}.${name}.url`;
/** For a remote that the repo suggested: the last suggested address that someone answered, with a yes or a no. */
const answeredKey = (name: string) => `${SETTINGS_NAME}.${name}.suggested`;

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
  requireRepo("Go to one, or add --global to use it for every repo.");
  return "--local";
}

function readRemotes(): { addresses: Map<string, string>; defaultName: string | undefined } {
  requireOwnRepo();
  const { stdout } = gitConfig(["-z", "--get-regexp", `^${SETTINGS_NAME}\\..+\\.url$`]);
  const addresses = new Map<string, string>();
  for (const entry of stdout.split("\0")) {
    const [key = "", ...value] = entry.split("\n");
    const name = key.slice(SETTINGS_NAME.length + 1, -".url".length);
    if (isRemoteName(name)) addresses.set(name, normalizeAddress(value.join("\n")));
  }
  return { addresses, defaultName: readSetting(DEFAULT_KEY) };
}

function findRemote(name: string): string {
  const { addresses } = readRemotes();
  const address = addresses.get(name);
  if (address) return address;
  if (readSuggestions().addresses.has(name)) {
    throw new CliError(`This repo suggests '${name}', but you haven't added it. To use it, run: ${COMMAND} remote add ${name}`);
  }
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
 * then the one for every repo. With none of them, it offers the one that the repo suggests.
 */
export async function chooseServer(io: CliIo, flags: Flags): Promise<ChosenServer> {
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
  const name =
    defaultName ?? (names.length === 1 ? names[0] : undefined) ?? (names.length === 0 ? await offerSuggestion(io) : undefined);
  if (!name) {
    throw new CliError(
      names.length === 0
        ? `You haven't connected to a server yet. Connect to one: ${COMMAND} remote add local http://localhost:4310`
        : `Which server? You have: ${names.join(", ")}. Add --remote <name>, or choose a default: ${COMMAND} remote use <name>`,
    );
  }
  const remote = await offerChangedSuggestion(io, name, addresses.get(name));
  return { ...(await chooseServer(io, { ...flags, remote })), sameServer: "" };
}

/** Connects to the server that the repo suggests, if the person says yes. */
async function offerSuggestion(io: CliIo): Promise<string | undefined> {
  const { addresses, defaultName, problem } = readSuggestions();
  if (problem) io.stderr(`${problem}\n`);
  if (!defaultName) return undefined;
  if (!canOffer(addresses.get(defaultName)!)) {
    throw new CliError(
      `This repo suggests the server '${defaultName}', ${addresses.get(defaultName)}. Nothing was sent. To use it, run this in a terminal: ${COMMAND} remote add ${defaultName}`,
    );
  }
  await addRemote({ ...io, stdout: io.stderr }, defaultName, undefined, {});
  return defaultName;
}

/** `remote add` is where someone can allow plain http. */
function canOffer(address: string): boolean {
  const url = new URL(address);
  return canAsk() && (url.protocol === "https:" || isThisMachine(url));
}

/**
 * Asks again when the repo no longer suggests the server that someone said yes to. Until they say yes to the
 * new one, it gets nothing and theirs stays. Returns the name of the remote to use.
 */
async function offerChangedSuggestion(io: CliIo, name: string, current: string | undefined): Promise<string> {
  const answered = isInRepo() ? readSetting(answeredKey(name), "--local") : undefined;
  if (!current || !answered) return name;
  const { addresses, defaultName } = readSuggestions();
  const address = defaultName && addresses.get(defaultName);
  if (!address || address === current || address === answered) return name;

  const change = `This repo now suggests another server, '${defaultName}', ${address}. You use '${name}', ${cleanText(current)}.`;
  const howToSwitch = `To switch, run: ${COMMAND} remote add ${defaultName}`;
  if (!canOffer(address)) {
    io.stderr(`${change} Nothing was sent to the new one. ${howToSwitch}\n`);
    return name;
  }
  if (await confirm(`${change} Switch this repo to the new one?`)) {
    requireFreeName(defaultName, address, "--local");
    await saveRemote({ ...io, stdout: io.stderr }, defaultName, address, "--local", {});
    return defaultName;
  }
  gitConfig(["--local", answeredKey(name), address]);
  io.stderr(`Nothing was sent to the new one. ${howToSwitch}\n`);
  return name;
}

const USAGE = `Usage:
  ${COMMAND} remote [--json]                          List your servers
  ${COMMAND} remote add <name> <address> [--global]   Connect to a server
  ${COMMAND} remote add <name>                        Connect to a server that this repo suggests
  ${COMMAND} remote use <name> [--global]             Choose the default
  ${COMMAND} remote login <name>                      Sign in again, or with another key
  ${COMMAND} remote remove <name> [--global] [--forget-key]
`;

export async function runRemoteCommand(io: CliIo, positional: string[], flags: Flags): Promise<number> {
  const [action = "list", name, typedAddress, ...rest] = positional;
  if (action === "list" && !name) return listRemotes(io, Boolean(flags.json));
  if (
    !["add", "use", "login", "remove"].includes(action) ||
    !name ||
    (typedAddress && action !== "add") ||
    rest.length > 0
  ) {
    io.stderr(USAGE);
    return 2;
  }

  if (action === "add") return addRemote(io, name, typedAddress, flags);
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
    showSuggestion(io, addresses);
    return 0;
  }
  const nameWidth = Math.max(...remotes.map(({ name }) => name.length));
  const urlWidth = Math.max(...remotes.map(({ url }) => url.length));
  for (const { name, url, isDefault, isConnected, user, role } of remotes) {
    const account = !isConnected ? "not connected on this machine" : user ? `${user} (${role})` : "no sign-in";
    io.stdout(`${isDefault ? "*" : " "} ${name.padEnd(nameWidth)}  ${url.padEnd(urlWidth)}  ${account}\n`);
  }
  showSuggestion(io, addresses);
  return 0;
}

/** Someone who already has a server isn't asked about the repo's, so the list is where they find out. */
function showSuggestion(io: CliIo, used: Map<string, string>): void {
  const { addresses, defaultName, problem } = readSuggestions();
  if (problem) io.stderr(`${problem}\n`);
  const address = defaultName && addresses.get(defaultName);
  if (!address || [...used.values()].includes(address)) return;
  io.stdout(`\nThis repo suggests '${defaultName}', ${address}. To use it: ${COMMAND} remote add ${defaultName}\n`);
}

/** Without an address, it takes the one that the repo suggests under that name, and asks first. */
async function addRemote(io: CliIo, name: string, typedAddress: string | undefined, flags: Flags): Promise<number> {
  if (!isRemoteName(name)) throw new CliError("A remote's name can have letters, numbers, '-' and '_'.");
  const suggestions = typedAddress ? undefined : readSuggestions();
  const chosen = typedAddress ?? suggestions?.addresses.get(name);
  if (!chosen) {
    throw new CliError(
      suggestions?.problem ??
        `This repo doesn't suggest a server called '${name}' in ${SUGGESTIONS_FILE}. Add its address: ${COMMAND} remote add ${name} <address>`,
    );
  }
  const address = parseServerAddress(chosen, { allowHttp: Boolean(flags["allow-http"]) });
  const scope = getScope(flags);
  requireFreeName(name, address, scope);

  if (suggestions) {
    const place = `This repo suggests the server '${name}', ${address}.${findServer(address) ? "" : " You haven't connected to it on this machine."}`;
    if (!canAsk()) {
      throw new CliError(
        `${place} Nothing was sent. Run this in a terminal, or add the address to say yes: ${COMMAND} remote add ${name} ${address}`,
      );
    }
    if (!(await confirm(`${place} Use it for ${scope === "--global" ? "every repo" : "this repo"}?`))) {
      throw new CliError("Nothing was sent.");
    }
  }

  await saveRemote(io, name, address, scope, flags);
  return 0;
}

const isSuggested = (name: string, address: string) => readSuggestions().addresses.get(name) === address;

/** A remote that came from the repo's suggestion can move to its new one. Any other has to be removed first. */
function requireFreeName(name: string, address: string, scope: Scope): void {
  const current = readSetting(urlKey(name), scope);
  if (!current || normalizeAddress(current) === address) return;
  if (isSuggested(name, address) && readSetting(answeredKey(name), "--local")) return;
  throw new CliError(
    `'${name}' is already ${cleanText(current)}. Choose another name, or first run: ${COMMAND} remote remove ${name}${scope === "--global" ? " --global" : ""}`,
  );
}

/** Connects to an address that someone typed or said yes to, and saves it under that name. */
async function saveRemote(io: CliIo, name: string, address: string, scope: Scope, flags: Flags): Promise<void> {
  const isFromRepo = isSuggested(name, address);
  const isForThisRepo = isFromRepo && readSuggestions().defaultName === name && scope === "--local";
  const result = await connect(address, { needsNewKey: false, keyFromStdin: Boolean(flags["key-stdin"]) });
  gitConfig([scope, urlKey(name), address]);
  if (isFromRepo) gitConfig(["--local", answeredKey(name), address]);
  io.stdout(`${result}\n`);

  // Someone who says yes to the repo's own server means it for this repo, whatever they use elsewhere.
  const current = readSetting(DEFAULT_KEY, isForThisRepo ? "--local" : undefined);
  const isReplaced = isForThisRepo && current !== undefined && readSetting(answeredKey(current), "--local") !== undefined;
  if (current === name || (current && !isReplaced)) return;
  gitConfig([scope, DEFAULT_KEY, name]);
  io.stdout(`'${name}' is the default for ${scope === "--global" ? "every repo" : "this repo"}.\n`);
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
