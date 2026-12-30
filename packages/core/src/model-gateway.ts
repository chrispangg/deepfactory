import { randomBytes } from "node:crypto";
import type { ModelRoute } from "@deepagentsdk/factory-protocol";
import { estimateTokens, ModelReplyReader, type ModelCall, type ModelPrices } from "./model-usage.ts";

const TOKEN_PREFIX = "model_run_";

/**
 * Path prefix for model gateway requests that arrive on the Control Plane's own HTTP server, for
 * sandboxes that reach the server through a public URL instead of the Docker egress proxy.
 */
export const MODEL_GATEWAY_PATH = "/model-gateway";

/** Requests whose reply says what it used. Nothing else that costs money gets through. */
const COUNTED_PATHS: Record<ModelRoute["api"], RegExp> = {
  openai: /^\/(responses|responses\/compact|chat\/completions)$/,
  anthropic: /^\/v1\/messages$/,
  gemini: /^\/v1(?:alpha|beta)?\/models\/([\w.-]+):(?:g|streamG)enerateContent$/,
};
const FREE_PATHS: Record<ModelRoute["api"], RegExp> = {
  openai: /^GET \/models$/,
  anthropic: /^(GET \/v1\/models|POST \/v1\/messages\/count_tokens)$/,
  gemini: /^(GET \/v1(alpha|beta)?\/models|POST \/v1(alpha|beta)?\/models\/[\w.-]+:countTokens)$/,
};

/** Replies a strict run may have under way at once, so that it can't go far past its limit with them. */
const MAX_STRICT_CALLS = 5;
/** Tools of the provider that cost extra, which isn't in the tokens a reply reports. */
const UNCOUNTED_TOOL = /^(image_generation|code_interpreter|code_execution)/;

/** Leaves out what would cost more than the price list says. */
function removeUncountedExtras(payload: Record<string, unknown>): void {
  delete payload.service_tier;
  delete payload.speed;
  delete payload.inference_geo;
  if (Array.isArray(payload.tools)) {
    payload.tools = payload.tools.filter((tool) => !UNCOUNTED_TOOL.test(String((tool as { type?: unknown })?.type)));
  }
}

/** Where the CLIs put their key. The real one goes to the provider in the same place. */
const KEY_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"];

const DROPPED_REQUEST_HEADERS = [
  ...KEY_HEADERS,
  "accept-encoding",
  "connection",
  "content-encoding",
  "content-length",
  "cookie",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const DROPPED_REPLY_HEADERS = [
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "set-cookie",
  "transfer-encoding",
];

function refuse(status: number, message: string): Response {
  return Response.json({ error: { type: "model_gateway_error", message } }, { status });
}

function readToken(headers: Headers): { header: string; token: string } | undefined {
  for (const header of KEY_HEADERS) {
    const token = headers.get(header)?.replace(/^Bearer\s+/i, "");
    if (token?.startsWith(TOKEN_PREFIX)) return { header, token };
  }
  return undefined;
}

async function readBody(req: Request): Promise<string> {
  const bytes = new Uint8Array(await req.arrayBuffer());
  switch (req.headers.get("content-encoding") ?? "identity") {
    case "identity":
      return new TextDecoder().decode(bytes);
    case "gzip":
      return new TextDecoder().decode(Bun.gunzipSync(bytes));
    case "zstd":
      return new TextDecoder().decode(await Bun.zstdDecompress(bytes));
    default:
      throw new Error("Unsupported content-encoding.");
  }
}

/** A run's access to its models. It ends with `close`, or when the server stops. */
export class ModelSession {
  readonly token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  private routes = new Map<string, { route: ModelRoute; key: string }>();
  private readonly openCalls = new Set<() => void>();
  private saved: Promise<void> = Promise.resolve();
  private onTestCall?: () => void;
  private freePlaces: number;
  private readonly waiting: Array<() => void> = [];

  constructor(
    /** The first part of the path of its URL. A sandbox can call only its own run's. */
    readonly id: string,
    /** Ends in "/". Each route's address is this plus its `id`. */
    readonly url: string,
    private readonly onCall: (call: ModelCall) => Promise<void>,
    private readonly onClose: (session: ModelSession) => Promise<void>,
    /** Whether the run could try to spend more than its limits allow. */
    readonly isStrict: boolean,
    /**
     * The same gateway reached through `server.publicUrl`, for sandboxes that can't use the loopback
     * address (a ComputeSDK or Azure ACA sandbox). Absent when the server has no public URL.
     */
    readonly publicUrl?: string,
  ) {
    this.freePlaces = isStrict ? MAX_STRICT_CALLS : Infinity;
  }

  setRoutes(routes: Array<{ route: ModelRoute; key: string }>): void {
    this.routes = new Map(routes.map((entry) => [entry.route.id, entry]));
  }

  findRoute(id: string): { route: ModelRoute; key: string } | undefined {
    return this.routes.get(id);
  }

  /** Until the returned function is called, model requests only call `onTestCall` and are refused. */
  startTest(onTestCall: () => void): () => void {
    this.onTestCall = onTestCall;
    return () => {
      this.onTestCall = undefined;
    };
  }

  takeTestCall(): boolean {
    this.onTestCall?.();
    return this.onTestCall !== undefined;
  }

  addOpenCall(stop: () => void): () => void {
    this.openCalls.add(stop);
    return () => this.openCalls.delete(stop);
  }

  /** Waits until the run may have one more reply under way. Call the returned function after it. */
  async takePlace(): Promise<() => void> {
    if (this.freePlaces > 0) this.freePlaces -= 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    return () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.freePlaces += 1;
    };
  }

  count(call: ModelCall | undefined): void {
    if (call) this.saved = this.saved.then(() => this.onCall(call)).catch(() => {});
  }

  /** Waits until everything counted so far is saved. */
  settle(): Promise<void> {
    return this.saved;
  }

  /** Stops the run's open requests, counts what they used, and refuses any more. */
  async close(): Promise<void> {
    this.routes.clear();
    for (const stop of this.openCalls) stop();
    await this.onClose(this);
    await this.saved;
  }
}

