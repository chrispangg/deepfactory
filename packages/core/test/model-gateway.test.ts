import { afterEach, describe, expect, test } from "bun:test";
import type { ModelRoute } from "@deepagentsdk/factory-protocol";
import { ModelGateway, type ModelCall, type ModelSession } from "../src/index.ts";
import { REPLY_TEXT, REPLY_USAGE, startFakeProvider, streamEvents } from "./fake-provider.ts";

const KEY = "fake-provider-key";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const APIS: Array<{ name: string; api: ModelRoute["api"]; path: string; header: string }> = [
  { name: "Responses", api: "openai", path: "/responses", header: "authorization" },
  { name: "Chat Completions", api: "openai", path: "/chat/completions", header: "authorization" },
  { name: "Anthropic", api: "anthropic", path: "/v1/messages", header: "x-api-key" },
  { name: "Gemini", api: "gemini", path: "/v1beta/models/gemini-3.8-flash:", header: "x-goog-api-key" },
];

function createSetup(prices?: ConstructorParameters<typeof ModelGateway>[0]) {
  const provider = startFakeProvider(KEY);
  cleanups.push(() => provider.stop());
  const gateway = new ModelGateway(prices);
  const open = (api: ModelRoute["api"] = "openai") => {
    const calls: ModelCall[] = [];
    const session = gateway.open(async (call) => void calls.push(call));
    cleanups.push(() => session.close());
    session.setRoutes([{ route: { id: "main", api, upstream: provider.url, keyName: "KEY" }, key: KEY }]);
    return { session, calls };
  };
  return { provider, open };
}

