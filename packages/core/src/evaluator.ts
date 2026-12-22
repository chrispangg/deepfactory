import type { BlueprintEdge, BlueprintGate, ResolvedBlueprintStage } from "@specfoundry/spec";

export interface GateEvalContext {
  taskPrompt: string;
  stage: ResolvedBlueprintStage;
  stageOutputsSummary: string;
}

export interface TransitionEvalContext {
  taskPrompt: string;
  stage: ResolvedBlueprintStage;
  edges: BlueprintEdge[];
  stageOutputsSummary: string;
  gateAnswers: Record<string, { answer: string; note?: string }>;
}

export interface TransitionDecision {
  nextStage: string;
  reason: string;
}

export interface BlueprintEvaluator {
  evaluateGates(ctx: GateEvalContext): Promise<BlueprintGate | null>;
  evaluateTransition(ctx: TransitionEvalContext): Promise<TransitionDecision>;
}

export interface DeterministicEvaluatorOptions {
  /** Optional explicit stage -> nextStage overrides for scripted tests. */
  stageTransitions?: Record<string, string>;
  /** Optional explicit gateName -> boolean overrides. */
  gateOverrides?: Record<string, boolean>;
}

/**
 * Deterministic, zero-API-key BlueprintEvaluator for local runs, mock harnesses, and CI.
 * - Single unconditional edges resolve immediately with zero guesswork.
 * - Gate answers (`approved`, `revise`, etc.) match conditional `to[].when` clauses directly.
 * - Conditional gates inspect prompt/output keywords unless overridden explicitly.
 */
export class DeterministicBlueprintEvaluator implements BlueprintEvaluator {
  constructor(private readonly options: DeterministicEvaluatorOptions = {}) {}

  async evaluateGates(ctx: GateEvalContext): Promise<BlueprintGate | null> {
    const corpus = `${ctx.taskPrompt}\n${ctx.stageOutputsSummary}`.toLowerCase();

    for (const gate of ctx.stage.gates) {
      if (this.options.gateOverrides && gate.name in this.options.gateOverrides) {
        if (this.options.gateOverrides[gate.name]) return gate;
        continue;
      }

      // Per SPEC.md §5.3: omitting `when` means the gate always opens
      if (!gate.when) {
        return gate;
      }

      const conditionWords = gate.when
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));

      if (conditionWords.some((word) => corpus.includes(word))) {
        return gate;
      }
    }

    return null;
  }

  async evaluateTransition(ctx: TransitionEvalContext): Promise<TransitionDecision> {
    const { edges, stage, gateAnswers } = ctx;
    if (edges.length === 0) {
      return { nextStage: "end", reason: "No outgoing edges; completing scope." };
    }

    if (edges.length === 1 && !edges[0]!.when) {
      return {
        nextStage: edges[0]!.stage,
        reason: "Single unconditional transition.",
      };
    }

    // 1. If a human gate was just answered, match its answer token against `when` conditions first
    const answers = Object.entries(gateAnswers);
    if (answers.length > 0) {
      for (const [gateName, resp] of answers) {
        const ans = resp.answer.trim().toLowerCase();
        if (!ans) continue;
        const matched = edges.find((e) => {
          const when = (e.when ?? "").toLowerCase();
          return when.includes(`'${ans}'`) || when.includes(`"${ans}"`) || when.includes(ans);
        });
        if (matched) {
          return {
            nextStage: matched.stage,
            reason: `Matched gate '${gateName}' answer '${resp.answer}'.`,
          };
        }
      }
    }

    // 2. Explicit scripted override if provided
    if (this.options.stageTransitions && stage.name in this.options.stageTransitions) {
      const target = this.options.stageTransitions[stage.name]!;
      return {
        nextStage: target,
        reason: `Configured deterministic transition for stage '${stage.name}'.`,
      };
    }

    // 3. Keyword heuristic over prompt + outputs against ordered `when` clauses
    const corpus = `${ctx.taskPrompt}\n${ctx.stageOutputsSummary}`.toLowerCase();
    for (const edge of edges) {
      if (!edge.when) {
        return { nextStage: edge.stage, reason: "Unconditional fallback edge." };
      }
      const keywords = edge.when
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
      if (keywords.some((w) => corpus.includes(w))) {
        return { nextStage: edge.stage, reason: `Matched condition: ${edge.when}` };
      }
    }

    // 4. Ordered default: first declared edge
    return {
      nextStage: edges[0]!.stage,
      reason: `Defaulted to first ordered edge '${edges[0]!.stage}'.`,
    };
  }
}

const STOP_WORDS = new Set([
  "when",
  "that",
  "this",
  "with",
  "from",
  "have",
  "need",
  "needs",
  "needed",
  "into",
  "does",
  "should",
  "would",
  "could",
  "there",
  "their",
  "change",
  "proposed",
  "whether",
  "ready",
  "keep",
  "only",
]);
