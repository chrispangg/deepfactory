import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FactoryRecord, RunRepoSpec, TaskPrRef, TaskRecord } from "@deepagentsdk/factory-protocol";
import type { CliIo } from "./cli.ts";
import { CliError, type ExitMode } from "./cli-error.ts";
import { COMMAND } from "./names.ts";
import { isJsonOutput, warnDeprecation } from "./output.ts";
import { chooseServer, type ChosenServer } from "./remotes.ts";
import { ambiguousFailureHint, idempotencyKeyForCreate } from "./safety.ts";
import {
  createServerApi,
  RefusedError,
  requestRemoteServer,
  requestRemoteServerBytes,
  type RawServerBytesResponse,
  type RawServerResponse,
  type RequestOptions,
  type ServerApi,
  type ServerTarget,
} from "./server-api.ts";
import { cleanText } from "./servers.ts";

export type Flags = Record<string, string | boolean>;
export type Repeated = Record<string, string[]>;

export interface RemoteContext {
  io: CliIo;
  flags: Flags;
  repeated: Repeated;
  exitMode: ExitMode;
  rawArgs: string[];
  server: ChosenServer;
  api: ServerApi;
  factories?: FactoryRecord[];
}

export interface FactoryListEntry {
  factory: FactoryRecord;
  activeRunsCount?: number;
  activeBlueprintRunsCount?: number;
  openGatesCount?: number;
}

export async function createRemoteContext(
  io: CliIo,
  flags: Flags,
  repeated: Repeated,
  exitMode: ExitMode,
  rawArgs: string[],
): Promise<RemoteContext> {
  const server = await chooseServer(io, flags);
  return {
    io,
    flags,
    repeated,
    exitMode,
    rawArgs,
    server,
    api: createServerApi(server),
  };
}

export function targetOf(ctx: RemoteContext): ServerTarget {
  return {
    serverUrl: ctx.server.serverUrl,
    serverHeaders: ctx.server.serverHeaders,
    name: ctx.server.name,
    isRemote: ctx.server.isRemote,
  };
}

export async function request<T>(
  ctx: RemoteContext,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  return requestRemoteServer(targetOf(ctx), path, { legacyExitCode: 1, ...options }).then((response) => {
    if (response.json !== undefined) return response.json as T;
    if (!response.text.trim()) return undefined as T;
    return response.json as T;
  });
}

export function requestRaw(
  ctx: RemoteContext,
  path: string,
  options: RequestOptions = {},
): Promise<RawServerResponse> {
  return requestRemoteServer(targetOf(ctx), path, { legacyExitCode: 1, ...options });
}

export function requestBytes(
  ctx: RemoteContext,
  path: string,
  options: RequestOptions = {},
): Promise<RawServerBytesResponse> {
  return requestRemoteServerBytes(targetOf(ctx), path, { legacyExitCode: 1, ...options });
}

export function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

export function flagStringRequired(flags: Flags, name: string): string {
  const value = flags[name];
  if (value === true || value === "") {
    throw new CliError(`--${name} needs a value.`, 1, "bad_input");
  }
  if (typeof value !== "string") {
    throw new CliError(`--${name} is required.`, 1, "bad_input");
  }
  return value;
}

export function valuesFor(
  flags: Flags,
  repeated: Repeated,
  name: string,
): string[] {
  const list = repeated[name];
  if (list && list.length > 0) return list;
  const single = flags[name];
  return typeof single === "string" ? [single] : [];
}

export function csvValues(flags: Flags, name: string): string[] | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (raw === true || raw === "") {
    throw new CliError(`--${name} needs a value.`, 1, "bad_input");
  }
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 ? parts : undefined;
}

export function parseIntegerFlag(
  flags: Flags,
  name: string,
  opts: { min?: number } = {},
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  if (raw === true || raw === "") {
    throw new CliError(`--${name} needs a number.`, 1, "bad_input");
  }
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
    throw new CliError(`--${name} needs a whole number.`, 1, "bad_input");
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || (opts.min !== undefined && value < opts.min)) {
    throw new CliError(
      opts.min === 0 ? `--${name} needs a whole number 0 or higher.` : `--${name} needs a whole number.`,
      1,
      "bad_input",
    );
  }
  return value;
}

