import type { BlueprintRunRecord } from "@deepagentsdk/factory-protocol";
import type { BlueprintEdge, BlueprintGate, ResolvedBlueprintStage } from "@deepagentsdk/factory-spec";
import { getEdgesAbout, isApproval } from "./gate-answers.ts";

export interface GateEvalContext {
  /** Whose limits a model request counts against. */
  task?: Pick<BlueprintRunRecord, "id" | "definitionSource" | "budget">;
  taskPrompt: string;
  stage: ResolvedBlueprintStage;
  stageOutputsSummary: string;
}

export interface TransitionEvalContext {
  /** Whose limits a model request counts against. */
  task?: Pick<BlueprintRunRecord, "id" | "definitionSource" | "budget">;
  taskPrompt: string;
  /** What the work is leaving. For a start, `name` is "start", or "<group>/start" for a group. */
  stage: Pick<ResolvedBlueprintStage, "name">;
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

      if (getKeywords(gate.when).some((word) => corpus.includes(word))) {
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
    // The answer that isn't a plain approval says more about where to go
    const answers = Object.entries(gateAnswers).sort(
      ([, a], [, b]) => Number(isApproval(a.answer)) - Number(isApproval(b.answer)),
    );
    if (answers.length > 0) {
      for (const [gateName, resp] of answers) {
        const ans = resp.answer.trim().toLowerCase();
        if (!ans) continue;
        const matched = getEdgesAbout(gateName, edges, Object.keys(gateAnswers)).find((e) => {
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

    // 3. Keyword heuristic over prompt + outputs: the condition with the largest share of its words
    // in the text wins, and the first of them on a tie. An edge without a condition ends the list.
    const corpus = `${ctx.taskPrompt}\n${ctx.stageOutputsSummary}`.toLowerCase();
    const fallbackIndex = edges.findIndex((edge) => !edge.when);
    const conditional = fallbackIndex === -1 ? edges : edges.slice(0, fallbackIndex);
    let best: { edge: BlueprintEdge; share: number } | undefined;
    for (const edge of conditional) {
      const keywords = getKeywords(edge.when!);
      const share = keywords.filter((w) => corpus.includes(w)).length / Math.max(1, keywords.length);
      if (share > (best?.share ?? 0)) best = { edge, share };
    }
    if (best) return { nextStage: best.edge.stage, reason: `Matched condition: ${best.edge.when}` };
    if (fallbackIndex !== -1) {
      return { nextStage: edges[fallbackIndex]!.stage, reason: "Unconditional fallback edge." };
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

function getKeywords(condition: string): string[] {
  return condition
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
}