function send(
  session: ModelSession,
  path: string,
  body: object | undefined = { model: "gpt-5.5", stream: true },
  options: { token?: string; method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
) {
  return fetch(`${session.url}main${path}`, {
    method: options.method ?? "POST",
    headers: { authorization: `Bearer ${options.token ?? session.token}`, ...options.headers },
    ...(options.method === "GET" ? {} : { body: JSON.stringify(body) }),
    signal: options.signal,
  });
}

async function waitUntil(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

describe("the model gateway", () => {
  for (const { name, api, path, header } of APIS) {
    test.each([true, false])(`adds the key to ${name} requests and counts the reply (streamed: %p)`, async (stream) => {
      const { provider, open } = createSetup();
      const { session, calls } = open(api);
      const fullPath = api === "gemini" ? `${path}${stream ? "streamGenerateContent?alt=sse" : "generateContent"}` : path;
      const value = header === "authorization" ? `Bearer ${session.token}` : session.token;
      const reply = await fetch(`${session.url}main${fullPath}`, {
        method: "POST",
        headers: { [header]: value, "x-client": "agent" },
        body: JSON.stringify({ model: "some-model", ...(api === "gemini" ? {} : { stream }) }),
      });
      expect(await reply.text()).toContain(REPLY_TEXT);
      await session.settle();

      expect(calls).toMatchObject([{ usage: REPLY_USAGE }]);
      const [request] = provider.requests;
      expect(request!.key).toBe(KEY);
      expect(request!.path).toBe(fullPath);
      expect(request!.headers.get("x-client")).toBe("agent");
      expect(JSON.stringify([...request!.headers])).not.toContain(session.token);
    });
  }

  test("only takes a run's own token, while the run goes on", async () => {
    const { provider, open } = createSetup();
    const { session: first } = open();
    const { session: second } = open();
    for (const token of ["", KEY, "model_run_guess", second.token]) {
      expect((await send(first, "/responses", undefined, { token })).status).toBe(401);
    }
    await first.close();
    expect((await send(first, "/responses")).status).toBe(401);
    expect(provider.requests).toEqual([]);

    expect((await send(second, "/responses")).status).toBe(200);
    await second.close();
    await expect(send(second, "/responses")).rejects.toThrow();
  });

  test("refuses whatever it can't count", async () => {
    const { provider, open } = createSetup();
    const { session } = open();
    for (const path of ["/images/generations", "/embeddings", "/batches", "/responses/../images/generations", "/files"]) {
      expect((await send(session, path)).status).toBe(403);
    }
    expect((await send(session, "/responses", { background: true })).status).toBe(400);
    expect((await fetch(`${session.url}other/responses`, { method: "POST", headers: { authorization: `Bearer ${session.token}` } })).status).toBe(404);
    expect(provider.requests).toEqual([]);

    expect((await send(session, "/models", undefined, { method: "GET" })).status).toBe(200);
    // Makes Codex go on without a WebSocket.
    expect((await send(session, "/responses", undefined, { method: "GET" })).status).toBe(426);
  });

  test("passes on a provider's error, so that the agent can try again", async () => {
    const { provider, open } = createSetup();
    const { session, calls } = open();
    let isBusy = true;
    provider.onRequest = () => {
      if (!isBusy) return undefined;
      isBusy = false;
      return Response.json({ error: `Slow down, ${KEY}` }, { status: 429, headers: { "retry-after": "7" } });
    };
    const busy = await send(session, "/responses");
    expect(busy.status).toBe(429);
    expect(busy.headers.get("retry-after")).toBe("7");
    expect(await busy.text()).toBe('{"error":"Slow down, [REDACTED]"}');
    expect(await (await send(session, "/responses")).text()).toContain(REPLY_TEXT);
    await session.settle();
    expect(calls).toHaveLength(1);
  });

  test("doesn't follow a redirect with the key", async () => {
    const { provider, open } = createSetup();
    const { session } = open();
    provider.onRequest = () => Response.redirect(`${provider.url}/elsewhere`, 307);
    expect((await send(session, "/responses")).status).toBe(502);
    expect(provider.requests).toHaveLength(1);
  });

  test("passes on each part of a reply as it comes, and stops the provider when the agent hangs up", async () => {
    const { provider, open } = createSetup();
    const { session, calls } = open();
    provider.onRequest = () => {
      const stream = async function* () {
        for (let i = 0; i < 30; i++) yield `data: {"choices":[{"delta":{"content":"word"}}]}\n\n`;
        await new Promise(() => {});
      };
      return new Response(stream() as never, { headers: { "content-type": "text/event-stream" } });
    };
    const abort = new AbortController();
    const reply = await send(session, "/chat/completions", { model: "gpt-5.5", stream: true, text: "x".repeat(4000) }, { signal: abort.signal });
    const { value } = await reply.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toContain("word");
    abort.abort();

    await waitUntil(() => provider.hangUps === 1);
    await waitUntil(() => calls.length === 1);
    // What the provider would have said is lost, so this is an estimate.
    expect(calls[0]!.usage.inputTokens).toBeGreaterThan(1000);
    expect(calls[0]!.usage.outputTokens).toBeGreaterThanOrEqual(30);
  });

  test("counts and stops an open reply when the run ends", async () => {
    const { provider, open } = createSetup();
    const { session, calls } = open();
    provider.onRequest = () => new Promise(() => {});
    const reply = send(session, "/responses").catch(() => undefined);
    await waitUntil(() => provider.requests.length === 1);
    await session.close();
    await reply;
    expect(calls).toHaveLength(1);
    await waitUntil(() => provider.hangUps === 1);
  });
});

describe("what a model reply costs", () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 };
  async function getCost(model: string, reply: object = usage, prices?: ConstructorParameters<typeof ModelGateway>[0]) {
    const { provider, open } = createSetup(prices);
    const { session, calls } = open();
    provider.onRequest = () => streamEvents([[null, { model, choices: [], usage: reply }], [null, "[DONE]"]]);
    await (await send(session, "/chat/completions", { model, stream: true })).text();
    await session.settle();
    return calls[0]!.usage.costUsd;
  }

  test("is what OpenRouter says, or else comes from the price list", async () => {
    expect(await getCost("anything", { ...usage, cost: 0.42 })).toBe(0.42);
    expect(await getCost("my-model")).toBeUndefined();
    const prices = { "my-model": { input: 2, output: 10, cacheRead: 0.5 } };
    expect(await getCost("my-model", usage, prices)).toBeCloseTo(3);
    const cached = { ...usage, prompt_tokens_details: { cached_tokens: 400_000 } };
    expect(await getCost("my-model", cached, prices)).toBeCloseTo(0.6 * 2 + 0.4 * 0.5 + 1);
    expect(await getCost("claude-sonnet-5-5")).toBeGreaterThan(0);
  });

  test("includes the provider's own web searches", async () => {
    const tokens = { input_tokens: 0, output_tokens: 0 };
    const replies: Array<[ModelRoute["api"], string, object, number]> = [
      ["openai", "/responses", { output: [{ type: "web_search_call" }, { type: "message" }], usage: tokens }, 0.01],
      ["anthropic", "/v1/messages", { usage: { ...tokens, server_tool_use: { web_search_requests: 3 } } }, 0.03],
      [
        "gemini",
        "/v1beta/models/my-model:generateContent",
        { candidates: [{ groundingMetadata: { webSearchQueries: ["a", "b"] } }], usageMetadata: { promptTokenCount: 1 } },
        0.028,
      ],
    ];
    for (const [api, path, reply, cost] of replies) {
      const { provider, open } = createSetup({ "my-model": { input: 0, output: 0 } });
      const { session, calls } = open(api);
      provider.onRequest = () => Response.json(reply);
      await (await send(session, path, { model: "my-model" })).text();
      await session.settle();
      expect(calls[0]!.usage.costUsd).toBeCloseTo(cost);
    }
  });
});

describe("a gateway with a public URL", () => {
  test("gives each run a public address and answers on the server's /model-gateway path", async () => {
    const provider = startFakeProvider(KEY);
    cleanups.push(() => provider.stop());
    const gateway = new ModelGateway({}, { publicUrl: "https://factory.example.com/" });
    const calls: ModelCall[] = [];
    const session = gateway.open(async (call) => void calls.push(call));
    cleanups.push(() => session.close());
    session.setRoutes([{ route: { id: "main", api: "openai", upstream: provider.url, keyName: "KEY" }, key: KEY }]);

    expect(session.publicUrl).toBe(`https://factory.example.com/model-gateway/${session.id}/`);
    const reply = await gateway.handle(
      new Request(`${session.publicUrl}main/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ model: "gpt-5.5", stream: true }),
      }),
    );
    expect(await reply.text()).toContain(REPLY_TEXT);
    await session.settle();
    expect(calls).toMatchObject([{ usage: REPLY_USAGE }]);
    expect(provider.requests[0]!.path).toBe("/chat/completions");

    const refused = await gateway.handle(
      new Request(`${session.publicUrl}main/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer model_run_wrong" },
        body: "{}",
      }),
    );
    expect(refused.status).toBe(401);
  });

  test("has no public address unless one is configured", async () => {
    const session = new ModelGateway().open(async () => {});
    expect(session.publicUrl).toBeUndefined();
    await session.close();
  });
});
