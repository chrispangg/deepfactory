import type { ChatApi } from "@deepagentsdk/factory-web/chat/chat-source";
import {
  CliError,
  classifyFetchError,
  classifyHttpStatus,
  type FailureKind,
} from "./cli-error.ts";
import { APP_NAME, COMMAND } from "./names.ts";
import type { ChosenServer } from "./remotes.ts";
import { RedirectError, requestServer } from "./server-request.ts";
import { cleanText } from "./servers.ts";

/** The server didn't answer, or is starting up. The same request may work later. */
export class UnavailableError extends CliError {
  constructor(
    message: string,
    kind: "unavailable" | "timeout" = "unavailable",
    options: { exitCode?: number; nextCommand?: string } = {},
  ) {
    super(message, options.exitCode ?? 2, kind, {
      ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
    });
  }
}

/** The server said no. */
export class RefusedError extends CliError {
  constructor(
    message: string,
    readonly status: number,
    /** Everything the server sent with it. */
    readonly reply: Record<string, unknown> = {},
    kind: FailureKind = classifyHttpStatus(status),
    options: { code?: string; nextCommand?: string; exitCode?: number } = {},
  ) {
    super(message, options.exitCode ?? 2, kind, {
      ...(options.code ? { code: options.code } : {}),
      ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
    });
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

export interface RequestOptions {
  /** Sends a JSON request body (POST unless `method` says otherwise). */
  body?: unknown;
  /** Sends a raw body, for `deepfactory api`. */
  rawBody?: string;
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  idempotencyKey?: string;
  /** A concrete next command/action for errors (e.g. list command after 404). */
  nextCommand?: string;
  /** Legacy exit code for failures; existing commands keep 2, agent/task keep 1. */
  legacyExitCode?: number;
}

export interface RawServerResponse {
  status: number;
  headers: Headers;
  text: string;
  json?: unknown;
}

export interface RawServerBytesResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

export interface ServerTarget {
  serverUrl: string;
  serverHeaders: (json?: boolean) => Record<string, string>;
  name: string;
  isRemote: boolean;
}

export interface ServerApi extends ChatApi {
  readonly name: string;
  request: <T>(path: string, options?: RequestOptions) => Promise<T>;
  openStream: (path: string, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  /** Stops with a clear message if the server is too old for what a command needs. */
  requireFeatures: (...features: string[]) => Promise<void>;
  getChatUrl: (id: string) => string;
}

function parseReply(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function conflictHint(reply: Record<string, unknown>): string {
  const currentVersion =
    typeof reply.currentVersion === "number" ? reply.currentVersion : undefined;
  const embedded =
    (reply.task && typeof reply.task === "object"
      ? (reply.task as Record<string, unknown>).version
      : undefined) ??
    (reply.document && typeof reply.document === "object"
      ? (reply.document as Record<string, unknown>).version
      : undefined) ??
    (reply.factory && typeof reply.factory === "object"
      ? (reply.factory as Record<string, unknown>).version
      : undefined);
  const version = currentVersion ?? (typeof embedded === "number" ? embedded : undefined);
  if (version !== undefined) {
    return ` Current version: ${version}. Re-read the resource and retry with --expected-version ${version}, or force only after checking the current state.`;
  }
  return " Re-read the current resource and retry with the latest ID/version.";
}

function errorForResponse(
  response: Response,
  reply: Record<string, unknown>,
  target: ServerTarget,
  path: string,
  options: RequestOptions,
): CliError {
  const status = response.status;
  const kind = classifyHttpStatus(status);
  const legacyExitCode = options.legacyExitCode ?? 2;
  const serverError =
    typeof reply.error === "string" && reply.error.trim() ? cleanText(reply.error) : undefined;
  const serverCode = typeof reply.code === "string" ? reply.code : undefined;
  const name = cleanText(target.name);
  const next = options.nextCommand;
  const optionsFor = (extraNext?: string) => ({
    ...(serverCode ? { code: serverCode } : {}),
    ...(extraNext ?? next ? { nextCommand: extraNext ?? next } : {}),
    exitCode: legacyExitCode,
  });

  if (kind === "auth") {
    if (status === 401) {
      if (target.isRemote) {
        return new RefusedError(
          `${name} didn't accept your key. Sign in again: ${COMMAND} remote login ${name}`,
          status,
          reply,
          "auth",
          optionsFor(`${COMMAND} remote login ${name}`),
        );
      }
      const base = serverError ?? `${name} didn't accept your key.`;
      return new RefusedError(
        `${base} Check DEEPFACTORY_SERVER_URL and DEEPFACTORY_API_TOKEN, or pass --token with --server.`,
        status,
        reply,
        "auth",
        optionsFor(),
      );
    }
    let guidance = "";
    if (serverCode === "GATE_APPROVAL_REQUIRES_HUMAN") {
      guidance =
        " Approving a gate needs a global operator/admin key or a scoped owner/approver key; managers and viewers cannot answer gates.";
    } else if (serverCode === "FORBIDDEN_SCOPE") {
      guidance =
        " Use a key scoped to this factory (owner/manager/approver/viewer) or a global operator/admin key.";
    } else if (serverCode === "FORBIDDEN_ROLE") {
      guidance =
        " Ask an administrator for a key with the required role (owner/manager/approver for factory actions, operator/admin for server actions).";
    }
    return new RefusedError(
      `${serverError ?? `${name} refused the request (HTTP ${status}).`}${guidance}`,
      status,
      reply,
      "auth",
      optionsFor(),
    );
  }

  if (status >= 500) {
    return new UnavailableError(
      `${name} has a problem (HTTP ${status}).${serverError ? ` ${serverError}` : ""} Try again later.`,
      "unavailable",
      { exitCode: legacyExitCode, nextCommand: next },
    );
  }
  if (kind === "rate_limited") {
    const retryAfter = Number(response.headers.get("retry-after"));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? ` Wait ${Math.ceil(retryAfter)}s and retry.` : " Wait and retry.";
    return new RefusedError(
      `${serverError ?? `${name} rate limited this request (HTTP 429).`}${wait}`,
      status,
      reply,
      "rate_limited",
      optionsFor(),
    );
  }
  if (status === 404) {
    return new RefusedError(
      serverError ?? `HTTP 404: ${path}`,
      status,
      reply,
      "not_found",
      optionsFor(),
    );
  }
  if (status === 409) {
    return new RefusedError(
      `${serverError ?? `${name} conflict (HTTP 409).`}${conflictHint(reply)}`,
      status,
      reply,
      "conflict",
      optionsFor(),
    );
  }
  return new RefusedError(
    serverError ?? `HTTP ${status}: ${path}`,
    status,
    reply,
    kind,
    optionsFor(),
  );
}
async function sendRaw(
  target: ServerTarget,
  path: string,
  init: RequestInit,
  options: RequestOptions,
): Promise<Response> {
  const legacyExitCode = options.legacyExitCode ?? 2;
  try {
    return await requestServer(`${target.serverUrl}${path}`, init);
  } catch (err) {
    if (err instanceof RedirectError) {
      throw new CliError(err.message, legacyExitCode, "bad_input", {
        ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
      });
    }
    const kind = classifyFetchError(err);
    const url = cleanText(target.serverUrl);
    if (kind === "timeout") {
      throw new UnavailableError(
        `Can't reach ${url}: the request timed out. Wait a moment and retry.`,
        "timeout",
        { exitCode: legacyExitCode, ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}) },
      );
    }
    throw new UnavailableError(`Can't reach ${url}. Is the server running? Try again when it is.`, "unavailable", {
      exitCode: legacyExitCode,
      ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
    });
  }
}

/** Sends one request using the shared server resolution, authentication, timeout and typed errors. */
export async function requestRemoteServer(
  target: ServerTarget,
  path: string,
  options: RequestOptions = {},
): Promise<RawServerResponse> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const hasBody = options.body !== undefined || options.rawBody !== undefined;
  const method = options.method ?? (hasBody ? "POST" : "GET");
  const headers: Record<string, string> = {
    ...target.serverHeaders(hasBody),
    ...(options.headers ?? {}),
    ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
  };
  const body =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  let response: Response;
  try {
    response = await sendRaw(
      target,
      path,
      {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      },
      options,
    );
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new UnavailableError(`Can't reach ${cleanText(target.serverUrl)}. Is the server running?`, "unavailable", {
      exitCode: options.legacyExitCode ?? 2,
      ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
    });
  }
  let text = "";
  try {
    text = await response.text();
  } catch (err) {
    if (err instanceof CliError) throw err;
    const kind = classifyFetchError(err);
    if (kind === "timeout") {
      throw new UnavailableError(
        `The connection to ${target.name} timed out. Wait a moment and retry.`,
        "timeout",
        { exitCode: options.legacyExitCode ?? 2 },
      );
    }
    throw new UnavailableError(`The connection to ${cleanText(target.name)} was lost.`, "unavailable", {
      exitCode: options.legacyExitCode ?? 2,
    });
  }
  const reply = parseReply(text);
  if (!response.ok) {
    throw errorForResponse(response, reply, target, path, options);
  }
  let json: unknown;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, headers: response.headers, text, ...(json !== undefined ? { json } : {}) };
}

