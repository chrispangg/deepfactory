import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ask, canAsk } from "./ask.ts";
import { CliError } from "./cli-error.ts";
import { APP_NAME, SETTINGS_NAME } from "./names.ts";
import { requestServer } from "./server-request.ts";

/** A server that the person connected to on this machine. A repo can name others, but they get nothing. */
export interface SavedServer {
  user?: string;
  role?: string;
  /** Missing when the server has no sign-in. Other kinds, such as a browser sign-in, may come later. */
  credential?: { kind: "api-key"; key: string };
}

interface ServersFile {
  version: 1;
  /** By full address, so a key never goes to another host, port or path. */
  servers: Record<string, SavedServer>;
}

function getServersPath(): string {
  const base = process.env.XDG_CONFIG_HOME;
  return join(base && isAbsolute(base) ? base : join(homedir(), ".config"), SETTINGS_NAME, "servers.json");
}

function readFile(): ServersFile {
  const path = getServersPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, servers: {} };
    throw new CliError(`Couldn't read ${path}: ${(err as Error).message}`);
  }
  let file: Partial<ServersFile> | null = null;
  try {
    file = JSON.parse(text) as Partial<ServersFile> | null;
  } catch {
    // Reported below. The parser's own message can quote a key.
  }
  if (file?.version !== 1 || typeof file.servers !== "object" || !file.servers) {
    throw new CliError(`${path} can't be read by this version. Update the command, or fix or delete the file.`);
  }
  return file as ServersFile;
}

function writeFile(change: (servers: Record<string, SavedServer>) => void): void {
  const file = readFile();
  change(file.servers);
  const path = getServersPath();
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const draft = `${path}.${process.pid}`;
  writeFileSync(draft, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, path);
}

export function findServer(address: string): SavedServer | undefined {
  const { servers } = readFile();
  return Object.hasOwn(servers, address) ? servers[address] : undefined;
}

export function forgetServer(address: string): void {
  writeFile((servers) => delete servers[address]);
}

export function isThisMachine({ hostname }: URL): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** The one form in which an address is saved and compared. */
export function normalizeAddress(address: string): string {
  return (URL.canParse(address) ? new URL(address).href : address).replace(/\/+$/, "");
}

/** Checks an address that someone typed, and gives it in the one form that's saved. */
export function parseServerAddress(typed: string, { allowHttp = false } = {}): string {
  const isGitSsh = /^[^/\s]+@[^/\s]+:/.test(typed);
  const url = URL.canParse(typed) ? new URL(typed) : undefined;
  if (
    isGitSsh ||
    url?.protocol === "ssh:" ||
    url?.pathname.endsWith(".git") ||
    /^(www\.)?(github\.com|gitlab\.com|bitbucket\.org|dev\.azure\.com)$/.test(url?.hostname ?? "")
  ) {
    throw new CliError(
      "That's where code lives. A remote is a server that runs factories, such as http://localhost:4310.",
    );
  }
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new CliError("The address must start with http:// or https://, such as http://localhost:4310.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CliError("Use only the server's address, without a key, a password or anything after '?' or '#'.");
  }
  if (url.protocol === "http:" && !isThisMachine(url) && !allowHttp) {
    throw new CliError(
      `${url.origin} isn't encrypted, so anyone on the way could read your key. Use https://, or add --allow-http if you trust the network.`,
    );
  }
  return normalizeAddress(typed);
}

async function getJson(url: string, key?: string): Promise<Record<string, unknown> | undefined> {
  const response = await requestServer(url, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(15_000),
  });
  const body: unknown = await response.json().catch(() => undefined);
  return response.ok && typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
}

async function readKey(host: string, fromStdin: boolean): Promise<string> {
  if (!fromStdin && !canAsk()) {
    throw new CliError(`${host} needs a key. Run this in a terminal, or send the key to it with --key-stdin.`);
  }
  const key = fromStdin ? (await Bun.stdin.text()).trim() : await ask(`API key for ${host}: `, { isSecret: true });
  if (!key) throw new CliError("No key was given. Nothing was saved.");
  if (!/^[\x21-\x7e]+$/.test(key)) throw new CliError("A key can't have spaces or special characters. Nothing was saved.");
  return key;
}

export interface ConnectOptions {
  /** Ask for a key even if one is saved. */
  needsNewKey: boolean;
  keyFromStdin: boolean;
}

/**
 * Checks that a server is there, signs in, and saves it. Only call this for an address that the person
 * typed or said yes to. Returns a sentence that says how it went.
 */
export async function connect(address: string, options: ConnectOptions): Promise<string> {
  const { host } = new URL(address);
  let health: Record<string, unknown> | undefined;
  try {
    health = await getJson(`${address}/api/health`);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`Can't reach ${address}. Is the server running?`);
  }
  if (health?.ok !== true || typeof health.authEnabled !== "boolean") {
    throw new CliError(`${address} answered, but it isn't a working ${APP_NAME} server.`);
  }
  const runs = `It runs the '${cleanText(health.factoryName)}' factory.`;
  if (!health.authEnabled) {
    writeFile((servers) => (servers[address] = {}));
    const warning = isThisMachine(new URL(address))
      ? ""
      : "\nWarning: this server has no sign-in. Anyone who can reach it can use it.";
    return `Connected to ${host}. ${runs}${warning}`;
  }

  const signIn = async (key: string) => {
    const me = await getJson(`${address}/api/auth/me`, key);
    return me?.authenticated === true ? { user: cleanText(me.user), role: cleanText(me.role) } : undefined;
  };
  const saved = options.needsNewKey || options.keyFromStdin ? undefined : findServer(address)?.credential?.key;
  let key = saved;
  let account = key ? await signIn(key) : undefined;
  if (!key || !account) {
    key = await readKey(host, options.keyFromStdin);
    account = await signIn(key);
  }
  if (!account) throw new CliError(`${host} didn't accept that key. Nothing was saved.`);

  const server: SavedServer = { ...account, credential: { kind: "api-key", key } };
  writeFile((servers) => (servers[address] = server));
  const limit = account.role === "viewer" ? "\nThis key can look, but not start or answer anything." : "";
  return `Connected to ${host} as ${account.user} (${account.role}). ${runs}${limit}`;
}

/** Text from a server or a repo, without anything that could change what the terminal shows. */
export function cleanText(value: unknown): string {
  return String(value ?? "").replace(/\p{Cc}/gu, "").slice(0, 200);
}
