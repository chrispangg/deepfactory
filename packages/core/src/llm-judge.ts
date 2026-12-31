import type { SecretProvider } from "@deepagentsdk/factory-protocol";
import type { BlueprintGate } from "@deepagentsdk/factory-spec";
import {
  DeterministicBlueprintEvaluator,
  type BlueprintEvaluator,
  type GateEvalContext,
  type TransitionDecision,
  type TransitionEvalContext,
} from "./evaluator.ts";
import {
  HeuristicScorerJudge,
  type ScorerGradeContext,
  type ScorerGradeResult,
  type ScorerJudge,
  type ScorerVerdict,
} from "./scorer-engine.ts";
import type { CountReply, RequestedFor, UsageLimits } from "./usage-limits.ts";

/** Other stages can be waiting to hear where a group begins. */
const CHOICE_TIMEOUT_MS = 60_000;
/** A reasoning model can take minutes over a long transcript, and nothing should wait forever. */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** The model may have worked on the answer all the same, which costs money. */
const TIMEOUT_STATUSES = new Set([408, 504, 524]);
/** With what the model thinks first, which can be many times as long as the answer. Some models allow no more. */
export const MAX_ANSWER_TOKENS = 16_000;
const UNREADABLE_ANSWER = "The model's answer can't be read.";
const CUT_OFF_ANSWER = `The model used all ${MAX_ANSWER_TOKENS.toLocaleString("en-US")} tokens it may use before it finished its answer.`;

export type LlmFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface LlmCompletionRequest {
  system: string;
  user: string;
  model?: string;
  /** The request fails after this long. Five minutes if it's left out. */
  timeoutMs?: number;
  /** Whose limits the request counts against. */
  requestedFor?: RequestedFor;
}

export interface LlmCompletionResponse {
  text: string;
  model: string;
}

export interface LlmCompletionClient {
  readonly provider: "anthropic" | "openai";
  complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export function extractJsonObject<T = Record<string, unknown>>(text: string): T {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`LLM response did not contain a JSON object: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(candidate.slice(start, end + 1)) as T;
}

/** Why a model gave no answer that can be used. Shown to people, so it never holds a key or what the provider sent. */
export class ModelAnswerError extends Error {
  override name = "ModelAnswerError";
}

function describeRefusal(status: number, model: string): string {
  if (status === 401 || status === 403) return `the provider refused the server's API key (error ${status})`;
  if (status === 404) return `the provider can't find '${model}' (error 404)`;
  if (status === 429) return "the provider allows no more requests for now, or the account has no credit left (error 429)";
  return `the provider reported error ${status}`;
}

interface ProviderRequest {
  api: "anthropic" | "openai";
  send: LlmFetchLike;
  url: string;
  headers: Record<string, string>;
  payload: { model: string } & Record<string, unknown>;
  usageLimits?: UsageLimits;
}

/** Counts a request against the limits of a repo's own factory. Throws if they don't allow it. */
async function openRequest(
  { api, payload, usageLimits }: ProviderRequest,
  body: string,
  requestedFor: RequestedFor | undefined,
): Promise<CountReply | undefined> {
  if (!requestedFor) return undefined;
  if (!usageLimits) {
    const { definitionSource } =
      "task" in requestedFor
        ? requestedFor.task
        : "workspace" in requestedFor
          ? requestedFor.workspace
          : requestedFor.run;
    if (!definitionSource) return undefined;
    throw new ModelAnswerError("The model wasn't asked: the server can't count what a repo's own factory uses.");
  }
  const opened = await usageLimits.openRequest(requestedFor, {
    api,
    model: payload.model,
    body,
    maxTokens: MAX_ANSWER_TOKENS,
  });
  if (opened && "refusal" in opened) throw new ModelAnswerError(`The model wasn't asked. ${opened.refusal}`);
  // The answer is still good if this fails, and the highest estimate stays counted.
  return opened && ((reply) => opened.count(reply).catch(() => {}));
}

/**
 * Sends a request to a model provider, and returns the JSON it answers with. Newer models refuse a
 * `temperature`, so requests have none.
 */
async function requestAnswer(
  request: ProviderRequest,
  { timeoutMs = DEFAULT_TIMEOUT_MS, requestedFor }: LlmCompletionRequest,
): Promise<unknown> {
  const { send, url, headers, payload } = request;
  const body = JSON.stringify(payload);
  const count = await openRequest(request, body, requestedFor);
  let text: string;
  try {
    const res = await send(url, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, "content-type": "application/json" },
      body,
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (!TIMEOUT_STATUSES.has(res.status)) await count?.("not charged");
      throw new ModelAnswerError(`The model didn't answer: ${describeRefusal(res.status, payload.model)}.`);
    }
    text = await res.text();
    await count?.({ body: text });
  } catch (err) {
    if (err instanceof ModelAnswerError) throw err;
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new ModelAnswerError(`The model didn't answer within ${timeoutMs / 1000} seconds.`);
    }
    throw new ModelAnswerError("The model didn't answer: the server couldn't reach the provider.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ModelAnswerError(UNREADABLE_ANSWER);
  }
}

