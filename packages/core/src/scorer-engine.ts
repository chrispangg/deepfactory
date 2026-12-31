import { randomUUID } from "node:crypto";
import type { EventRecord, MissingScoreRecord, ScoreRecord, StateStore } from "@deepagentsdk/factory-protocol";
import type { CompiledFactory, ResolvedScorer } from "@deepagentsdk/factory-spec";
import type { RequestedFor } from "./usage-limits.ts";

export interface ScorerGradeContext {
  /** Whose limits a model request counts against. */
  requestedFor?: RequestedFor;
  scorer: ResolvedScorer;
  taskPrompt: string;
  transcript: string;
  scopeLabel: string;
}

export interface ScorerVerdict {
  label: string;
  rationale: string;
  modelUsed?: string;
}

/** `noScore` says why there's no verdict. It's shown to people, so it holds no key and no reply of a provider. */
export type ScorerGradeResult = ScorerVerdict | { noScore: string };

export interface ScoringResult {
  scores: ScoreRecord[];
  missingScores: MissingScoreRecord[];
}

export interface ScorerJudge {
  grade(ctx: ScorerGradeContext): Promise<ScorerGradeResult>;
}

/**
 * Deterministic ScorerJudge for local/mock runs and CI:
 * Selects the highest-scoring passing label when the transcript has successful completion
 * and no fatal errors, or the lowest-scoring failing label when errors occurred.
 */
export class HeuristicScorerJudge implements ScorerJudge {
  async grade(ctx: ScorerGradeContext): Promise<ScorerVerdict> {
    const sorted = [...ctx.scorer.labels].sort((a, b) => b.score - a.score);
    const hasFatalError = ctx.transcript.includes("[error:") || ctx.transcript.includes("status=failed");

    if (hasFatalError) {
      const failLabel = sorted[sorted.length - 1]!;
      return {
        label: failLabel.value,
        rationale: `Detected error indicators in ${ctx.scopeLabel} transcript.`,
        modelUsed: "heuristic",
      };
    }

    const passLabel = sorted[0]!;
    return {
      label: passLabel.value,
      rationale: `Transcript for ${ctx.scopeLabel} completed cleanly with verification evidence.`,
      modelUsed: "heuristic",
    };
  }
}

function renderTranscript(events: EventRecord[]): string {
  return events
    .map((row) => {
      const e = row.event;
      switch (e.kind) {
        case "assistant_text":
          return `[assistant] ${e.text}`;
        case "tool_use":
          return `[tool_use] ${e.name} ${JSON.stringify(e.input)}`;
        case "tool_result":
          return `[tool_result:${e.isError ? "error" : "ok"}] ${e.output}`;
        case "run_completed":
          return `[run_completed status=${e.status}] ${e.summary ?? ""}`;
        case "error":
          return `[${e.fatal === false ? "warning" : "error"}:${e.code}] ${e.message}`;
        case "gate_answered":
          return `[gate:${e.gateName}] ${e.answer}${e.note ? ` (${e.note})` : ""}`;
        default:
          return `[${e.kind}]`;
      }
    })
    .join("\n");
}

export interface ScorerEngineOptions {
  stateStore: StateStore;
  judge?: ScorerJudge;
  /** Optional deterministic RNG in [0, 100) for testing samplingRate. */
  sampleRoll?: () => number;
}

export class ScorerEngine {
  private readonly stateStore: StateStore;
  private readonly judge: ScorerJudge;
  private readonly sampleRoll: () => number;

  constructor(options: ScorerEngineOptions) {
    this.stateStore = options.stateStore;
    this.judge = options.judge ?? new HeuristicScorerJudge();
    this.sampleRoll = options.sampleRoll ?? (() => Math.random() * 100);
  }

  async gradeTranscript(ctx: ScorerGradeContext): Promise<ScorerGradeResult> {
    return this.judge.grade(ctx);
  }

  /**
   * Scores an individual standalone (or Blueprint) Cloud Agent Run on demand
   * against a specified scorer slug or all factory scorers.
   */
  async scoreRun(
    factory: CompiledFactory,
    runId: string,
    options?: { scorerSlug?: string },
  ): Promise<ScoringResult> {
    const run = await this.stateStore.getRun(runId);
    if (!run) throw new Error(`Run '${runId}' not found.`);

    const scorers = options?.scorerSlug
      ? [
          Object.values(factory.scorers).find(
            (s) => s.slug === options.scorerSlug || s.name === options.scorerSlug,
          ),
        ].filter((s): s is ResolvedScorer => Boolean(s))
      : Object.values(factory.scorers);

    if (options?.scorerSlug && scorers.length === 0) {
      throw new Error(`Unknown scorer '${options.scorerSlug}' in factory '${factory.name}'.`);
    }
    const result: ScoringResult = { scores: [], missingScores: [] };
    if (scorers.length === 0) return result;

    const events = await this.stateStore.listEvents({ runId });
    const prompt =
      typeof run.inputs?.prompt === "string"
        ? run.inputs.prompt
        : run.title ?? `Run ${run.id}`;

    for (const scorer of scorers) {
      await this.evaluateAndPersist(result, scorer, prompt, events, {
        requestedFor: { run },
        ...(run.blueprintRunId ? { blueprintRunId: run.blueprintRunId } : {}),
        runId: run.id,
        ...(run.stageName ? { stageName: run.stageName } : {}),
        scopeLabel: `run ${run.id} (${run.workerName})`,
      });
    }
    return result;
  }

