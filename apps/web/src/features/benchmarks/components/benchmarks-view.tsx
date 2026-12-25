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
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      {/* Header & Suites */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2.5 font-display text-[32px] leading-none tracking-wide text-foreground">
            <FlaskConical className="h-5 w-5 text-signal-text" aria-hidden />
            Benchmark suites &amp; matrix trials
          </h1>
          <p className="mt-2 text-xs text-muted-foreground">
            Compare worker configurations, models, and agents across repeatable Open Factory
            Spec benchmark tasks graded by the Correctness Scorer.
          </p>
        </div>
      </div>

      {/* Defined Suites */}
      <section className="space-y-2.5">
        <div className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
          Defined Suites ({suites.length})
        </div>
        {suites.length === 0 ? (
          <div className="space-y-1.5 rounded-[2px] border border-dashed border-border bg-card p-6 text-center">
            <p className="font-mono text-sm font-medium text-foreground">
              No benchmark suites in this factory
            </p>
            <p className="text-xs text-muted-foreground">
              Add a{" "}
              <code className="font-mono text-foreground">benchmarks/&lt;suite&gt;/suite.yaml</code>{" "}
              and task YAML files under <code className="font-mono text-foreground">tasks/</code> to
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
                  className="flex flex-col justify-between gap-3 rounded-[2px] border border-border bg-card p-4"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-semibold text-foreground">
                        {suite.name}
                      </span>
                      <Badge variant="outline">{suite.slug}</Badge>
                    </div>
                    {suite.description && (
                      <p className="text-xs text-muted-foreground">{suite.description}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pt-1 font-mono text-[11px] text-muted-foreground">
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
                      variant="default"
                      disabled={!canWrite || Boolean(runningSuiteSlug)}
                      title={canWrite ? undefined : "Your account has read-only access"}
                      onClick={() => void onRunSuite(suite.slug)}
                      className="h-8 px-3 text-xs font-semibold"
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
            <div className="flex items-center gap-2 font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <BarChart3 className="h-3.5 w-3.5" />
              Comparison Matrix ({activeResult.benchmarkRun.suiteName})
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {runs.map((r) => (
                <button
                  key={r.benchmarkRun.id}
                  type="button"
                  onClick={() => setSelectedBenchId(r.benchmarkRun.id)}
                  className={`rounded-[2px] border px-2.5 py-1 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal ${
                    r.benchmarkRun.id === activeResult.benchmarkRun.id
                      ? "border-signal bg-signal-surface text-signal-text"
                      : "border-border bg-card text-muted-foreground hover:text-foreground"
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
                className="space-y-2 rounded-[2px] border border-border bg-card p-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">
                    {summary.configName}
                  </span>
                  <Badge
                    className={
                      summary.passRate === null
                        ? "border-border bg-secondary text-muted-foreground"
                        : summary.passRate >= 0.8
                          ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
                          : summary.passRate >= 0.5
                            ? "border-status-warn/40 bg-status-warn-surface text-status-warn"
                            : "border-status-fail/50 bg-status-fail-surface text-status-fail"
                    }
                  >
                    {summary.passRate === null
                      ? "No scores"
                      : `${Math.round(summary.passRate * 100)}% pass (${summary.passed}/${summary.passed + summary.failed})`}
                  </Badge>
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
                  <div>
                    <div className="text-[10px] text-muted-foreground uppercase">Avg Score</div>
                    <div className="text-foreground">{summary.avgScore?.toFixed(2) ?? "—"}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-muted-foreground uppercase">Avg Latency</div>
                    <div className="text-foreground">{summary.avgDurationMs}ms</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-muted-foreground uppercase">Tokens</div>
                    <div className="text-foreground">
                      {(summary.totalInputTokens + summary.totalOutputTokens).toLocaleString()}
                    </div>
                  </div>
                </div>
                {summary.unscored ? (
                  <p className="font-mono text-[11px] text-status-warn">
                    {summary.unscored} without a score
                  </p>
                ) : null}
              </div>
            ))}
          </div>

          {/* Configuration x Task Matrix Table */}
          <div className="overflow-x-auto rounded-[2px] border border-border bg-card">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted font-mono text-[11px] text-muted-foreground uppercase">
                  <th className="px-4 py-2.5">Configuration</th>
                  {taskSlugs.map((slug) => (
                    <th key={slug} className="px-4 py-2.5">
                      {slug}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {configNames.map((cfg) => (
                  <tr key={cfg} className="hover:bg-secondary/40">
                    <td className="px-4 py-3 font-mono font-medium text-foreground">{cfg}</td>
                    {taskSlugs.map((slug) => {
                      const trial = activeResult.trials.find(
                        (t) => t.configName === cfg && t.taskSlug === slug,
                      );
                      if (!trial) {
                        return (
                          <td key={slug} className="px-4 py-3 font-mono text-muted-foreground">
                            —
                          </td>
                        );
                      }
                      return (
                        <td key={slug} className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => trial.runId && onInspectRun(trial.runId)}
                            className="flex flex-col items-start gap-1 rounded-[2px] border border-border bg-background px-2.5 py-1.5 text-left transition-colors hover:border-foreground focus-visible:ring-2 focus-visible:ring-signal focus-visible:outline-none"
                          >
                            <div className="flex items-center gap-1.5 font-mono text-[11px]">
                              {trial.score === null ? (
                                <CircleHelp className="h-3.5 w-3.5 text-status-warn" />
                              ) : trial.passed ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-status-ok" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5 text-status-fail" />
                              )}
                              {trial.score === null ? (
                                <span className="text-status-warn">NO SCORE</span>
                              ) : (
                                <span className={trial.passed ? "text-status-ok" : "text-status-fail"}>
                                  {trial.passed ? "PASS" : "FAIL"} ({trial.score.toFixed(2)})
                                </span>
                              )}
                            </div>
                            {trial.score === null && (
                              <span className="max-w-64 text-[11px] text-muted-foreground">
                                {trial.rationale}
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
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