interface ApiKeySource {
  apiKey?: string;
  secretProvider?: SecretProvider;
  apiKeySecret: string;
}

async function resolveApiKey({ apiKey, secretProvider, apiKeySecret }: ApiKeySource): Promise<string> {
  if (apiKey) return apiKey;
  const secrets = await secretProvider
    ?.resolve([apiKeySecret], { factoryName: "deepfactory", purpose: "scorer" })
    .catch(() => undefined);
  const key = secrets?.[apiKeySecret]?.trim();
  if (key) return key;
  throw new ModelAnswerError(`The model didn't answer: the server has no API key '${apiKeySecret}'.`);
}

export interface AnthropicClientOptions {
  apiKey?: string;
  secretProvider?: SecretProvider;
  apiKeySecret?: string;
  defaultModel?: string;
  baseUrl?: string;
  fetchImpl?: LlmFetchLike;
  /** Without it, nothing is asked for a repo's own factory. */
  usageLimits?: UsageLimits;
}

export class AnthropicMessagesClient implements LlmCompletionClient {
  readonly provider = "anthropic" as const;
  private readonly keySource: ApiKeySource;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: LlmFetchLike;
  private readonly usageLimits?: UsageLimits;

  constructor(options: AnthropicClientOptions = {}) {
    this.keySource = { ...options, apiKeySecret: options.apiKeySecret ?? "ANTHROPIC_API_KEY" };
    this.defaultModel = options.defaultModel ?? "claude-haiku-4-5";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.usageLimits = options.usageLimits;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const apiKey = await resolveApiKey(this.keySource);
    const model = req.model ?? this.defaultModel;
    const data = (await requestAnswer(
      {
        api: this.provider,
        send: this.fetchImpl,
        url: `${this.baseUrl}/v1/messages`,
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        payload: {
          model,
          max_tokens: MAX_ANSWER_TOKENS,
          system: req.system,
          messages: [{ role: "user", content: req.user }],
        },
        usageLimits: this.usageLimits,
      },
      req,
    )) as {
      model?: string;
      content?: Array<{ type: string; text?: string }>;
      stop_reason?: string;
    };
    if (data.stop_reason === "max_tokens") throw new ModelAnswerError(CUT_OFF_ANSWER);
    const text = (data.content ?? [])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text!)
      .join("\n");
    return { text, model: data.model ?? model };
  }
}

export interface OpenAIClientOptions {
  apiKey?: string;
  secretProvider?: SecretProvider;
  apiKeySecret?: string;
  defaultModel?: string;
  baseUrl?: string;
  fetchImpl?: LlmFetchLike;
  /** Without it, nothing is asked for a repo's own factory. */
  usageLimits?: UsageLimits;
}

function isDeepSeek(baseUrl: string): boolean {
  return new URL(baseUrl).hostname.endsWith("deepseek.com");
}

export class OpenAIChatClient implements LlmCompletionClient {
  readonly provider = "openai" as const;
  private readonly keySource: ApiKeySource;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: LlmFetchLike;
  private readonly usageLimits?: UsageLimits;