/**
 * Calls model providers for the agents, so that their keys stay on the server, and counts what
 * each reply used. Every run gets its own token, which works only while that run does.
 */
export class ModelGateway {
  private server?: Bun.Server<undefined>;
  private readonly sessions = new Map<string, ModelSession>();
  private readonly publicUrl?: string;

  /**
   * @param prices Prices of models DeepFactory doesn't know.
   * @param options `publicUrl`: the server's public base URL, when remote sandboxes reach it there.
   */
  constructor(
    private readonly prices: ModelPrices = {},
    options: { publicUrl?: string } = {},
  ) {
    const publicUrl = options.publicUrl?.trim().replace(/\/+$/, "");
    this.publicUrl = publicUrl ? publicUrl : undefined;
  }

  open(onCall: (call: ModelCall) => Promise<void>, { isStrict = false } = {}): ModelSession {
    this.server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // A model can think for minutes before it sends anything.
      idleTimeout: 0,
      fetch: (req) => this.handle(req),
      error: () => refuse(500, "The server couldn't handle this model request."),
    });
    const id = randomBytes(8).toString("hex");
    const onClose = async () => {
      this.sessions.delete(id);
      if (this.sessions.size > 0) return;
      const server = this.server;
      this.server = undefined;
      await server?.stop(true);
    };
    const session = new ModelSession(
      id,
      `http://127.0.0.1:${this.server.port}/${id}/`,
      onCall,
      onClose,
      isStrict,
      this.publicUrl ? `${this.publicUrl}${MODEL_GATEWAY_PATH}/${id}/` : undefined,
    );
    this.sessions.set(id, session);
    return session;
  }

  /** Takes a model request from either this gateway's loopback server or the Control Plane's. */
  async handle(req: Request): Promise<Response> {
    // Claude Code checks this way that the address works.
    if (req.method === "HEAD") return new Response(null);

    const url = new URL(req.url);
    const search = url.search;
    // On the Control Plane's own server the request arrives under MODEL_GATEWAY_PATH.
    const pathname = url.pathname.startsWith(`${MODEL_GATEWAY_PATH}/`)
      ? url.pathname.slice(MODEL_GATEWAY_PATH.length)
      : url.pathname;
    const [, sessionId = "", routeId = "", path = ""] = pathname.match(/^\/(\w+)\/([\w-]+)(\/.*)$/) ?? [];
    const session = this.sessions.get(sessionId);
    const access = readToken(req.headers);
    if (!session || access?.token !== session.token) {
      return refuse(401, "This token doesn't belong to this run.");
    }

    const target = session.findRoute(routeId);
    if (!target) return refuse(404, `This run has no model provider '${routeId}'.`);
    const { api } = target.route;

    // Codex tries a WebSocket first, and on this status it goes on without one.
    if (req.method === "GET" && path === "/responses") return refuse(426, "Use POST.");

    const forward = (body: string | undefined, signal: AbortSignal) => {
      const headers = new Headers(req.headers);
      for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
      for (const name of [...headers.keys()]) if (name.startsWith("proxy-")) headers.delete(name);
      headers.set("accept-encoding", "identity");
      headers.set(access.header, access.header === "authorization" ? `Bearer ${target.key}` : target.key);
      return fetch(`${target.route.upstream.replace(/\/+$/, "")}${path}${search}`, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        signal,
        // Bun otherwise gives up after five minutes of silence.
        timeout: false,
      } as RequestInit);
    };

    const counted = req.method === "POST" ? path.match(COUNTED_PATHS[api]) : null;
    if (!counted) {
      if (!FREE_PATHS[api].test(`${req.method} ${path}`)) {
        return refuse(403, `Agents can't use ${req.method} ${path} here.`);
      }
      const body = req.method === "POST" ? await readBody(req) : undefined;
      return this.relay(target.key, () => forward(body, req.signal));
    }
    if (session.takeTestCall()) return refuse(400, "This was only a test.");

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch {
      return refuse(400, "The request isn't valid JSON.");
    }
    if (payload.background) return refuse(400, "Agents can't start background replies here.");
    if (api === "openai" && path === "/chat/completions" && payload.stream) {
      payload.stream_options = { ...(payload.stream_options as object | undefined), include_usage: true };
    }
    if (session.isStrict) removeUncountedExtras(payload);
    // Send what was checked above, not the original text, which could repeat a field.
    const body = JSON.stringify(payload);

    const givePlace = await session.takePlace();
    // The last reply may have used up the run's limit, which ends the session.
    await session.settle();
    if (session.findRoute(routeId) !== target || req.signal.aborted) {
      givePlace();
      return refuse(403, "This run has ended.");
    }

    const reader = new ModelReplyReader(
      api,
      { model: counted[1] && api === "gemini" ? counted[1] : String(payload.model), estimatedTokens: estimateTokens(body) },
      this.prices,
    );
    const abort = new AbortController();
    let isCounted = false;
    const finish = (call?: ModelCall) => {
      if (isCounted) return;
      isCounted = true;
      removeOpenCall();
      session.count(call);
      givePlace();
    };
    const stop = () => {
      abort.abort();
      finish(reader.finish());
    };
    const removeOpenCall = session.addOpenCall(stop);
    req.signal.addEventListener("abort", stop);

    return this.relay(target.key, () => forward(body, abort.signal), { reader, finish, stop });
  }

  /** Passes on a provider's reply, and counts it if `call` is given. */
  private async relay(
    key: string,
    send: () => Promise<Response>,
    call?: { reader: ModelReplyReader; finish: (call?: ModelCall) => void; stop: () => void },
  ): Promise<Response> {
    let reply: Response;
    try {
      reply = await send();
    } catch (err) {
      call?.finish();
      const reason = err instanceof Error ? err.message : String(err);
      return refuse(502, `The server couldn't reach the model provider: ${reason}`);
    }

    const headers = new Headers(reply.headers);
    for (const name of DROPPED_REPLY_HEADERS) headers.delete(name);
    if (reply.status >= 300 && reply.status < 400) {
      call?.finish();
      return refuse(502, "The model provider sent a redirect, which the server doesn't follow.");
    }
    if (!reply.ok || !call) {
      call?.finish();
      const text = (await reply.text()).replaceAll(key, "[REDACTED]");
      return new Response(text, { status: reply.status, headers });
    }

    const { reader, finish, stop } = call;
    if (!reply.headers.get("content-type")?.includes("text/event-stream") || !reply.body) {
      try {
        const text = await reply.text();
        reader.readBody(text);
        return new Response(text, { status: reply.status, headers });
      } catch {
        return refuse(502, "The model provider's reply was cut off.");
      } finally {
        finish(reader.finish());
      }
    }

    const source = reply.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await source.read();
          if (value) reader.readChunk(value);
          // Count before passing it on: the agent may exit as soon as it has the end of the reply.
          if (done || reader.isComplete) finish(reader.finish());
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          finish(reader.finish());
          controller.error(err);
        }
      },
      cancel: stop,
    });
    return new Response(body, { status: reply.status, headers });
  }
}
