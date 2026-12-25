import type { ModelRoute, UsageMetrics } from "@deepagentsdk/factory-protocol";
import bundledPrices from "./model-prices.json";

/** US dollars for a million tokens. */
interface TokenPrice {
  input: number;
  output: number;
  /** Input the provider had cached. Costs as much as other input if left out. */
  cacheRead?: number;
  /** Input the provider adds to its cache. */
  cacheWrite?: number;
}

export interface ModelPrice extends TokenPrice {
  /** The price of a request with more input than this. */
  above?: TokenPrice & { inputTokens: number };
}

export type ModelPrices = Record<string, ModelPrice>;

/** One reply of a model. */
export interface ModelCall {
  model: string;
  usage: UsageMetrics;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

interface TokenCounts {
  /** All input, cached or not. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` that Anthropic keeps for an hour, which costs more. */
  longCacheWrite: number;
}

/** US dollars for one web search that the provider does itself, which it charges besides the tokens. */
const SEARCH_PRICE: Record<ModelRoute["api"], number> = { openai: 0.01, anthropic: 0.01, gemini: 0.014 };

function countSearches(reply: Json, api: ModelRoute["api"]): number {
  const count = (value: unknown, find: (item: Json) => number) =>
    (Array.isArray(value) ? value : []).reduce((sum: number, item) => sum + find(asObject(item) ?? {}), 0);
  if (api === "anthropic") return asCount(asObject(asObject(reply.usage)?.server_tool_use)?.web_search_requests);
  if (api === "openai") return count(reply.output, ({ type }) => (type === "web_search_call" ? 1 : 0));
  return count(reply.candidates, ({ groundingMetadata }) => count(asObject(groundingMetadata)?.webSearchQueries, () => 1));
}

function readCounts(usage: Json, api: ModelRoute["api"]): TokenCounts {
  if (api === "anthropic") {
    const cacheRead = asCount(usage.cache_read_input_tokens);
    const cacheWrite = asCount(usage.cache_creation_input_tokens);
    return {
      input: asCount(usage.input_tokens) + cacheRead + cacheWrite,
      output: asCount(usage.output_tokens),
      cacheRead,
      cacheWrite,
      longCacheWrite: asCount(asObject(usage.cache_creation)?.ephemeral_1h_input_tokens),
    };
  }
  if (api === "gemini") {
    return {
      input: asCount(usage.promptTokenCount) + asCount(usage.toolUsePromptTokenCount),
      output: asCount(usage.candidatesTokenCount) + asCount(usage.thoughtsTokenCount),
      cacheRead: asCount(usage.cachedContentTokenCount),
      cacheWrite: 0,
      longCacheWrite: 0,
    };
  }
  // The Responses API says "input" where Chat Completions says "prompt".
  const details = asObject(usage.input_tokens_details) ?? asObject(usage.prompt_tokens_details);
  return {
    input: asCount(usage.input_tokens ?? usage.prompt_tokens),
    output: asCount(usage.output_tokens ?? usage.completion_tokens),
    cacheRead: asCount(details?.cached_tokens ?? usage.prompt_cache_hit_tokens),
    cacheWrite: asCount(details?.cache_write_tokens),
    longCacheWrite: 0,
  };
}

/** OpenRouter says what each request cost. With a customer's own provider key, that's only its fee. */
function readCost(usage: Json): number | undefined {
  if (typeof usage.cost !== "number" || !Number.isFinite(usage.cost) || usage.cost < 0) return undefined;
  return usage.cost + (usage.is_byok === true ? asCount(asObject(usage.cost_details)?.upstream_inference_cost) : 0);
}

function findPrice(model: string, prices: ModelPrices): ModelPrice | undefined {
  const names = [
    model,
    // OpenRouter's variants, such as `:nitro`, and dated versions of a model.
    model.replace(/:[a-z]+$/, ""),
    model.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, ""),
  ];
  for (const table of [prices, bundledPrices as ModelPrices]) {
    const name = names.find((candidate) => Object.hasOwn(table, candidate));
    if (name) return table[name];
  }
  return undefined;
}

function priceTokens(counts: TokenCounts, price: ModelPrice): number {
  const { above } = price;
  const rate: TokenPrice = above && counts.input > above.inputTokens ? above : price;
  const plainInput = Math.max(0, counts.input - counts.cacheRead - counts.cacheWrite);
  const longCacheWrite = Math.min(counts.longCacheWrite, counts.cacheWrite);
  return (
    (plainInput * rate.input +
      counts.cacheRead * (rate.cacheRead ?? rate.input) +
      (counts.cacheWrite - longCacheWrite) * (rate.cacheWrite ?? rate.input) +
      longCacheWrite * rate.input * 2 +
      counts.output * rate.output) /
    1_000_000
  );
}

