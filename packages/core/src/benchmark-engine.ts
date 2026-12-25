import { randomUUID } from "node:crypto";
import type {
  BenchmarkRunRecord,
  BenchmarkTrialRecord,
  StateStore,
} from "@deepagentsdk/factory-protocol";
import type {
  CompiledFactory,
  ResolvedBenchmarkSuite,
  ResolvedScorer,
} from "@deepagentsdk/factory-spec";
import type { CloudAgentRunEngine } from "./cloud-agent-runner.ts";
import type { ScorerEngine } from "./scorer-engine.ts";

export interface BenchmarkConfigSummary {
  configName: string;
  total: number;
  passed: number;
  failed: number;
  /** Trials the model gave no grade. They count only in `total`, the time and the tokens. */
  unscored: number;
  /** Null, like `avgScore`, if no trial has a score. */
  passRate: number | null;
  avgScore: number | null;
  avgDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

export interface BenchmarkSuiteResult {
  benchmarkRun: BenchmarkRunRecord;
  trials: BenchmarkTrialRecord[];
  summaryByConfig: BenchmarkConfigSummary[];
}

export function summarizeBenchmarkTrials(
  trials: BenchmarkTrialRecord[],
): BenchmarkConfigSummary[] {
  const byConfig = new Map<string, BenchmarkTrialRecord[]>();
  for (const trial of trials) {
    const bucket = byConfig.get(trial.configName) ?? [];
    bucket.push(trial);
    byConfig.set(trial.configName, bucket);
  }

  const summaries: BenchmarkConfigSummary[] = [];
  for (const [configName, list] of byConfig.entries()) {
    const total = list.length;
    const passed = list.filter((t) => t.passed).length;
    const grades = list.flatMap((t) => (t.score === null ? [] : [t.score]));
    const avgScore = grades.length > 0 ? grades.reduce((sum, grade) => sum + grade, 0) / grades.length : null;
    const avgDurationMs =
      total > 0 ? Math.round(list.reduce((s, t) => s + t.durationMs, 0) / total) : 0;
    const totalInputTokens = list.reduce((s, t) => s + (t.usage?.inputTokens ?? 0), 0);
    const totalOutputTokens = list.reduce((s, t) => s + (t.usage?.outputTokens ?? 0), 0);

    summaries.push({
      configName,
      total,
      passed,
      failed: grades.length - passed,
      unscored: total - grades.length,
      passRate: grades.length > 0 ? passed / grades.length : null,
      avgScore,
      avgDurationMs,
      totalInputTokens,
      totalOutputTokens,
    });
  }

  return summaries;
}

function buildCorrectnessScorer(
  suite: ResolvedBenchmarkSuite,
  successCriteria: string,
): ResolvedScorer {
  return {
    slug: `${suite.slug}-correctness`,
    name: `${suite.name} Correctness`,
    rubric: [
      `Evaluate whether the agent satisfied the benchmark task's success criteria.`,
      "",
      "### Success Criteria",
      successCriteria,
    ].join("\n"),
    target: { kind: "task" },
    output: "classification",
    labels: [
      { value: "pass", score: 1.0, description: "All success criteria satisfied cleanly." },
      { value: "partial", score: 0.5, description: "Partially addressed; some criteria unmet." },
      { value: "fail", score: 0.0, description: "Failed to satisfy success criteria or errored." },
    ],
    passingScore: 1.0,
    samplingRate: 100,
    ...(suite.correctnessScorer?.model ? { model: suite.correctnessScorer.model } : {}),
    secrets: [],
    mcpServers: {},
  };
}

export interface BenchmarkEngineOptions {
  stateStore: StateStore;
  runEngine: CloudAgentRunEngine;
  scorerEngine: ScorerEngine;
  /** Optional harness override applied across trials (e.g. "mock" in local/CI mode). */
  forceHarnessType?: string;
}

/**
 * Executes Open Factory Spec v0.2.0 Benchmark Suites (`benchmarks/<suite>/suite.yaml`)
 * across the declared `configurations[] x tasks[]` matrix using CloudAgentRunEngine
 * and grades each trial against its `successCriteria` via the Correctness Scorer.
 */
export class BenchmarkEngine {
  private readonly stateStore: StateStore;
  private readonly runEngine: CloudAgentRunEngine;
  private readonly scorerEngine: ScorerEngine;
  private readonly forceHarnessType?: string;

  constructor(options: BenchmarkEngineOptions) {
    this.stateStore = options.stateStore;
    this.runEngine = options.runEngine;
    this.scorerEngine = options.scorerEngine;
    this.forceHarnessType = options.forceHarnessType;
  }