export function rejectBooleanValue(flags: Flags, name: string): void {
  const value = flags[name];
  if (value !== undefined && value !== true) {
    throw new CliError(
      `--${name} is a boolean flag and takes no value.`,
      1,
      "bad_input",
    );
  }
}

export async function readTextFileOrStdin(path: string, label: string): Promise<string> {
  if (path === "-") return await Bun.stdin.text();
  try {
    return readFileSync(resolve(path), "utf8");
  } catch (err) {
    throw new CliError(
      `Couldn't read ${label} '${cleanText(path)}': ${(err as Error).message}`,
      1,
      "bad_input",
    );
  }
}

export async function readBytesFileOrStdin(
  path: string,
  label: string,
): Promise<Uint8Array> {
  if (path === "-") {
    return new Uint8Array(await new Response(Bun.stdin).arrayBuffer());
  }
  try {
    return new Uint8Array(readFileSync(resolve(path)));
  } catch (err) {
    throw new CliError(
      `Couldn't read ${label} '${cleanText(path)}': ${(err as Error).message}`,
      1,
      "bad_input",
    );
  }
}

export async function textFromFlagOrFile(
  flags: Flags,
  textFlag: string,
  fileFlag: string,
): Promise<string | undefined> {
  const textRaw = flags[textFlag];
  const fileRaw = flags[fileFlag];
  if (textRaw === true || textRaw === "") {
    throw new CliError(`--${textFlag} needs a value.`, 1, "bad_input");
  }
  if (fileRaw === true || fileRaw === "") {
    throw new CliError(`--${fileFlag} needs a file path or - for stdin.`, 1, "bad_input");
  }
  if (typeof textRaw === "string" && typeof fileRaw === "string") {
    throw new CliError(`Use either --${textFlag} or --${fileFlag}, not both.`, 1, "bad_input");
  }
  if (typeof fileRaw === "string") return readTextFileOrStdin(fileRaw, `--${fileFlag}`);
  if (typeof textRaw === "string") return textRaw;
  return undefined;
}

/** Parses an `owner/name`, `forge:owner/name`, URL or local path into a RunRepoSpec. */
export function parseRepoSpec(raw: string): RunRepoSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new CliError("--repo needs a repository specification.", 1, "bad_input");
  const forgeMatch = trimmed.match(/^(github|gitlab|azure-devops):(.+)$/);
  if (forgeMatch) {
    const codeForge = forgeMatch[1] as "github" | "gitlab" | "azure-devops";
    const rest = forgeMatch[2]!.trim();
    const ownerRepo = rest.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
    if (ownerRepo) return { codeForge, owner: ownerRepo[1]!, name: ownerRepo[2]! };
    if (/^(?:https?|file):\/\//.test(rest)) {
      return { codeForge, cloneUrl: rest };
    }
    if (rest.startsWith("/") || rest.startsWith(".") || rest.startsWith("~") || rest.includes("\\")) {
      return { codeForge, cloneUrl: resolve(rest) };
    }
    throw new CliError(
      `--repo '${cleanText(trimmed)}' should be <forge>:owner/name, a URL, or a local path.`,
      1,
      "bad_input",
    );
  }
  const ownerRepo = trimmed.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
  if (ownerRepo && !trimmed.startsWith(".") && !trimmed.startsWith("~")) {
    return { codeForge: "github", owner: ownerRepo[1]!, name: ownerRepo[2]! };
  }
  if (/^https?:\/\//.test(trimmed) || trimmed.startsWith("file://")) {
    return { cloneUrl: trimmed };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith(".") || trimmed.startsWith("~") || trimmed.includes("\\")) {
    return { cloneUrl: resolve(trimmed) };
  }
  throw new CliError(
    `--repo '${cleanText(trimmed)}' should be owner/name, forge:owner/name, a URL, or a local path.`,
    1,
    "bad_input",
  );
}

export function repoKey(spec: RunRepoSpec): string {
  if (spec.cloneUrl) return `url:${spec.cloneUrl}`;
  return `${spec.codeForge ?? "github"}:${spec.owner ?? ""}/${spec.name ?? ""}`;
}

