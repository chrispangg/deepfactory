"use client";

import {
  BarChart3,
  CheckCircle2,
  CircleHelp,
  Clock,
  FlaskConical,
  Loader2,
  Play,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { BenchmarksResponse } from "@/types/api";

interface BenchmarksViewProps {
  data: BenchmarksResponse | null;
  runningSuiteSlug: string | null;
  canWrite?: boolean;
  onRunSuite: (suiteSlug: string) => Promise<void>;
  onInspectRun: (runId: string) => void;
}

export function BenchmarksView({
  data,
  runningSuiteSlug,
  canWrite = true,
  onRunSuite,
  onInspectRun,
}: BenchmarksViewProps) {
  const [selectedBenchId, setSelectedBenchId] = useState<string | null>(null);

  const suites = data?.suites ?? [];
  const runs = data?.runs ?? [];
  const activeResult =
    runs.find((r) => r.benchmarkRun.id === selectedBenchId) ?? runs[0] ?? null;

  const taskSlugs = activeResult
    ? [...new Set(activeResult.trials.map((t) => t.taskSlug))]
    : [];
  const configNames = activeResult
    ? [...new Set(activeResult.trials.map((t) => t.configName))]
    : [];

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      {/* Header & Suites */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <FlaskConical className="h-4 w-4 text-emerald-400" />
            Benchmark Suites &amp; Matrix Trials
          </h1>
          <p className="mt-1 text-xs text-zinc-400">
            Compare worker configurations, models, and agents across repeatable Open Factory
            Spec benchmark tasks graded by the Correctness Scorer.
          </p>
        </div>
      </div>

      {/* Defined Suites */}
      <section className="space-y-2.5">
        <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
          Defined Suites ({suites.length})
        </div>
        {suites.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-6 text-center space-y-1.5">
            <p className="text-sm font-medium text-zinc-300">No benchmark suites in this factory</p>
            <p className="text-xs text-zinc-500">
              Add a <code className="font-mono text-zinc-300">benchmarks/&lt;suite&gt;/suite.yaml</code>{" "}
              and task YAML files under <code className="font-mono text-zinc-300">tasks/</code> to
              run model &amp; agent comparison matrices.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {suites.map((suite) => {
              const isRunning = runningSuiteSlug === suite.slug;
              return (
                <div
                  key={suite.slug}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-zinc-100">{suite.name}</span>
                      <Badge variant="outline" className="font-mono text-[10px] text-zinc-400">
                        {suite.slug}
                      </Badge>
                    </div>
                    {suite.description && (
                      <p className="text-xs text-zinc-400">{suite.description}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pt-1 font-mono text-[11px] text-zinc-400">
                      <span>{suite.configurations.length} config(s)</span>
                      <span>·</span>
                      <span>{suite.tasks.length} task(s)</span>
                      <span>·</span>
                      <span>{suite.configurations.length * suite.tasks.length} total trials</span>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      size="sm"
                      disabled={!canWrite || Boolean(runningSuiteSlug)}
                      title={canWrite ? undefined : "Your account has read-only access"}
                      onClick={() => void onRunSuite(suite.slug)}
                      className="h-8 bg-emerald-600 text-xs text-white hover:bg-emerald-500"
                    >
                      {isRunning ? (
                        <>
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          Running Matrix...
                        </>
                      ) : (
                        <>
                          <Play className="mr-1.5 h-3.5 w-3.5" />
                          Run Benchmark
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Persisted Benchmark Run History & Comparison Matrix */}
      {runs.length > 0 && activeResult && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              <BarChart3 className="h-3.5 w-3.5" />
              Comparison Matrix ({activeResult.benchmarkRun.suiteName})
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {runs.map((r) => (
                <button
                  key={r.benchmarkRun.id}
                  type="button"
                  onClick={() => setSelectedBenchId(r.benchmarkRun.id)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                    r.benchmarkRun.id === activeResult.benchmarkRun.id
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {r.benchmarkRun.id}
                </button>
              ))}
            </div>
          </div>

          {/* Per-Config Summary Cards */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {activeResult.summaryByConfig.map((summary) => (
              <div
                key={summary.configName}
                className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-2"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold text-zinc-100">
                    {summary.configName}
                  </span>
                  <Badge
                    className={`font-mono text-[10px] ${
                      summary.passRate === null
                        ? "bg-zinc-500/15 text-zinc-300"
                        : summary.passRate >= 0.8
                        ? "bg-emerald-500/15 text-emerald-300"
                        : summary.passRate >= 0.5
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-rose-500/15 text-rose-300"
                    }`}
                  >
                    {summary.passRate === null
                      ? "No scores"
                      : `${Math.round(summary.passRate * 100)}% pass (${summary.passed}/${summary.passed + summary.failed})`}
                  </Badge>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
                  <div>
                    <div className="text-[10px] text-zinc-500">Avg Score</div>
                    <div className="text-zinc-200">{summary.avgScore?.toFixed(2) ?? "—"}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">Avg Latency</div>
                    <div className="text-zinc-200">{summary.avgDurationMs}ms</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">Tokens</div>
                    <div className="text-zinc-200">
                      {(summary.totalInputTokens + summary.totalOutputTokens).toLocaleString()}
                    </div>
                  </div>
                </div>
                {summary.unscored ? (
                  <p className="text-[11px] text-amber-300">{summary.unscored} without a score</p>
                ) : null}
              </div>
            ))}
          </div>

          {/* Configuration x Task Matrix Table */}
          <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-900/70 font-mono text-[11px] text-zinc-400">
                  <th className="px-4 py-2.5">Configuration</th>
                  {taskSlugs.map((slug) => (
                    <th key={slug} className="px-4 py-2.5">
                      {slug}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/80">
                {configNames.map((cfg) => (
                  <tr key={cfg} className="hover:bg-zinc-900/30">
                    <td className="px-4 py-3 font-mono font-medium text-zinc-200">{cfg}</td>
                    {taskSlugs.map((slug) => {
                      const trial = activeResult.trials.find(
                        (t) => t.configName === cfg && t.taskSlug === slug,
                      );
                      if (!trial) {
                        return (
                          <td key={slug} className="px-4 py-3 font-mono text-zinc-600">
                            —
                          </td>
                        );
                      }
                      return (
                        <td key={slug} className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => trial.runId && onInspectRun(trial.runId)}
                            className="flex flex-col items-start gap-1 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-1.5 text-left hover:border-zinc-600"
                          >
                            <div className="flex items-center gap-1.5 font-mono text-[11px]">
                              {trial.score === null ? (
                                <CircleHelp className="h-3.5 w-3.5 text-amber-300" />
                              ) : trial.passed ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5 text-rose-400" />
                              )}
                              {trial.score === null ? (
                                <span className="text-amber-300">NO SCORE</span>
                              ) : (
                                <span className={trial.passed ? "text-emerald-300" : "text-rose-300"}>
                                  {trial.passed ? "PASS" : "FAIL"} ({trial.score.toFixed(2)})
                                </span>
                              )}
                            </div>
                            {trial.score === null && (
                              <span className="max-w-64 text-[11px] text-zinc-400">{trial.rationale}</span>
                            )}
                            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-zinc-500">
                              <Clock className="h-2.5 w-2.5" />
                              {trial.durationMs}ms
                            </span>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
