"use client";

import { Award, CheckCircle2, CircleHelp, ExternalLink, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ScoresResponse } from "@/types/api";

interface ScoreExplorerProps {
  data: ScoresResponse | null;
  onInspectTask: (blueprintRunId: string, stageName?: string) => void;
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
        <h2 className="font-display text-[32px] leading-none tracking-wide text-foreground">
          Scorer evaluations
        </h2>
        <p className="mt-2 text-xs text-muted-foreground">
          Post-run rubric evaluations across stages, workers, and full tasks defined in{" "}
          <span className="font-mono text-foreground">scorers/*/scorer.md</span>.
        </p>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Evaluations
            </CardTitle>
          </CardHeader>
          <CardContent className="font-display text-3xl leading-none text-foreground tabular-nums">
            {summary.total}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Pass Rate
            </CardTitle>
          </CardHeader>
          <CardContent className="font-display text-3xl leading-none text-status-ok tabular-nums">
            {summary.passRate !== null ? `${Math.round(summary.passRate * 100)}%` : "—"}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Avg Score
            </CardTitle>
          </CardHeader>
          <CardContent className="font-display text-3xl leading-none text-foreground tabular-nums">
            {summary.avgScore !== null ? summary.avgScore.toFixed(2) : "—"}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Failing
            </CardTitle>
          </CardHeader>
          <CardContent
            className={`font-display text-3xl leading-none tabular-nums ${
              summary.failed > 0 ? "text-status-fail" : "text-muted-foreground"
            }`}
          >
            {summary.failed}
          </CardContent>
        </Card>
      </div>

      {/* Scores list */}
      {rows.length + missingRows.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <Award className="mb-3 h-9 w-9 text-muted-foreground" />
            <p className="font-mono text-sm font-medium text-foreground">No scores persisted yet</p>
            <p className="mt-1 max-w-sm text-xs text-muted-foreground">
              Complete a Blueprint task (including approving any open human gate) to trigger
              post-run scorers.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {missingRows.map(({ missing, taskPrompt }) => (
            <Card key={`${missing.runId ?? missing.blueprintRunId}/${missing.scorerName}`}>
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <CircleHelp className="h-4 w-4 shrink-0 text-status-warn" />
                    <span className="font-mono text-sm font-medium text-foreground">
                      {missing.scorerName}
                    </span>
                    <Badge className="border-status-warn/40 bg-status-warn-surface text-status-warn">
                      NO SCORE
                    </Badge>
                    {missing.stageName && (
                      <Badge variant="outline">stage:{missing.stageName}</Badge>
                    )}
                  </div>
                  <p className="break-words text-xs leading-relaxed text-foreground">
                    {missing.reason}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                    <span>task={missing.blueprintRunId}</span>
                    {missing.model && <span>judge={missing.model}</span>}
                    <span className="break-words">{taskPrompt}</span>
                  </div>
                </div>
                {missing.blueprintRunId && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full shrink-0 text-xs sm:w-auto"
                    onClick={() => onInspectTask(missing.blueprintRunId!, missing.stageName)}
                  >
                    Inspect Task
                    <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
                  </Button>
                )}
              </CardContent>
            </Card>
          ))}
          {rows.map(({ score, taskPrompt }) => (
            <Card key={score.id}>
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {score.passed ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-status-ok" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 text-status-fail" />
                    )}
                    <span className="font-mono text-sm font-medium text-foreground">
                      {score.scorerName}
                    </span>
                    <Badge
                      className={
                        score.passed
                          ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
                          : "border-status-fail/50 bg-status-fail-surface text-status-fail"
                      }
                    >
                      {score.passed ? "PASS" : "FAIL"} · {score.label} ({score.score.toFixed(2)})
                    </Badge>
                    {score.stageName && (
                      <Badge variant="outline">stage:{score.stageName}</Badge>
                    )}
                  </div>
                  <p className="break-words text-xs leading-relaxed text-foreground">
                    {score.rationale}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                    {score.blueprintRunId ? (
                      <span>task={score.blueprintRunId}</span>
                    ) : score.runId ? (
                      <span>run={score.runId}</span>
                    ) : null}
                    {score.modelUsed && <span>judge={score.modelUsed}</span>}
                    <span className="break-words">{taskPrompt}</span>
                  </div>
                </div>
                {score.blueprintRunId && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full shrink-0 text-xs sm:w-auto"
                    onClick={() => onInspectTask(score.blueprintRunId!, score.stageName)}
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