export async function listAccessibleFactories(
  ctx: RemoteContext,
): Promise<FactoryListEntry[]> {
  if (ctx.factories) {
    return ctx.factories.map((factory) => ({ factory }));
  }
  const entries: FactoryListEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);
    const data = await request<{ factories?: FactoryListEntry[]; nextCursor?: string }>(
      ctx,
      `/api/v1/factories?${qs.toString()}`,
      { nextCommand: `${COMMAND} factory list` },
    );
    entries.push(...(data.factories ?? []));
    cursor = data.nextCursor;
    if (!cursor) break;
  }
  ctx.factories = entries.map((entry) => entry.factory);
  return entries;
}

export function factoryReferenceFromFlags(ctx: RemoteContext, explicit?: string): string | undefined {
  if (explicit !== undefined && explicit.trim() !== "") return explicit.trim();
  const fromFlag = ctx.flags.factory;
  if (typeof fromFlag === "string" && fromFlag.trim() !== "") return fromFlag.trim();
  const fromEnv = process.env.DEEPFACTORY_FACTORY?.trim();
  return fromEnv || undefined;
}

export async function resolveFactory(
  ctx: RemoteContext,
  explicitRef?: string,
): Promise<{ factory: FactoryRecord; entry?: FactoryListEntry }> {
  const selector = factoryReferenceFromFlags(ctx, explicitRef);
  const entries = await listAccessibleFactories(ctx);
  const factories = entries.map((entry) => entry.factory);
  if (selector) {
    const byId = entries.find((entry) => entry.factory.id === selector);
    if (byId) return { factory: byId.factory, entry: byId };
    const byName = entries.filter((entry) => entry.factory.name === selector);
    if (byName.length === 1) return { factory: byName[0]!.factory, entry: byName[0] };
    if (byName.length > 1) {
      throw new CliError(
        `Factory name '${cleanText(selector)}' matches multiple factories: ${byName
          .map((entry) => `${entry.factory.id} (${entry.factory.name})`)
          .join(", ")}. Pass an ID with --factory <id>.`,
        1,
        "bad_input",
        { nextCommand: `${COMMAND} factory list` },
      );
    }
    // A name/id missing from the accessible list may be out of scope (server 403) or a
    // directly addressable factory whose page wasn't returned; let the server decide.
    try {
      const detail = await request<{ factory: FactoryRecord }>(
        ctx,
        `/api/v1/factories/${encodeURIComponent(selector)}`,
        { nextCommand: `${COMMAND} factory list` },
      );
      if (detail.factory) return { factory: detail.factory };
    } catch (err) {
      if (err instanceof RefusedError && err.status !== 404) throw err;
      if (!(err instanceof RefusedError)) throw err;
    }
    const accessible = factories.length
      ? factories.map((factory) => `${factory.id} (${factory.name})`).join(", ")
      : "none";
    throw new CliError(
      `Factory '${cleanText(selector)}' not found. Accessible factories: ${accessible}.`,
      1,
      "not_found",
      { nextCommand: `${COMMAND} factory list` },
    );
  }
  if (entries.length === 1) return { factory: entries[0]!.factory, entry: entries[0] };
  if (entries.length === 0) {
    throw new CliError(
      `No factories are accessible with this key. Create one: ${COMMAND} factory create --name <name>`,
      1,
      "not_found",
      { nextCommand: `${COMMAND} factory list` },
    );
  }
  throw new CliError(
    `Multiple factories are accessible: ${entries
      .map((entry) => `${entry.factory.id} (${entry.factory.name})`)
      .join(", ")}. Choose one with --factory <id|name> or set DEEPFACTORY_FACTORY.`,
    1,
    "bad_input",
    { nextCommand: `${COMMAND} factory list` },
  );
}

export function shellQuote(token: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(token)) return token;
  return JSON.stringify(token);
}

