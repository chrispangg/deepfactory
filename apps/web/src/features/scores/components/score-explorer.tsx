"use client";

import { Award, CheckCircle2, CircleHelp, ExternalLink, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ScoresResponse } from "@/types/api";

interface ScoreExplorerProps {
  data: ScoresResponse | null;
  onInspectTask: (taskId: string, stageName?: string) => void;
}

export function ScoreExplorer({ data, onInspectTask }: ScoreExplorerProps) {
  const summary = data?.summary ?? {
    total: 0,
    passed: 0,
    failed: 0,
    passRate: null,
    avgScore: null,
  };
  const rows = data?.scores ?? [];
  const missingRows = data?.missingScores ?? [];

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-4 sm:p-6">
      <div>
        <h2 className="text-lg font-semibold text-zinc-100">Scorer Evaluations</h2>
        <p className="text-xs text-zinc-400">
          Post-run rubric evaluations across stages, workers, and full tasks defined in{" "}
          <span className="font-mono text-zinc-300">scorers/*/scorer.md</span>.
        </p>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Evaluations
            </CardTitle>
          </CardHeader>
          <CardContent className="font-mono text-2xl font-semibold text-zinc-100">
            {summary.total}
          </CardContent>
        </Card>
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Pass Rate
            </CardTitle>
          </CardHeader>
          <CardContent className="font-mono text-2xl font-semibold text-emerald-400">
            {summary.passRate !== null ? `${Math.round(summary.passRate * 100)}%` : "—"}
          </CardContent>
        </Card>
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Avg Score
            </CardTitle>
          </CardHeader>
          <CardContent className="font-mono text-2xl font-semibold text-zinc-100">
            {summary.avgScore !== null ? summary.avgScore.toFixed(2) : "—"}
          </CardContent>
        </Card>
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Failing
            </CardTitle>
          </CardHeader>
          <CardContent
            className={`font-mono text-2xl font-semibold ${
              summary.failed > 0 ? "text-rose-400" : "text-zinc-300"
            }`}
          >
            {summary.failed}
          </CardContent>
        </Card>
      </div>

      {/* Scores list */}
      {rows.length + missingRows.length === 0 ? (
        <Card className="border-dashed border-zinc-800 bg-zinc-950/60">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <Award className="mb-3 h-9 w-9 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-200">No scores persisted yet</p>
            <p className="mt-1 max-w-sm text-xs text-zinc-500">
              Complete a Blueprint task (including approving any open human gate) to trigger
              post-run scorers.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {missingRows.map(({ missing, taskPrompt }) => (
            <Card
              key={`${missing.runId ?? missing.taskId}/${missing.scorerName}`}
              className="border-zinc-800 bg-zinc-950"
            >
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <CircleHelp className="h-4 w-4 shrink-0 text-amber-300" />
                    <span className="text-sm font-medium text-zinc-100">{missing.scorerName}</span>
                    <Badge className="bg-amber-500/15 font-mono text-[10px] text-amber-300 hover:bg-amber-500/15">
                      NO SCORE
                    </Badge>
                    {missing.stageName && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        stage:{missing.stageName}
                      </Badge>
                    )}
                  </div>
                  <p className="break-words text-xs leading-relaxed text-zinc-300">{missing.reason}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-zinc-500">
                    <span>task={missing.taskId}</span>
                    {missing.model && <span>judge={missing.model}</span>}
                    <span className="break-words">{taskPrompt}</span>
                  </div>
                </div>
                {missing.taskId && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full shrink-0 text-xs sm:w-auto"
                    onClick={() => onInspectTask(missing.taskId!, missing.stageName)}
                  >
                    Inspect Task
                    <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
                  </Button>
                )}
              </CardContent>
            </Card>
          ))}
          {rows.map(({ score, taskPrompt }) => (
            <Card key={score.id} className="border-zinc-800 bg-zinc-950">
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {score.passed ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                    )}
                    <span className="text-sm font-medium text-zinc-100">{score.scorerName}</span>
                    <Badge
                      className={
                        score.passed
                          ? "bg-emerald-500/15 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/15"
                          : "bg-rose-500/15 font-mono text-[10px] text-rose-300 hover:bg-rose-500/15"
                      }
                    >
                      {score.passed ? "PASS" : "FAIL"} · {score.label} ({score.score.toFixed(2)})
                    </Badge>
                    {score.stageName && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        stage:{score.stageName}
                      </Badge>
                    )}
                  </div>
                  <p className="break-words text-xs leading-relaxed text-zinc-300">
                    {score.rationale}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-zinc-500">
                    {score.taskId ? <span>task={score.taskId}</span> : score.runId ? <span>run={score.runId}</span> : null}
                    {score.modelUsed && <span>judge={score.modelUsed}</span>}
                    <span className="break-words">{taskPrompt}</span>
                  </div>
                </div>
                {score.taskId && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full shrink-0 text-xs sm:w-auto"
                    onClick={() => onInspectTask(score.taskId!, score.stageName)}
                  >
                    Inspect Task
                    <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
                  </Button>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