  constructor(options: OpenAIClientOptions = {}) {
    this.keySource = { ...options, apiKeySecret: options.apiKeySecret ?? "OPENAI_API_KEY" };
    this.defaultModel = options.defaultModel ?? "gpt-6-luna";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.usageLimits = options.usageLimits;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const apiKey = await resolveApiKey(this.keySource);
    const model = req.model ?? this.defaultModel;
    const data = (await requestAnswer(
      {
        api: this.provider,
        send: this.fetchImpl,
        url: `${this.baseUrl}/v1/chat/completions`,
        headers: { Authorization: `Bearer ${apiKey}` },
        payload: {
          model,
          // OpenAI's reasoning models refuse the old name, and DeepSeek knows only that one.
          [isDeepSeek(this.baseUrl) ? "max_tokens" : "max_completion_tokens"]: MAX_ANSWER_TOKENS,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.user },
          ],
        },
        usageLimits: this.usageLimits,
      },
      req,
    )) as {
      model?: string;
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    };
    if (data.choices?.[0]?.finish_reason === "length") throw new ModelAnswerError(CUT_OFF_ANSWER);
    const text = data.choices?.[0]?.message?.content ?? "";
    return { text, model: data.model ?? model };
  }
}

export interface LlmBlueprintEvaluatorOptions {
  client: LlmCompletionClient;
  model?: string;
  /** Fall back to DeterministicBlueprintEvaluator on API/parse failure (default true). */
  fallbackToDeterministic?: boolean;
  /** How long the model may take for each choice (default one minute). */
  timeoutMs?: number;
}

/**
 * Live LLM-backed BlueprintEvaluator that evaluates natural-language `when` clauses
 * on human gates and conditional stage transitions with structured JSON output.
 * Short-circuits unconditional gates/edges and explicit gate answers deterministically.
 */
export class LlmBlueprintEvaluator implements BlueprintEvaluator {
  private readonly client: LlmCompletionClient;
  private readonly model?: string;
  private readonly fallbackEnabled: boolean;
  private readonly timeoutMs: number;
  private readonly fallback = new DeterministicBlueprintEvaluator();

  constructor(options: LlmBlueprintEvaluatorOptions) {
    this.client = options.client;
    this.model = options.model;
    this.fallbackEnabled = options.fallbackToDeterministic ?? true;
    this.timeoutMs = options.timeoutMs ?? CHOICE_TIMEOUT_MS;
  }

  async evaluateGates(ctx: GateEvalContext): Promise<BlueprintGate | null> {
    for (const gate of ctx.stage.gates) {
      // Unconditional gate opens immediately without calling the LLM
      if (!gate.when) return gate;

      try {
        const res = await this.client.complete({
          model: this.model,
          timeoutMs: this.timeoutMs,
          ...(ctx.task ? { requestedFor: { task: ctx.task } } : {}),
          system:
            'You are a strict Blueprint gate evaluator. Decide whether a human approval gate should open. Respond ONLY with JSON: {"open": boolean, "reason": string}.',
          user: [
            `Stage: ${ctx.stage.name}`,
            `Task Prompt: ${ctx.taskPrompt}`,
            `Gate Name: ${gate.name}`,
            `Gate Condition (when): ${gate.when}`,
            `Stage Output Summary:\n${ctx.stageOutputsSummary.slice(0, 4000)}`,
          ].join("\n\n"),
        });
        const parsed = extractJsonObject<{ open?: boolean }>(res.text);
        if (parsed.open === true) return gate;
      } catch (err) {
        if (!this.fallbackEnabled) throw err;
        return this.fallback.evaluateGates(ctx);
      }
    }
    return null;
  }

