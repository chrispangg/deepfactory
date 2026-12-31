import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { API_CATALOG, catalogSearchNames, findApiOperation, type ApiOperation } from "./api-catalog.ts";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import { didYouMeanSuffix } from "./did-you-mean.ts";
import { COMMAND } from "./names.ts";
import { isJsonOutput, writeJson } from "./output.ts";
import { chooseServer } from "./remotes.ts";
import { ambiguousFailureHint, idempotencyHeaders, idempotencyKeyForCreate } from "./safety.ts";
import {
  requestRemoteServer,
  UnavailableError,
  type RequestOptions,
} from "./server-api.ts";
import { cleanText } from "./servers.ts";

type Flags = Record<string, string | boolean | string[]>;

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function repeatedValues(flags: Flags, repeated: Record<string, string[]> | undefined, name: string): string[] {
  const values = [...(repeated?.[name] ?? [])];
  const single = flagString(flags, name);
  if (single !== undefined && !values.includes(single)) values.push(single);
  return values;
}

function parseKeyValue(raw: string, flagName: string): [string, string] {
  const index = raw.indexOf("=");
  if (index <= 0) {
    throw new CliError(`--${flagName} needs a value like key=value.`, 1, "bad_input");
  }
  const key = raw.slice(0, index).trim();
  const value = raw.slice(index + 1);
  if (!key) throw new CliError(`--${flagName} needs a non-empty key.`, 1, "bad_input");
  return [key, value];
}

async function readBodyFlag(raw: string): Promise<string> {
  let text: string;
  if (raw.startsWith("@")) {
    const path = raw.slice(1);
    if (!path) throw new CliError("--body @<file> needs a file path.", 1, "bad_input");
    try {
      text = readFileSync(resolve(path), "utf8");
    } catch (err) {
      throw new CliError(
        `Couldn't read --body file '${cleanText(path)}': ${(err as Error).message}`,
        1,
        "bad_input",
      );
    }
  } else if (raw === "-") {
    text = await Bun.stdin.text();
  } else {
    text = raw;
  }
  if (!text.trim()) throw new CliError("--body must contain JSON.", 1, "bad_input");
  try {
    JSON.parse(text);
  } catch {
    throw new CliError("--body isn't valid JSON.", 1, "bad_input");
  }
  return text;
}

function appendQuery(path: string, queries: string[]): string {
  if (queries.length === 0) return path;
  const parsed = new URL(path, "http://deepfactory.local");
  for (const raw of queries) {
    const [key, value] = parseKeyValue(raw, "query");
    parsed.searchParams.append(key, value);
  }
  return `${parsed.pathname}${parsed.search}`;
}

export function printApiInfo(
  io: CliIo,
  flags: Flags,
  positional: string[],
  exitMode: ExitMode,
): number {
  const query = positional[1];
  const json = isJsonOutput(flags);
  if (!query) {
    if (json) {
      writeJson(io, API_CATALOG);
      return 0;
    }
    for (const entry of API_CATALOG) {
      io.stdout(`${entry.operation.padEnd(34)} ${entry.method.padEnd(6)} ${entry.path}  ${entry.summary}\n`);
    }
    io.stdout("\nUse 'deepfactory api info <operation>' for details, or '--format json' for the full catalog.\n");
    return 0;
  }
  const operation = findApiOperation(query);
  if (!operation) {
    throw new CliError(
      `Unknown API operation '${cleanText(query)}'.${didYouMeanSuffix(query, catalogSearchNames())}\nRun '${COMMAND} api info' to list operations.`,
      1,
      "bad_input",
    );
  }
  if (json) {
    writeJson(io, operation);
    return 0;
  }
  printOperationText(io, operation);
  return 0;
}

function printOperationText(io: CliIo, entry: ApiOperation): void {
  io.stdout(`${entry.operation}: ${entry.method} ${entry.path}\n${entry.summary}\n`);
  io.stdout(`Auth: ${entry.auth}\n`);
  if (entry.query) {
    io.stdout("Query:\n");
    for (const [key, description] of Object.entries(entry.query)) {
      io.stdout(`  ${key}: ${description}\n`);
    }
  }
  if (entry.body) {
    io.stdout("Body:\n");
    for (const [key, description] of Object.entries(entry.body)) {
      io.stdout(`  ${key}: ${description}\n`);
    }
  }
  if (entry.aliases?.length) io.stdout(`Aliases: ${entry.aliases.join(", ")}\n`);
  if (entry.next?.length) io.stdout(`Next:\n${entry.next.map((hint) => `  ${hint}\n`).join("")}`);
  io.stdout(
    `Call: ${COMMAND} api ${entry.method} ${entry.path.replace(/:([A-Za-z0-9_]+)/g, "<$1>")} [--body '<json>'] [--format json]\n`,
  );
}

