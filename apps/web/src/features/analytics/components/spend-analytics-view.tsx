"use client";

import {
  Activity,
  BarChart3,
  Bot,
  Calendar,
  CheckCircle2,
  Coins,
  Cpu,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Webhook,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getAgentName, isPracticeAgent } from "@/lib/agents";
import { api } from "@/lib/api-client";
import { SAMPLE_SPEND_ANALYTICS, SAMPLE_WEBHOOK_DELIVERIES } from "@/lib/sample-data";
import type { SpendAnalyticsResponse, WebhookDeliveriesResponse } from "@/types/api";

function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** The server groups runs that recorded no model under "default". */
function describeModel({ model, harnessType }: { model: string; harnessType: string }): string {
  if (isPracticeAgent(harnessType)) return "No model";
  return model === "default" ? "Model not known" : model;
}

interface SpendAnalyticsViewProps {
  isSampleMode?: boolean;
}

export function SpendAnalyticsView({ isSampleMode = false }: SpendAnalyticsViewProps) {
  const [analytics, setAnalytics] = useState<SpendAnalyticsResponse | null>(null);
  const [webhookData, setWebhookData] = useState<WebhookDeliveriesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (isManual = false) => {
      if (isManual) setRefreshing(true);
      if (isSampleMode) {
        setAnalytics(SAMPLE_SPEND_ANALYTICS);
        setWebhookData(SAMPLE_WEBHOOK_DELIVERIES);
        setError(null);
        setLoading(false);
        setRefreshing(false);
        return;
      }
      try {
        const [spendRes, webhooksRes] = await Promise.all([
          api.getSpendAnalytics(),
          api.listWebhookDeliveries(50),
        ]);
        setAnalytics(spendRes);
        setWebhookData(webhooksRes);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [isSampleMode],
  );

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const totals = analytics?.totals ?? {
    totalRuns: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalCostUsd: 0,
  };

  const totalTokens = totals.inputTokens + totals.outputTokens;
  const completedCount = totals.succeeded + totals.failed;
  const successRatePct =
    completedCount > 0 ? Math.round((totals.succeeded / completedCount) * 100) : null;

  const byWorker = analytics?.byWorker ?? [];
  const byModel = analytics?.byModel ?? [];
  const byDay = analytics?.byDay ?? [];

  const maxWorkerMetric = useMemo(() => {
    const maxCost = Math.max(...byWorker.map((w) => w.costUsd), 0);
    if (maxCost > 0) return { mode: "cost" as const, max: maxCost };
    const maxTok = Math.max(...byWorker.map((w) => w.inputTokens + w.outputTokens), 0);
    if (maxTok > 0) return { mode: "tokens" as const, max: maxTok };
    return { mode: "runs" as const, max: Math.max(...byWorker.map((w) => w.runs), 1) };
  }, [byWorker]);

  const maxModelMetric = useMemo(() => {
    const maxCost = Math.max(...byModel.map((m) => m.costUsd), 0);
    if (maxCost > 0) return { mode: "cost" as const, max: maxCost };
    const maxTok = Math.max(...byModel.map((m) => m.inputTokens + m.outputTokens), 0);
    if (maxTok > 0) return { mode: "tokens" as const, max: maxTok };
    return { mode: "runs" as const, max: Math.max(...byModel.map((m) => m.runs), 1) };
  }, [byModel]);

  const maxDayRuns = useMemo(() => Math.max(...byDay.map((d) => d.runs), 1), [byDay]);

  if (loading && !analytics) {
    return (
      <div className="flex h-full items-center justify-center p-12 font-mono text-xs text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-signal-text" />
        Loading spend analytics &amp; webhook telemetry...
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2.5 font-display text-[32px] leading-none tracking-wide text-foreground">
            <BarChart3 className="h-5 w-5 text-signal-text" aria-hidden />
            Spend analytics &amp; webhook telemetry
          </h1>
          <p className="mt-2 text-xs text-muted-foreground">
            Token consumption, USD spend, worker/model breakdown, daily run volume, and webhook
            ingress deliveries across persisted runs.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={refreshing}
          onClick={() => void loadData(true)}
          className="h-8 text-xs"
        >
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && (
        <div className="rounded-[2px] border border-status-fail/50 bg-status-fail-surface px-4 py-2.5 font-mono text-xs text-status-fail">
          {error}
        </div>
      )}

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <span>Total Runs</span>
              <Activity className="h-3.5 w-3.5 text-muted-foreground" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-display text-3xl leading-none text-foreground tabular-nums">
              {totals.totalRuns.toLocaleString()}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              <span className="text-status-ok">{totals.succeeded} ok</span>
              <span className="text-muted-foreground">·</span>
              <span className={totals.failed > 0 ? "text-status-fail" : "text-muted-foreground"}>
                {totals.failed} fail
              </span>
              {totals.cancelled > 0 && (
                <>
                  <span className="text-muted-foreground">·</span>
                  <span className="text-status-warn">{totals.cancelled} cancel</span>
                </>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <span>Success Rate</span>
              <CheckCircle2 className="h-3.5 w-3.5 text-status-ok" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div
              className={`font-display text-3xl leading-none tabular-nums ${
                successRatePct === null
                  ? "text-muted-foreground"
                  : successRatePct >= 80
                    ? "text-status-ok"
                    : successRatePct >= 50
                      ? "text-status-warn"
                      : "text-status-fail"
              }`}
            >
              {successRatePct !== null ? `${successRatePct}%` : "—"}
            </div>
            <div className="font-mono text-[10px] text-muted-foreground">
              {completedCount > 0
                ? `${totals.succeeded} of ${completedCount} terminal runs`
                : "No completed runs yet"}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <span>Total Tokens</span>
              <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-display text-3xl leading-none text-foreground tabular-nums">
              {formatCompactNumber(totalTokens)}
            </div>
            <div className="font-mono text-[10px] text-muted-foreground">
              {formatCompactNumber(totals.inputTokens)} in ·{" "}
              {formatCompactNumber(totals.outputTokens)} out
              {totals.cachedInputTokens > 0
                ? ` · ${formatCompactNumber(totals.cachedInputTokens)} cached`
                : ""}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              <span>Total USD Spend</span>
              <Coins className="h-3.5 w-3.5 text-signal-text" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-display text-3xl leading-none text-foreground tabular-nums">
              {formatUsd(totals.totalCostUsd)}
            </div>
            <div className="font-mono text-[10px] text-muted-foreground">
              {totals.totalRuns > 0
                ? `${formatUsd(totals.totalCostUsd / totals.totalRuns)} avg / run`
                : "No billed runs yet"}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Breakdowns: By Worker & By Model/Agent */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* By Worker */}
        <Card>
          <CardHeader className="border-b border-border pb-3">
            <CardTitle className="flex items-center justify-between font-mono text-xs font-semibold text-foreground uppercase">
              <span className="inline-flex items-center gap-1.5">
                <Bot className="h-3.5 w-3.5 text-muted-foreground" />
                Breakdown by Worker
              </span>
              <span className="font-mono text-[10px] font-normal text-muted-foreground">
                {byWorker.length} worker{byWorker.length === 1 ? "" : "s"}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4">
            {byWorker.length === 0 ? (
              <p className="py-6 text-center font-mono text-xs text-muted-foreground">
                Run a Blueprint task or Cloud Agent to populate worker metrics.
              </p>
            ) : (
              <div className="space-y-3.5">
                {byWorker.map((w) => {
                  const tok = w.inputTokens + w.outputTokens;
                  const metricVal =
                    maxWorkerMetric.mode === "cost"
                      ? w.costUsd
                      : maxWorkerMetric.mode === "tokens"
                        ? tok
                        : w.runs;
                  const pct = Math.max(4, Math.round((metricVal / maxWorkerMetric.max) * 100));
                  return (
                    <div key={w.workerName} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate font-mono font-medium text-foreground">
                            {w.workerName}
                          </span>
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {w.runs} run{w.runs === 1 ? "" : "s"}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px]">
                          <span className="text-muted-foreground">{formatCompactNumber(tok)} tok</span>
                          <span className="font-medium text-foreground">
                            {formatUsd(w.costUsd)}
                          </span>
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-[2px] bg-secondary">
                        <div
                          className="h-full bg-foreground transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span>
                          {w.succeeded} succeeded · {w.failed} failed
                        </span>
                        <span>
                          {formatCompactNumber(w.inputTokens)} in /{" "}
                          {formatCompactNumber(w.outputTokens)} out
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* By Model / Agent */}
        <Card>
          <CardHeader className="border-b border-border pb-3">
            <CardTitle className="flex items-center justify-between font-mono text-xs font-semibold text-foreground uppercase">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
                Breakdown by Model &amp; Agent
              </span>
              <span className="font-mono text-[10px] font-normal text-muted-foreground">
                {byModel.length} pair{byModel.length === 1 ? "" : "s"}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4">
            {byModel.length === 0 ? (
              <p className="py-6 text-center font-mono text-xs text-muted-foreground">
                No model or agent usage recorded yet.
              </p>
            ) : (
              <div className="space-y-3.5">
                {byModel.map((m) => {
                  const tok = m.inputTokens + m.outputTokens;
                  const metricVal =
                    maxModelMetric.mode === "cost"
                      ? m.costUsd
                      : maxModelMetric.mode === "tokens"
                        ? tok
                        : m.runs;
                  const pct = Math.max(4, Math.round((metricVal / maxModelMetric.max) * 100));
                  return (
                    <div key={`${m.model}-${m.harnessType}`} className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono font-medium text-foreground">
                            {describeModel(m)}
                          </span>
                          <Badge variant="outline" className="shrink-0">
                            {getAgentName(m.harnessType)}
                          </Badge>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px]">
                          <span className="text-muted-foreground">{formatCompactNumber(tok)} tok</span>
                          <span className="font-medium text-foreground">
                            {formatUsd(m.costUsd)}
                          </span>
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-[2px] bg-secondary">
                        <div
                          className="h-full bg-muted-foreground transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span>
                          {m.runs} run{m.runs === 1 ? "" : "s"}
                        </span>
                        <span>
                          {formatCompactNumber(m.inputTokens)} in /{" "}
                          {formatCompactNumber(m.outputTokens)} out
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Daily Volume & Spend Chart */}
      <Card>
        <CardHeader className="border-b border-border pb-3">
          <CardTitle className="flex items-center justify-between font-mono text-xs font-semibold text-foreground uppercase">
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
              Daily Run Volume &amp; Spend
            </span>
            <span className="font-mono text-[10px] font-normal text-muted-foreground">
              {byDay.length} active day{byDay.length === 1 ? "" : "s"}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-4">
          {byDay.length === 0 ? (
            <p className="py-6 text-center font-mono text-xs text-muted-foreground">
              Daily activity bars will appear here once runs are recorded.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex h-36 items-end gap-2 overflow-x-auto rounded-[2px] border border-border bg-muted px-4 pt-6 pb-3">
                {byDay.map((d) => {
                  const barPct = Math.max(8, Math.round((d.runs / maxDayRuns) * 100));
                  return (
                    <div
                      key={d.date}
                      className="group flex h-full min-w-[54px] flex-1 flex-col items-center justify-end gap-1.5"
                      title={`${d.date}: ${d.runs} run(s), ${d.tokens.toLocaleString()} tokens, ${formatUsd(d.costUsd)}`}
                    >
                      <span className="font-mono text-[10px] text-muted-foreground group-hover:text-signal-text">
                        {d.runs}
                      </span>
                      <div className="flex w-full max-w-[44px] flex-1 items-end">
                        <div
                          className="w-full rounded-t-[2px] bg-foreground transition-colors group-hover:bg-signal"
                          style={{ height: `${barPct}%` }}
                        />
                      </div>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {d.date.slice(5)}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="overflow-x-auto rounded-[2px] border border-border">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted font-mono text-[10px] text-muted-foreground uppercase">
                      <th className="px-3 py-2">Date (UTC)</th>
                      <th className="px-3 py-2 text-right">Runs</th>
                      <th className="px-3 py-2 text-right">Tokens</th>
                      <th className="px-3 py-2 text-right">Spend</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono text-[11px]">
                    {[...byDay].reverse().slice(0, 10).map((d) => (
                      <tr key={d.date} className="hover:bg-secondary/40">
                        <td className="px-3 py-2 text-foreground">{d.date}</td>
                        <td className="px-3 py-2 text-right text-foreground">{d.runs}</td>
                        <td className="px-3 py-2 text-right text-muted-foreground">
                          {d.tokens.toLocaleString()}
                        </td>
                        <td className="px-3 py-2 text-right text-foreground">
                          {formatUsd(d.costUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Webhook Deliveries Inspector */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 font-mono text-xs font-semibold tracking-wider text-foreground uppercase">
              <Webhook className="h-4 w-4 text-signal-text" />
              Webhook Deliveries Inspector
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Configured custom webhook endpoints from{" "}
              <span className="font-mono text-foreground">webhooks/*.yaml</span> and recent
              idempotency-tracked ingress deliveries.
            </p>
          </div>
          <Badge variant="outline">
            {webhookData?.totalDeliveries ?? 0} recorded deliver
            {(webhookData?.totalDeliveries ?? 0) === 1 ? "y" : "ies"}
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.35fr]">
          {/* Configured Webhooks */}
          <Card>
            <CardHeader className="border-b border-border pb-3">
              <CardTitle className="flex items-center justify-between font-mono text-xs font-semibold text-foreground uppercase">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground" />
                  Configured Webhooks
                </span>
                <span className="font-mono text-[10px] font-normal text-muted-foreground">
                  {webhookData?.webhooks.length ?? 0} custom
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2.5 p-4">
              {(webhookData?.webhooks.length ?? 0) === 0 ? (
                <div className="rounded-[2px] border border-dashed border-border p-5 text-center text-xs text-muted-foreground">
                  No custom webhooks configured in <span className="font-mono">webhooks/</span>.
                  Built-in GitHub ingress is available at{" "}
                  <span className="font-mono text-foreground">POST /webhooks/github</span>.
                </div>
              ) : (
                webhookData!.webhooks.map((wh) => (
                  <div
                    key={wh.name}
                    className="space-y-2 rounded-[2px] border border-border bg-background p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-foreground">
                        {wh.name}
                      </span>
                      <Badge
                        className={
                          wh.enabled
                            ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
                            : "border-border bg-secondary text-muted-foreground"
                        }
                      >
                        {wh.enabled ? "enabled" : "disabled"}
                      </Badge>
                    </div>
                    <div className="rounded-[2px] border border-border bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                      POST {wh.endpointPath}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-muted-foreground">
                      <span>
                        auth={wh.authMode}
                        {wh.signatureScheme ? ` (${wh.signatureScheme})` : ""}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <KeyRound className="h-2.5 w-2.5" />
                        {wh.secretName}
                      </span>
                      {wh.deliveryIdHeader && <span>id={wh.deliveryIdHeader}</span>}
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          {/* Recent Recorded Deliveries */}
          <Card>
            <CardHeader className="border-b border-border pb-3">
              <CardTitle className="flex items-center justify-between font-mono text-xs font-semibold text-foreground uppercase">
                <span className="inline-flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-muted-foreground" />
                  Recent Recorded Deliveries
                </span>
                <span className="font-mono text-[10px] font-normal text-muted-foreground">
                  webhook_deliveries
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {(webhookData?.deliveries.length ?? 0) === 0 ? (
                <div className="flex flex-col items-center justify-center p-8 text-center">
                  <XCircle className="mb-2 h-6 w-6 text-muted-foreground" />
                  <p className="font-mono text-xs font-medium text-foreground">
                    No webhook deliveries yet
                  </p>
                  <p className="mt-1 max-w-xs text-[11px] text-muted-foreground">
                    Verified deliveries sent to <span className="font-mono">/webhooks/:name</span>{" "}
                    or <span className="font-mono">/webhooks/github</span> are recorded here for
                    deduplication and auditability.
                  </p>
                </div>
              ) : (
                <div className="max-h-80 overflow-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-muted">
                      <tr className="border-b border-border font-mono text-[10px] text-muted-foreground uppercase">
                        <th className="px-4 py-2">Webhook</th>
                        <th className="px-4 py-2">Delivery ID</th>
                        <th className="px-4 py-2 text-right">Received</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border font-mono text-[11px]">
                      {webhookData!.deliveries.map((del) => (
                        <tr
                          key={`${del.webhookName}-${del.deliveryId}`}
                          className="hover:bg-secondary/40"
                        >
                          <td className="px-4 py-2.5">
                            <Badge variant="outline">{del.webhookName}</Badge>
                          </td>
                          <td className="px-4 py-2.5 text-foreground">{del.deliveryId}</td>
                          <td className="px-4 py-2.5 text-right text-muted-foreground">
                            {formatTimestamp(del.receivedAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </section>
    </div>
  );
}