/** About how many tokens a request holds. Pictures count for little, however large the file. */
export function estimateTokens(body: string): number {
  return Math.ceil(body.replace(/data:image\/[^"]*/g, "").length / 4);
}

/**
 * The most a request can use, or undefined if nobody knows the price. A token holds at least about
 * three bytes, in any language.
 */
export function estimateHighestUse(
  model: string,
  body: string,
  maxOutputTokens: number,
  prices: ModelPrices = {},
): { inputTokens: number; tokens: number; costUsd: number } | undefined {
  const price = findPrice(model, prices);
  if (!price) return undefined;
  const inputTokens = Math.ceil(Buffer.byteLength(body) / 3);
  const counts = { input: inputTokens, output: maxOutputTokens, cacheRead: 0, cacheWrite: 0, longCacheWrite: 0 };
  return { inputTokens, tokens: inputTokens + maxOutputTokens, costUsd: priceTokens(counts, price) };
}

/** Reads what a provider says about one reply's usage, as the reply passes by. */
export class ModelReplyReader {
  /** Whether the provider has said all there is to count. */
  isComplete = false;

  private readonly decoder = new TextDecoder();
  private unread = "";
  private usage: Json = {};
  private model: string | undefined;
  private events = 0;
  private hasFailed = false;
  private hasFinalCounts = false;
  private searches = 0;

  constructor(
    private readonly api: ModelRoute["api"],
    private readonly request: { model: string; estimatedTokens: number },
    private readonly prices: ModelPrices = {},
  ) {}

  /** Reads part of a stream of server-sent events. */
  readChunk(chunk: Uint8Array): void {
    this.unread += this.decoder.decode(chunk, { stream: true });
    const lines = this.unread.split("\n");
    this.unread = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice("data:".length).trim();
      if (data === "[DONE]") this.isComplete = true;
      else {
        this.events += 1;
        this.readMessage(data);
      }
    }
  }

  /** Reads a whole JSON reply. */
  readBody(body: string): void {
    this.events = Math.ceil(body.length / 4);
    this.readMessage(body);
    this.isComplete = true;
  }

  /** The reply's usage, or an estimate if it ended early. Undefined if the provider failed. */
  finish(): ModelCall | undefined {
    const hasUsage = Object.keys(this.usage).length > 0;
    if (this.hasFailed && !hasUsage) return undefined;

    const counts = readCounts(this.usage, this.api);
    if (counts.input === 0) counts.input = this.request.estimatedTokens;
    // Each event of a stream holds about one token.
    if (!this.hasFinalCounts) counts.output = Math.max(counts.output, this.events);

    const names = [this.model, this.request.model].filter((name) => name !== undefined);
    const price = names.map((name) => findPrice(name, this.prices)).find((found) => found !== undefined);
    const costUsd = readCost(this.usage) ?? (price && priceTokens(counts, price) + this.searches * SEARCH_PRICE[this.api]);
    return {
      model: this.request.model,
      usage: {
        inputTokens: counts.input,
        outputTokens: counts.output,
        ...(counts.cacheRead > 0 ? { cachedInputTokens: counts.cacheRead } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      },
    };
  }

  private readMessage(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    // Without `alt=sse`, Gemini streams one long array.
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      const message = asObject(item);
      if (message) this.readFields(message);
    }
  }

  private readFields(message: Json): void {
    // The Responses API and Anthropic wrap the reply in an event.
    const reply = asObject(message.response) ?? asObject(message.message) ?? message;
    const model = reply.model ?? reply.modelVersion;
    if (typeof model === "string") this.model = model;
    this.searches = Math.max(this.searches, countSearches(reply, this.api));
    if (message.type === "error" || message.type === "response.failed" || message.error) this.hasFailed = true;

    const usage = asObject(reply.usage) ?? asObject(reply.usageMetadata);
    if (usage) {
      // Anthropic sends the input first and the output later.
      for (const [name, value] of Object.entries(usage)) {
        if (value !== null && value !== undefined) this.usage[name] = value;
      }
      this.hasFinalCounts = message.type !== "message_start" && (this.api !== "gemini" || hasFinished(message));
    }
    if (message.type === "message_stop" || message.type === "response.completed" || message.type === "response.incomplete") {
      this.isComplete = true;
    }
  }
}

function hasFinished(message: Json): boolean {
  const candidates = Array.isArray(message.candidates) ? message.candidates : [];
  return candidates.length === 0 || candidates.some((candidate) => asObject(candidate)?.finishReason);
}