/** Like requestRemoteServer, but keeps the response bytes (for Library raw reads). */
export async function requestRemoteServerBytes(
  target: ServerTarget,
  path: string,
  options: RequestOptions = {},
): Promise<RawServerBytesResponse> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const hasBody = options.body !== undefined || options.rawBody !== undefined;
  const method = options.method ?? (hasBody ? "POST" : "GET");
  const headers: Record<string, string> = {
    ...target.serverHeaders(hasBody),
    ...(options.headers ?? {}),
    ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
  };
  const body =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  let response: Response;
  try {
    response = await sendRaw(
      target,
      path,
      {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      },
      options,
    );
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new UnavailableError(`Can't reach ${cleanText(target.serverUrl)}. Is the server running?`, "unavailable", {
      exitCode: options.legacyExitCode ?? 2,
      ...(options.nextCommand ? { nextCommand: options.nextCommand } : {}),
    });
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw errorForResponse(response, parseReply(text), target, path, options);
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (err) {
    if (err instanceof CliError) throw err;
    const kind = classifyFetchError(err);
    throw new UnavailableError(
      kind === "timeout"
        ? `The connection to ${target.name} timed out. Wait a moment and retry.`
        : `The connection to ${target.name} was lost.`,
      kind === "timeout" ? "timeout" : "unavailable",
      { exitCode: options.legacyExitCode ?? 2 },
    );
  }
  return { status: response.status, headers: response.headers, bytes: new Uint8Array(buffer) };
}