/** Rebuilds a retryable command, dropping secrets and optionally certain flags. */
export function retryCommandFrom(
  rawArgs: string[],
  options: {
    drop?: string[];
    replaceExpectedVersion?: number;
  } = {},
): string {
  const drop = new Set(options.drop ?? []);
  const redactFlags = new Set([
    "content",
    "description",
    "prompt",
    "goal",
    "instructions",
    "notes",
    "summary",
    "note",
  ]);
  const tokens: string[] = [];
  const args = rawArgs[0] === COMMAND ? rawArgs.slice(1) : rawArgs;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      tokens.push(...args.slice(i));
      break;
    }
    if (!token.startsWith("--")) {
      tokens.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (name === "token" || name === "idempotency-key") {
      if (eq === -1 && i + 1 < args.length && !args[i + 1]!.startsWith("--")) i++;
      continue;
    }
    if (drop.has(name) || (options.replaceExpectedVersion !== undefined && name === "expected-version")) {
      if (eq === -1 && i + 1 < args.length && !args[i + 1]!.startsWith("--")) i++;
      continue;
    }
    if (redactFlags.has(name)) {
      if (eq === -1 && i + 1 < args.length && !args[i + 1]!.startsWith("--")) i++;
      tokens.push(`--${name}=<redacted>`);
      continue;
    }
    tokens.push(token);
  }
  if (options.replaceExpectedVersion !== undefined) {
    tokens.push("--expected-version", String(options.replaceExpectedVersion));
  }
  return [COMMAND, ...tokens].map(shellQuote).join(" ");
}

export interface IdempotentMutationOptions {
  path: string;
  body: unknown;
  method?: string;
  checkCommand: string;
  nextCommand?: string;
  headers?: Record<string, string>;
  /** A safe retry command that doesn't echo sensitive values (e.g. Library content). */
  retryCommand?: string;
}

export async function mutateWithIdempotency<T>(
  ctx: RemoteContext,
  options: IdempotentMutationOptions,
): Promise<{ result: T; key: string }> {
  const { key } = idempotencyKeyForCreate(ctx.flags);
  try {
    const result = await request<T>(ctx, options.path, {
      method: options.method ?? "POST",
      body: options.body,
      idempotencyKey: key,
      headers: options.headers,
      nextCommand: options.nextCommand ?? options.checkCommand,
    });
    return { result, key };
  } catch (err) {
    if (err instanceof CliError && (err.kind === "unavailable" || err.kind === "timeout")) {
      const retryCommand = options.retryCommand ?? retryCommandFrom(ctx.rawArgs);
      throw new CliError(
        ambiguousFailureHint(err.message, {
          checkCommand: options.checkCommand,
          retryCommand,
          idempotencyKey: key,
        }),
        err.exitCode,
        err.kind,
        { nextCommand: options.checkCommand, ...(err.code ? { code: err.code } : {}) },
      );
    }
    throw err;
  }
}

export function nextCommandsPayload<T extends Record<string, unknown>>(
  result: T,
  nextCommands: string[],
): T & { nextCommands: string[] } {
  return { ...result, nextCommands };
}

export function printNextCommands(io: { stdout: (text: string) => void }, commands: string[]): void {
  for (const command of commands) io.stdout(`Next: ${command}\n`);
}

export function withJson(flags: Flags): boolean {
  return isJsonOutput(flags);
}

export function warnLegacyAlias(
  ctx: Pick<RemoteContext, "io" | "flags">,
  deprecated: string,
  replacement: string,
): void {
  warnDeprecation(ctx.io, ctx.flags, {
    deprecated,
    replacement,
    removeIn: "next major",
  });
}

export function taskPrRefFromFlags(
  flags: Flags,
  url: string,
): TaskPrRef {
  const ref: TaskPrRef = { url };
  const number = parseIntegerFlag(flags, "number", { min: 1 });
  if (number !== undefined) ref.number = number;
  const repo = flagString(flags, "repo");
  if (repo) ref.repo = repo;
  const title = flagString(flags, "title");
  if (title) ref.title = title;
  const state = flagString(flags, "state");
  if (state) {
    if (!["open", "draft", "merged", "closed"].includes(state)) {
      throw new CliError("--state must be one of: open, draft, merged, closed.", 1, "bad_input");
    }
    ref.state = state as TaskPrRef["state"];
  }
  return ref;
}

export function summarizeTaskRow(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    taskKey: task.taskKey,
    title: task.title,
    status: task.status,
    priority: task.priority,
    ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
    linkedRunIds: task.linkedRunIds,
    prRefs: task.prRefs,
    updatedAt: task.updatedAt,
  };
}
