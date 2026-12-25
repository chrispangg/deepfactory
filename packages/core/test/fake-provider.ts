/** Stands in for OpenAI, Anthropic, Gemini and OpenRouter. It only answers requests with its key. */
export interface FakeProvider {
  url: string;
  key: string;
  requests: Array<{ method: string; path: string; key: string; body: Record<string, any>; headers: Headers }>;
  /** How many of those ended because the caller hung up. */
  hangUps: number;
  /** Set it to answer in another way. Return undefined for the usual answer. */
  onRequest?: (req: Request, body: Record<string, any>) => Response | undefined | Promise<Response | undefined>;
  stop(): Promise<void>;
}

/** What every fake reply says it used: 1,000 tokens in, of which 400 cached, and 50 out. */
export const REPLY_USAGE = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 50 };

export const REPLY_TEXT = "The fake model is done.";

export function streamEvents(events: Array<[name: string | null, data: unknown]>): Response {
  const text = events
    .map(([name, data]) => `${name ? `event: ${name}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)
    .join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

const named = (events: Array<{ type: string; [field: string]: unknown }>) =>
  streamEvents(events.map((event) => [event.type, event]));

function answerResponses(model: string, isStream: boolean): Response {
  const content = { type: "output_text", text: REPLY_TEXT, annotations: [] };
  const item = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [content] };
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 400 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 10 },
    total_tokens: 1050,
  };
  const response = { id: "resp_1", object: "response", created_at: 1, model, status: "completed", output: [item], usage };
  if (!isStream) return Response.json(response);
  const at = { item_id: "msg_1", output_index: 0, content_index: 0 };
  return named([
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", ...at, part: { ...content, text: "" } },
    { type: "response.output_text.delta", ...at, delta: REPLY_TEXT },
    { type: "response.output_text.done", ...at, text: REPLY_TEXT },
    { type: "response.content_part.done", ...at, part: content },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ]);
}

function answerMessages(model: string, isStream: boolean): Response {
  const usage = { input_tokens: 500, cache_read_input_tokens: 400, cache_creation_input_tokens: 100 };
  const message = { id: "msg_1", type: "message", role: "assistant", model, stop_reason: null };
  const text = { type: "text", text: REPLY_TEXT };
  if (!isStream) {
    return Response.json({ ...message, content: [text], stop_reason: "end_turn", usage: { ...usage, output_tokens: 50 } });
  }
  return named([
    { type: "message_start", message: { ...message, content: [], usage: { ...usage, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: REPLY_TEXT } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } },
    { type: "message_stop" },
  ]);
}

function answerChat(model: string, isStream: boolean, includesUsage: boolean): Response {
  const usage = {
    prompt_tokens: 1000,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens: 50,
    total_tokens: 1050,
  };
  const reply = { id: "chat_1", object: isStream ? "chat.completion.chunk" : "chat.completion", created: 1, model };
  if (!isStream) {
    const message = { role: "assistant", content: REPLY_TEXT };
    return Response.json({ ...reply, choices: [{ index: 0, message, finish_reason: "stop" }], usage });
  }
  return streamEvents([
    [null, { ...reply, choices: [{ index: 0, delta: { role: "assistant", content: REPLY_TEXT } }] }],
    [null, { ...reply, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
    ...(includesUsage ? [[null, { ...reply, choices: [], usage }] as [null, unknown]] : []),
    [null, "[DONE]"],
  ]);
}

function answerGemini(model: string, isStream: boolean): Response {
  const reply = {
    candidates: [{ content: { role: "model", parts: [{ text: REPLY_TEXT }] }, finishReason: "STOP", index: 0 }],
    modelVersion: model,
    usageMetadata: {
      promptTokenCount: 1000,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 40,
      thoughtsTokenCount: 10,
      totalTokenCount: 1050,
    },
  };
  return isStream ? streamEvents([[null, reply]]) : Response.json(reply);
}

export function startFakeProvider(key: string): FakeProvider {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      // Cursor's cloud machines send this to every new port, to see what listens there.
      if (req.method === "HEAD") return new Response();
      const { pathname, search } = new URL(req.url);
      const text = await req.text();
      const body = text ? JSON.parse(text) : {};
      const sentKey =
        req.headers.get("x-api-key") ??
        req.headers.get("x-goog-api-key") ??
        req.headers.get("authorization")?.replace("Bearer ", "") ??
        "";
      provider.requests.push({ method: req.method, path: pathname + search, key: sentKey, body, headers: req.headers });
      req.signal.addEventListener("abort", () => (provider.hangUps += 1));
      if (sentKey !== key) return Response.json({ error: { message: `Wrong key: ${sentKey}` } }, { status: 401 });

      const special = await provider.onRequest?.(req, body);
      if (special) return special;
      const [, geminiModel, geminiCall] = pathname.match(/\/models\/([^/:]+):(\w+)$/) ?? [];
      if (geminiModel) return answerGemini(geminiModel, geminiCall === "streamGenerateContent");
      if (pathname.endsWith("/responses")) return answerResponses(body.model, body.stream === true);
      if (pathname.endsWith("/messages")) return answerMessages(body.model, body.stream === true);
      if (pathname.endsWith("/chat/completions")) {
        return answerChat(body.model, body.stream === true, body.stream_options?.include_usage === true);
      }
      if (pathname.endsWith("/models")) return Response.json({ data: [] });
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    },
  });
  const provider: FakeProvider = {
    url: `http://127.0.0.1:${server.port}`,
    key,
    requests: [],
    hangUps: 0,
    stop: () => server.stop(true),
  };
  return provider;
}