export function createServerApi(server: ChosenServer): ServerApi {
  const target: ServerTarget = server;
  const { name, serverUrl } = server;

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await requestRemoteServer(target, path, options);
    if (response.json !== undefined) return response.json as T;
    if (!response.text.trim()) return undefined as T;
    throw new CliError(
      `${cleanText(serverUrl)} answered, but it isn't a working ${APP_NAME} server.`,
      2,
      "unavailable",
    );
  }

  return {
    name,
    request,
    async openStream(path, signal) {
      const opening = new AbortController();
      const timer = setTimeout(() => opening.abort(), REQUEST_TIMEOUT_MS);
      let response: Response;
      try {
        response = await sendRaw(
          target,
          path,
          {
            headers: serverHeadersJson(server, false),
            signal: AbortSignal.any([signal, opening.signal]),
          },
          {},
        );
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw errorForResponse(response, parseReply(text), target, path, {});
      }
      if (!response.body) throw new UnavailableError(`The connection to ${name} was lost.`);
      return response.body;
    },
    async requireFeatures(...features) {
      const { features: known } = await request<{ features: string[] }>("/api/version").catch((err) => {
        if (err instanceof RefusedError && err.status === 404) return { features: [] as string[] };
        throw err;
      });
      if (!features.every((feature) => known.includes(feature))) {
        throw new CliError(`${name} needs updating before this command can use it.`, 2, "bad_input", {
          nextCommand: `Update the server at ${cleanText(serverUrl)} and retry.`,
        });
      }
    },
    getChatUrl: (id) => `${serverUrl}/chat?id=${encodeURIComponent(id)}`,
    getTaskDetail: (blueprintRunId) => request(`/api/tasks/${encodeURIComponent(blueprintRunId)}`),
    getRunDetail: (runId) => request(`/api/v1/runs/${encodeURIComponent(runId)}`),
    getRunEvents: (runId) => request(`/api/v1/runs/${encodeURIComponent(runId)}/events`),
  };
}

function serverHeadersJson(server: ChosenServer, json: boolean): Record<string, string> {
  return server.serverHeaders(json);
}