  async scoreCompletedTask(factory: CompiledFactory, blueprintRunId: string): Promise<ScoringResult> {
    const task = await this.stateStore.getBlueprintRun(blueprintRunId);
    const result: ScoringResult = { scores: [], missingScores: [] };
    if (!task) return result;

    const runs = await this.stateStore.listRunsForBlueprintRun(blueprintRunId);

    for (const scorer of Object.values(factory.scorers)) {
      if (scorer.samplingRate <= 0) continue;
      if (scorer.samplingRate < 100 && this.sampleRoll() >= scorer.samplingRate) {
        continue;
      }

      if (scorer.target.kind === "task") {
        const events = await this.stateStore.listEvents({ blueprintRunId });
        await this.evaluateAndPersist(result, scorer, task.prompt, events, {
          requestedFor: { task },
          blueprintRunId,
          scopeLabel: `task ${blueprintRunId}`,
        });
      } else if (scorer.target.kind === "stages") {
        const matchingRuns = runs.filter(
          (r) => r.stageName && scorer.target.kind === "stages" && scorer.target.stages.includes(r.stageName),
        );
        for (const run of matchingRuns) {
          const events = await this.stateStore.listEvents({ blueprintRunId, runId: run.id });
          await this.evaluateAndPersist(result, scorer, task.prompt, events, {
            requestedFor: { task },
            blueprintRunId,
            runId: run.id,
            stageName: run.stageName,
            scopeLabel: `stage '${run.stageName}' (run ${run.id})`,
          });
        }
      } else if (scorer.target.kind === "workers") {
        const matchingRuns = runs.filter(
          (r) => scorer.target.kind === "workers" && scorer.target.workers.includes(r.workerName),
        );
        for (const run of matchingRuns) {
          const events = await this.stateStore.listEvents({ blueprintRunId, runId: run.id });
          await this.evaluateAndPersist(result, scorer, task.prompt, events, {
            requestedFor: { task },
            blueprintRunId,
            runId: run.id,
            stageName: run.stageName,
            scopeLabel: `worker '${run.workerName}' (run ${run.id})`,
          });
        }
      }
    }

    return result;
  }

  private async evaluateAndPersist(
    result: ScoringResult,
    scorer: ResolvedScorer,
    taskPrompt: string,
    events: EventRecord[],
    meta: { requestedFor: RequestedFor; blueprintRunId?: string; runId?: string; stageName?: string; scopeLabel: string },
  ): Promise<void> {
    const transcript = renderTranscript(events);
    const verdict = await this.judge.grade({
      requestedFor: meta.requestedFor,
      scorer,
      taskPrompt,
      transcript,
      scopeLabel: meta.scopeLabel,
    });

    const target = {
      ...(meta.blueprintRunId ? { blueprintRunId: meta.blueprintRunId } : {}),
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.stageName ? { stageName: meta.stageName } : {}),
      scorerName: scorer.name,
    };
    if ("noScore" in verdict) {
      const missing: MissingScoreRecord = {
        ...target,
        ...(scorer.model ? { model: scorer.model } : {}),
        reason: verdict.noScore,
        createdAt: new Date().toISOString(),
      };
      await this.stateStore.saveMissingScore(missing);
      result.missingScores.push(missing);
      return;
    }

    const matchedLabel = scorer.labels.find((l) => l.value === verdict.label);
    if (!matchedLabel) {
      throw new Error(
        `Scorer '${scorer.name}' judge returned unknown label '${verdict.label}'. Allowed: ${scorer.labels
          .map((l) => l.value)
          .join(", ")}`,
      );
    }

    const record: ScoreRecord = {
      id: randomUUID(),
      ...target,
      label: matchedLabel.value,
      score: matchedLabel.score,
      passed: matchedLabel.score >= scorer.passingScore,
      rationale: verdict.rationale,
      ...(verdict.modelUsed ?? scorer.model
        ? { modelUsed: verdict.modelUsed ?? scorer.model }
        : {}),
      createdAt: new Date().toISOString(),
    };

    await this.stateStore.saveScore(record);
    result.scores.push(record);
  }
}