export async function runApiCommand(
  io: CliIo,
  positional: string[],
  flags: Flags,
  repeated: Record<string, string[]>,
  exitMode: ExitMode,
): Promise<number> {
  if (positional[0] === "info") {
    return printApiInfo(io, flags, positional, exitMode);
  }
  const [rawMethod, rawPath, ...extra] = positional;
  if (!rawMethod || !rawPath || extra.length > 0) {
    throw new CliError(
      `Usage: ${COMMAND} api <METHOD> <path> [--body <json|@file|->] [--query k=v]... [--header k=v]... [--idempotency-key <key>] [--remote <name>|--server <url> --token <key>] [--format text|json] [--jq <expr>]\n       ${COMMAND} api info [operation]`,
      1,
      "bad_input",
    );
  }
  const method = rawMethod.toUpperCase();
  if (!METHODS.has(method)) {
    throw new CliError(`Unsupported HTTP method '${cleanText(rawMethod)}'. Use GET, POST, PUT, PATCH, DELETE, or HEAD.`, 1, "bad_input");
  }
  if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
    throw new CliError("The API path must start with '/' and stay on the chosen server (for example /api/v1/runs).", 1, "bad_input");
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new CliError("The API path contains control characters.", 1, "bad_input");
  }

  if (flags.query === true || flags.query === "") {
    throw new CliError("--query needs a value like key=value.", 1, "bad_input");
  }
  if (flags.header === true || flags.header === "") {
    throw new CliError("--header needs a value like key=value.", 1, "bad_input");
  }
  const queryValues = repeatedValues(flags, repeated, "query");
  const ifNotExistsRaw = flags["if-not-exists"];
  if (ifNotExistsRaw !== undefined) {
    const enabled = ifNotExistsRaw === true || ifNotExistsRaw === "true";
    if (ifNotExistsRaw !== false && ifNotExistsRaw !== "false" && !enabled) {
      throw new CliError("--if-not-exists is a boolean flag and takes no value.", 1, "bad_input");
    }
    if (enabled) {
      if (method !== "POST" && method !== "PUT") {
        throw new CliError("--if-not-exists only applies to POST or PUT requests.", 1, "bad_input");
      }
      queryValues.push("ifNotExists=true");
    }
  }
  const fullPath = appendQuery(rawPath, queryValues);

  const headers: Record<string, string> = {};
  for (const rawHeader of repeatedValues(flags, repeated, "header")) {
    const [key, value] = parseKeyValue(rawHeader, "header");
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower)) {
      throw new CliError(`--header can't set '${cleanText(key)}'.`, 1, "bad_input");
    }
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new CliError("--header values can't contain line breaks.", 1, "bad_input");
    }
    headers[key] = value;
  }

  const bodyFlag = typeof flags.body === "string" ? flags.body : undefined;
  if (flags.body === true || flags.body === "") {
    throw new CliError("--body needs a value (JSON, @file, or -).", 1, "bad_input");
  }
  if (method === "GET" || method === "HEAD") {
    if (bodyFlag !== undefined) {
      throw new CliError(`--body isn't allowed with ${method} requests.`, 1, "bad_input");
    }
  }
  const rawBody = bodyFlag !== undefined ? await readBodyFlag(bodyFlag) : undefined;

  // Flags that affect the request but not the HTTP auth/redirect behavior.
  const providedKey =
    typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"].trim() : undefined;
  if (providedKey && (providedKey.length > 255 || /[\u0000-\u001f\u007f]/.test(providedKey))) {
    throw new CliError("Idempotency keys must be 1-255 printable characters.", 1, "bad_input");
  }
  let idempotencyKey: string | undefined = providedKey || process.env.DEEPFACTORY_IDEMPOTENCY_KEY?.trim();
  if (MUTATING.has(method) && !idempotencyKey) {
    idempotencyKey = idempotencyKeyForCreate(flags).key;
  }
  const requestOptions: RequestOptions = {
    method,
    ...(rawBody !== undefined ? { rawBody } : {}),
    headers: { ...headers, ...idempotencyHeaders(idempotencyKey) },
    legacyExitCode: 1,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };

  const serverFlags: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value === "string" || typeof value === "boolean") serverFlags[key] = value;
  }
  const server = await chooseServer(io, serverFlags);
  let response;
  try {
    response = await requestRemoteServer(
      {
        serverUrl: server.serverUrl,
        serverHeaders: server.serverHeaders,
        name: server.name,
        isRemote: server.isRemote,
      },
      fullPath,
      requestOptions,
    );
  } catch (err) {
    if (MUTATING.has(method) && err instanceof UnavailableError) {
      const checkCommand =
        method === "GET" || method === "HEAD"
          ? `${COMMAND} api GET /api/v1/runs`
          : `${COMMAND} api ${method} ${rawPath}`;
      const message = ambiguousFailureHint(err.message, {
        checkCommand,
        retryCommand: `${COMMAND} api ${method} ${rawPath}`,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      throw new CliError(
        message,
        1,
        err.kind,
        idempotencyKey ? { nextCommand: `${COMMAND} api GET /api/v1/runs` } : {},
      );
    }
    throw err;
  }

  if (response.json !== undefined) {
    writeJson(io, response.json);
  } else if (response.text.length > 0) {
    io.stdout(response.text.endsWith("\n") ? response.text : `${response.text}\n`);
  }
  return 0;
}