  async runSuite(
    factory: CompiledFactory,
    suiteSlug: string,
    opts?: { configFilter?: string[]; taskFilter?: string[] },
  ): Promise<BenchmarkSuiteResult> {
    const suite = factory.benchmarks[suiteSlug];
    if (!suite) {
      throw new Error(
        `Unknown benchmark suite '${suiteSlug}'. Available: ${
          Object.keys(factory.benchmarks).join(", ") || "none"
        }`,
      );
    }

    const benchmarkRunId = `bench-${randomUUID().slice(0, 8)}`;
    const createdAt = new Date().toISOString();
    const benchmarkRun: BenchmarkRunRecord = {
      id: benchmarkRunId,
      suiteSlug: suite.slug,
      suiteName: suite.name,
      factoryName: factory.name,
      status: "running",
      createdAt,
    };
    await this.stateStore.createBenchmarkRun(benchmarkRun);

    const configs = opts?.configFilter?.length
      ? suite.configurations.filter((c) => opts.configFilter!.includes(c.name))
      : suite.configurations;
    const tasks = opts?.taskFilter?.length
      ? suite.tasks.filter((t) => opts.taskFilter!.includes(t.slug))
      : suite.tasks;

    const trials: BenchmarkTrialRecord[] = [];
    const targetWorkerName =
      suite.target.kind === "worker" ? suite.target.worker : factory.foreman;

    try {
      for (const config of configs) {
        const workerOverride =
          config.workers.find((w) => w.worker === targetWorkerName) ?? config.workers[0];

        const harnessFromConfig =
          this.forceHarnessType ??
          (workerOverride?.execution.kind === "harness"
            ? workerOverride.execution.harness.type
            : undefined);
        const modelFromConfig =
          workerOverride?.execution.kind === "model"
            ? workerOverride.execution.model
            : workerOverride?.execution.harness.model;
        const reasoningFromConfig =
          workerOverride?.execution.kind === "harness"
            ? workerOverride.execution.harness.reasoningLevel
            : undefined;

        for (const task of tasks) {
          const startedMs = Date.now();
          const prompt = [
            `Benchmark Suite: ${suite.name} (${config.name})`,
            `Task: ${task.title}`,
            "",
            task.prompt,
            "",
            `Success Criteria:\n${task.successCriteria}`,
          ].join("\n");

          const created = await this.runEngine.enqueueRun(
            {
              prompt,
              title: `[${config.name}] ${task.title}`,
              worker: workerOverride?.worker ?? targetWorkerName,
              ...(harnessFromConfig ? { harness: harnessFromConfig } : {}),
              ...(modelFromConfig ? { model: modelFromConfig } : {}),
              ...(reasoningFromConfig ? { reasoningLevel: reasoningFromConfig } : {}),
              triggerSource: `benchmark:${suite.slug}:${config.name}`,
              externalRef: `${benchmarkRunId}:${config.name}:${task.slug}`,
              factory,
            },
            { deferWake: true },
          );

          const finishedRun = await this.runEngine.executeRun(created.run.id, "benchmark-runner");
          const durationMs = Math.max(1, Date.now() - startedMs);

          const events = await this.stateStore.listEvents({ runId: finishedRun.id });
          const transcript = events
            .map((e) => {
              const ev = e.event;
              if (ev.kind === "assistant_text") return `[assistant] ${ev.text}`;
              if (ev.kind === "error") {
                return `[${ev.fatal === false ? "warning" : "error"}:${ev.code}] ${ev.message}`;
              }
              if (ev.kind === "run_completed") return `[run_completed status=${ev.status}] ${ev.summary ?? ""}`;
              return `[${ev.kind}]`;
            })
            .join("\n");

          const correctnessScorer = buildCorrectnessScorer(suite, task.successCriteria);
          const verdict =
            finishedRun.status === "succeeded"
              ? await this.scorerEngine.gradeTranscript({
                  scorer: correctnessScorer,
                  taskPrompt: task.prompt,
                  transcript,
                  scopeLabel: `benchmark '${suite.slug}' (${config.name} / ${task.slug})`,
                })
              : {
                  label: "fail",
                  rationale: `Trial run ended with status='${finishedRun.status}'${
                    finishedRun.errorMessage ? `: ${finishedRun.errorMessage}` : ""
                  }`,
                };

          const label =
            "noScore" in verdict
              ? null
              : (correctnessScorer.labels.find((l) => l.value === verdict.label) ??
                correctnessScorer.labels[correctnessScorer.labels.length - 1]!);

          const trial: BenchmarkTrialRecord = {
            id: `trial-${randomUUID().slice(0, 8)}`,
            benchmarkRunId,
            suiteSlug: suite.slug,
            configName: config.name,
            taskSlug: task.slug,
            runId: finishedRun.id,
            status: finishedRun.status === "succeeded" ? "succeeded" : "failed",
            score: label && label.score,
            passed: label && label.score >= correctnessScorer.passingScore,
            rationale: "noScore" in verdict ? verdict.noScore : verdict.rationale,
            durationMs,
            ...(finishedRun.usage ? { usage: finishedRun.usage } : {}),
            createdAt: new Date().toISOString(),
          };
          await this.stateStore.saveBenchmarkTrial(trial);
          trials.push(trial);
        }
      }

      const finishedAt = new Date().toISOString();
      await this.stateStore.updateBenchmarkRun(benchmarkRunId, {
        status: "completed",
        finishedAt,
      });
      benchmarkRun.status = "completed";
      benchmarkRun.finishedAt = finishedAt;
    } catch (err) {
      const finishedAt = new Date().toISOString();
      await this.stateStore.updateBenchmarkRun(benchmarkRunId, {
        status: "failed",
        finishedAt,
      });
      throw err;
    }

    return {
      benchmarkRun,
      trials,
      summaryByConfig: summarizeBenchmarkTrials(trials),
    };
  }
}