  async evaluateTransition(ctx: TransitionEvalContext): Promise<TransitionDecision> {
    const { edges, stage } = ctx;
    if (edges.length === 0) {
      return { nextStage: "end", reason: "No outgoing edges; completing scope." };
    }
    if (edges.length === 1 && !edges[0]!.when) {
      return { nextStage: edges[0]!.stage, reason: "Single unconditional transition." };
    }

    const allowedStages = new Set(edges.map((e) => e.stage));
    try {
      const res = await this.client.complete({
        model: this.model,
        timeoutMs: this.timeoutMs,
        ...(ctx.task ? { requestedFor: { task: ctx.task } } : {}),
        system:
          'You are a strict Blueprint transition evaluator. Choose the single best next stage from the declared outgoing edges based on the conditions, stage output, and human gate answers. Respond ONLY with JSON: {"nextStage": string, "reason": string}.',
        user: [
          `Current Stage: ${stage.name}`,
          `Task Prompt: ${ctx.taskPrompt}`,
          `Stage Output Summary:\n${ctx.stageOutputsSummary.slice(0, 4000)}`,
          `Human Gate Answers: ${JSON.stringify(ctx.gateAnswers)}`,
          `Candidate Outgoing Edges:\n${edges
            .map((e, i) => `${i + 1}. stage="${e.stage}"${e.when ? ` when="${e.when}"` : " (unconditional fallback)"}`)
            .join("\n")}`,
        ].join("\n\n"),
      });
      const parsed = extractJsonObject<{ nextStage?: string; reason?: string }>(res.text);
      if (parsed.nextStage && allowedStages.has(parsed.nextStage)) {
        return {
          nextStage: parsed.nextStage,
          reason: parsed.reason?.trim() || `LLM selected stage '${parsed.nextStage}'.`,
        };
      }
      throw new Error(
        `LLM returned invalid nextStage '${String(parsed.nextStage)}'. Allowed: ${[...allowedStages].join(", ")}`,
      );
    } catch (err) {
      if (!this.fallbackEnabled) throw err;
      return this.fallback.evaluateTransition(ctx);
    }
  }
}

export interface LlmScorerJudgeOptions {
  /** Left out if the server has no API key for a model. */
  client?: LlmCompletionClient;
  defaultModel?: string;
}

/**
 * Asks a model to grade a transcript against the rubric of a `scorer.md`, with one of its labels.
 * If that fails, a scorer that names its model gives no score, and any other gets the simple check.
 */
export class LlmScorerJudge implements ScorerJudge {
  private readonly client?: LlmCompletionClient;
  private readonly defaultModel?: string;
  private readonly fallback = new HeuristicScorerJudge();

  constructor(options: LlmScorerJudgeOptions = {}) {
    this.client = options.client;
    this.defaultModel = options.defaultModel;
  }

  async grade(ctx: ScorerGradeContext): Promise<ScorerGradeResult> {
    try {
      return await this.askModel(ctx);
    } catch (err) {
      if (!ctx.scorer.model) return this.fallback.grade(ctx);
      return { noScore: err instanceof ModelAnswerError ? err.message : "The model didn't answer." };
    }
  }

  private async askModel({ requestedFor, scorer, scopeLabel, taskPrompt, transcript }: ScorerGradeContext): Promise<ScorerVerdict> {
    if (!this.client) {
      throw new ModelAnswerError("The model didn't answer: the server has no API key for a model provider.");
    }
    const labelGuide = scorer.labels
      .map((l) => `- "${l.value}" (score=${l.score})${l.description ? `: ${l.description}` : ""}`)
      .join("\n");
    const res = await this.client.complete({
      model: scorer.model ?? this.defaultModel,
      ...(requestedFor ? { requestedFor } : {}),
      system:
        'You are an objective software engineering evaluator. Grade the agent transcript strictly according to the rubric and return ONLY JSON: {"label": string, "rationale": string}. The label MUST exactly match one of the allowed label values.',
      user: [
        `Scorer: ${scorer.name} (${scopeLabel})`,
        `Rubric:\n${scorer.rubric}`,
        `Allowed Labels:\n${labelGuide}`,
        `Task Prompt:\n${taskPrompt}`,
        `Transcript:\n${transcript.slice(0, 12000)}`,
      ].join("\n\n"),
    });

    let answer: { label?: unknown; rationale?: unknown };
    try {
      answer = extractJsonObject(res.text);
    } catch {
      throw new ModelAnswerError(UNREADABLE_ANSWER);
    }
    const label = scorer.labels.find(({ value }) => value === answer.label)?.value;
    if (label === undefined) throw new ModelAnswerError("The model's answer has none of the scorer's labels.");
    const rationale = typeof answer.rationale === "string" ? answer.rationale.trim() : "";
    return { label, rationale: rationale || `Graded '${label}' by LLM judge.`, modelUsed: res.model };
  }
}
