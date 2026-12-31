import type { ChatApi } from "@deepagentsdk/factory-web/chat/chat-source";
import { CliError } from "./cli-error.ts";
import { APP_NAME, COMMAND } from "./names.ts";
import type { ChosenServer } from "./remotes.ts";
import { RedirectError, requestServer } from "./server-request.ts";
import { cleanText } from "./servers.ts";

/** The server didn't answer, or is starting up. The same request may work later. */
export class UnavailableError extends CliError {}

/** The server said no. */
export class RefusedError extends CliError {
  constructor(
    message: string,
    readonly status: number,
    /** Everything the server sent with it. */
    readonly reply: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

interface RequestOptions {
  /** Sends a POST with this. */
  body?: unknown;
  timeoutMs?: number;
}

export interface ServerApi extends ChatApi {
  readonly name: string;
  request: <T>(path: string, options?: RequestOptions) => Promise<T>;
  openStream: (path: string, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  /** Stops with a clear message if the server is too old for what a command needs. */
  requireFeatures: (...features: string[]) => Promise<void>;
  getChatUrl: (id: string) => string;
}

export function createServerApi(server: ChosenServer): ServerApi {
  const { name, serverUrl, serverHeaders } = server;

  async function send(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await requestServer(`${serverUrl}${path}`, init);
    } catch (err) {
      if (err instanceof RedirectError) throw new CliError(err.message);
      throw new UnavailableError(`Can't reach ${cleanText(serverUrl)}. Is the server running?`);
    }
    if (response.ok) return response;
    if (response.status >= 500) {
      throw new UnavailableError(`${name} has a problem (HTTP ${response.status}). Try again later.`);
    }
    if (response.status === 401) {
      throw new CliError(
        server.isRemote
          ? `${name} didn't accept your key. Sign in again: ${COMMAND} remote login ${name}`
          : `${name} didn't accept your key.`,
      );
    }
    const reply = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    throw new RefusedError(cleanText(reply?.error ?? `HTTP ${response.status}`), response.status, reply ?? {});
  }

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { body, timeoutMs = REQUEST_TIMEOUT_MS } = options;
    const response = await send(path, {
      method: body === undefined ? "GET" : "POST",
      headers: serverHeaders(body !== undefined),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      return (await response.json()) as T;
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new CliError(`${cleanText(serverUrl)} answered, but it isn't a working ${APP_NAME} server.`);
      }
      throw new UnavailableError(`The connection to ${name} was lost.`);
    }
  }

  return {
    name,
    request,
    async openStream(path, signal) {
      const opening = new AbortController();
      const timer = setTimeout(() => opening.abort(), REQUEST_TIMEOUT_MS);
      const { body } = await send(path, {
        headers: serverHeaders(),
        signal: AbortSignal.any([signal, opening.signal]),
      }).finally(() => clearTimeout(timer));
      if (!body) throw new UnavailableError(`The connection to ${name} was lost.`);
      return body;
    },
    async requireFeatures(...features) {
      const { features: known } = await request<{ features: string[] }>("/api/version").catch((err) => {
        if (err instanceof RefusedError && err.status === 404) return { features: [] as string[] };
        throw err;
      });
      if (!features.every((feature) => known.includes(feature))) {
        throw new CliError(`${name} needs updating before this command can use it.`);
      }
    },
    getChatUrl: (id) => `${serverUrl}/chat?id=${encodeURIComponent(id)}`,
    getTaskDetail: (blueprintRunId) => request(`/api/tasks/${encodeURIComponent(blueprintRunId)}`),
    getRunDetail: (runId) => request(`/api/v1/runs/${encodeURIComponent(runId)}`),
    getRunEvents: (runId) => request(`/api/v1/runs/${encodeURIComponent(runId)}/events`),
  };
}
