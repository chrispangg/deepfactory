import type { SecretProvider } from "@specfoundry/protocol";
import type { BlueprintGate } from "@specfoundry/spec";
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
} from "./scorer-engine.ts";

/** Other stages can be waiting to hear where a group begins. */
const CHOICE_TIMEOUT_MS = 60_000;
/** A reasoning model can take minutes over a long transcript, and nothing should wait forever. */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export type LlmFetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface LlmCompletionRequest {
  system: string;
  user: string;
  model?: string;
  maxTokens?: number;
  /** The request fails after this long. Five minutes if it's left out. */
  timeoutMs?: number;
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

export interface AnthropicClientOptions {
  apiKey?: string;
  secretProvider?: SecretProvider;
  apiKeySecret?: string;
  defaultModel?: string;
  baseUrl?: string;
  fetchImpl?: LlmFetchLike;
}

export class AnthropicMessagesClient implements LlmCompletionClient {
  readonly provider = "anthropic" as const;
  private readonly apiKey?: string;
  private readonly secretProvider?: SecretProvider;
  private readonly apiKeySecret: string;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: LlmFetchLike;

  constructor(options: AnthropicClientOptions = {}) {
    this.apiKey = options.apiKey;
    this.secretProvider = options.secretProvider;
    this.apiKeySecret = options.apiKeySecret ?? "ANTHROPIC_API_KEY";
    this.defaultModel = options.defaultModel ?? "claude-haiku-4-5";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async resolveApiKey(): Promise<string> {
    if (this.apiKey) return this.apiKey;
    if (this.secretProvider) {
      const resolved = await this.secretProvider.resolve([this.apiKeySecret], {
        factoryName: "specfoundry",
        purpose: "scorer",
      });
      const val = resolved[this.apiKeySecret]?.trim();
      if (val) return val;
    }
    throw new Error(`Anthropic API key '${this.apiKeySecret}' is not configured.`);
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const apiKey = await this.resolveApiKey();
    const model = req.model ?? this.defaultModel;
    const res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens ?? 512,
        temperature: 0,
        system: req.system,
        messages: [{ role: "user", content: req.user }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic Messages API failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      model?: string;
      content?: Array<{ type: string; text?: string }>;
    };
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
}

export class OpenAIChatClient implements LlmCompletionClient {
  readonly provider = "openai" as const;
  private readonly apiKey?: string;
  private readonly secretProvider?: SecretProvider;
  private readonly apiKeySecret: string;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: LlmFetchLike;

  constructor(options: OpenAIClientOptions = {}) {
    this.apiKey = options.apiKey;
    this.secretProvider = options.secretProvider;
    this.apiKeySecret = options.apiKeySecret ?? "OPENAI_API_KEY";
    this.defaultModel = options.defaultModel ?? "gpt-4o-mini";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async resolveApiKey(): Promise<string> {
    if (this.apiKey) return this.apiKey;
    if (this.secretProvider) {
      const resolved = await this.secretProvider.resolve([this.apiKeySecret], {
        factoryName: "specfoundry",
        purpose: "scorer",
      });
      const val = resolved[this.apiKeySecret]?.trim();
      if (val) return val;
    }
    throw new Error(`OpenAI API key '${this.apiKeySecret}' is not configured.`);
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const apiKey = await this.resolveApiKey();
    const model = req.model ?? this.defaultModel;
    const res = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: req.maxTokens ?? 512,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenAI Chat Completions API failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string } }>;
    };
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
  client: LlmCompletionClient;
  defaultModel?: string;
  /** Fall back to HeuristicScorerJudge on API/parse failure (default true). */
  fallbackToHeuristic?: boolean;
}

/**
 * Live LLM-backed ScorerJudge that evaluates transcripts against `scorer.md` rubrics
 * and returns constrained classification labels validated against `scorer.labels`.
 */
export class LlmScorerJudge implements ScorerJudge {
  private readonly client: LlmCompletionClient;
  private readonly defaultModel?: string;
  private readonly fallbackEnabled: boolean;
  private readonly fallback = new HeuristicScorerJudge();

  constructor(options: LlmScorerJudgeOptions) {
    this.client = options.client;
    this.defaultModel = options.defaultModel;
    this.fallbackEnabled = options.fallbackToHeuristic ?? true;
  }

  async grade(ctx: ScorerGradeContext): Promise<ScorerGradeResult> {
    const allowedLabels = ctx.scorer.labels.map((l) => l.value);
    const labelGuide = ctx.scorer.labels
      .map((l) => `- "${l.value}" (score=${l.score})${l.description ? `: ${l.description}` : ""}`)
      .join("\n");

    try {
      const res = await this.client.complete({
        model: ctx.scorer.model ?? this.defaultModel,
        system:
          'You are an objective software engineering evaluator. Grade the agent transcript strictly according to the rubric and return ONLY JSON: {"label": string, "rationale": string}. The label MUST exactly match one of the allowed label values.',
        user: [
          `Scorer: ${ctx.scorer.name} (${ctx.scopeLabel})`,
          `Rubric:\n${ctx.scorer.rubric}`,
          `Allowed Labels:\n${labelGuide}`,
          `Task Prompt:\n${ctx.taskPrompt}`,
          `Transcript:\n${ctx.transcript.slice(0, 12000)}`,
        ].join("\n\n"),
      });

      const parsed = extractJsonObject<{ label?: string; rationale?: string }>(res.text);
      if (!parsed.label || !allowedLabels.includes(parsed.label)) {
        throw new Error(
          `LLM judge returned unknown label '${String(parsed.label)}'. Allowed: ${allowedLabels.join(", ")}`,
        );
      }

      return {
        label: parsed.label,
        rationale: parsed.rationale?.trim() || `Graded '${parsed.label}' by LLM judge.`,
        modelUsed: res.model,
      };
    } catch (err) {
      if (!this.fallbackEnabled) throw err;
      return this.fallback.grade(ctx);
    }
  }
}
