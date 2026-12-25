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
import { getAgentName, isPracticeAgent } from "@/lib/agents";
import { api } from "@/lib/api-client";
import { SAMPLE_SPEND_ANALYTICS, SAMPLE_WEBHOOK_DELIVERIES } from "@/lib/sample-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
      <div className="flex h-full items-center justify-center p-12 text-xs text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
        Loading spend analytics &amp; webhook telemetry...
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6 p-4 sm:p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <BarChart3 className="h-4 w-4 text-emerald-400" />
            Spend Analytics &amp; Webhook Telemetry
          </h1>
          <p className="mt-1 text-xs text-zinc-400">
            Token consumption, USD spend, worker/model breakdown, daily run volume, and webhook
            ingress deliveries across persisted runs.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={refreshing}
          onClick={() => void loadData(true)}
          className="h-8 border-zinc-700 bg-zinc-900 text-xs text-zinc-200 hover:bg-zinc-800"
        >
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/35 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              <span>Total Runs</span>
              <Activity className="h-3.5 w-3.5 text-zinc-500" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-mono text-2xl font-semibold text-zinc-100">
              {totals.totalRuns.toLocaleString()}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              <span className="text-emerald-400">{totals.succeeded} ok</span>
              <span className="text-zinc-600">·</span>
              <span className={totals.failed > 0 ? "text-rose-400" : "text-zinc-500"}>
                {totals.failed} fail
              </span>
              {totals.cancelled > 0 && (
                <>
                  <span className="text-zinc-600">·</span>
                  <span className="text-amber-400">{totals.cancelled} cancel</span>
                </>
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              <span>Success Rate</span>
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/80" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div
              className={`font-mono text-2xl font-semibold ${
                successRatePct === null
                  ? "text-zinc-400"
                  : successRatePct >= 80
                    ? "text-emerald-400"
                    : successRatePct >= 50
                      ? "text-amber-400"
                      : "text-rose-400"
              }`}
            >
              {successRatePct !== null ? `${successRatePct}%` : "—"}
            </div>
            <div className="font-mono text-[10px] text-zinc-500">
              {completedCount > 0
                ? `${totals.succeeded} of ${completedCount} terminal runs`
                : "No completed runs yet"}
            </div>
          </CardContent>
        </Card>

        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              <span>Total Tokens</span>
              <Cpu className="h-3.5 w-3.5 text-sky-400/80" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-mono text-2xl font-semibold text-zinc-100">
              {formatCompactNumber(totalTokens)}
            </div>
            <div className="font-mono text-[10px] text-zinc-500">
              {formatCompactNumber(totals.inputTokens)} in ·{" "}
              {formatCompactNumber(totals.outputTokens)} out
              {totals.cachedInputTokens > 0
                ? ` · ${formatCompactNumber(totals.cachedInputTokens)} cached`
                : ""}
            </div>
          </CardContent>
        </Card>

        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="pb-1">
            <CardTitle className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              <span>Total USD Spend</span>
              <Coins className="h-3.5 w-3.5 text-emerald-400" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-mono text-2xl font-semibold text-emerald-400">
              {formatUsd(totals.totalCostUsd)}
            </div>
            <div className="font-mono text-[10px] text-zinc-500">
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
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="border-b border-zinc-800/80 pb-3">
            <CardTitle className="flex items-center justify-between text-xs font-semibold text-zinc-200">
              <span className="inline-flex items-center gap-1.5">
                <Bot className="h-3.5 w-3.5 text-emerald-400" />
                Breakdown by Worker
              </span>
              <span className="font-mono text-[10px] font-normal text-zinc-500">
                {byWorker.length} worker{byWorker.length === 1 ? "" : "s"}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4">
            {byWorker.length === 0 ? (
              <p className="py-6 text-center text-xs text-zinc-500">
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
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="truncate font-mono font-medium text-zinc-100">
                            {w.workerName}
                          </span>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {w.runs} run{w.runs === 1 ? "" : "s"}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px]">
                          <span className="text-zinc-400">{formatCompactNumber(tok)} tok</span>
                          <span className="font-medium text-emerald-300">
                            {formatUsd(w.costUsd)}
                          </span>
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-900">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-emerald-600 to-emerald-400 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-zinc-500">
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
        <Card className="border-zinc-800 bg-zinc-950">
          <CardHeader className="border-b border-zinc-800/80 pb-3">
            <CardTitle className="flex items-center justify-between text-xs font-semibold text-zinc-200">
              <span className="inline-flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-sky-400" />
                Breakdown by Model &amp; Agent
              </span>
              <span className="font-mono text-[10px] font-normal text-zinc-500">
                {byModel.length} pair{byModel.length === 1 ? "" : "s"}
              </span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4">
            {byModel.length === 0 ? (
              <p className="py-6 text-center text-xs text-zinc-500">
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
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate font-mono font-medium text-zinc-100">
                            {describeModel(m)}
                          </span>
                          <Badge
                            variant="outline"
                            className="shrink-0 border-zinc-700 bg-zinc-900 font-mono text-[10px] text-sky-300"
                          >
                            {getAgentName(m.harnessType)}
                          </Badge>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px]">
                          <span className="text-zinc-400">{formatCompactNumber(tok)} tok</span>
                          <span className="font-medium text-emerald-300">
                            {formatUsd(m.costUsd)}
                          </span>
                        </div>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-900">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-sky-600 to-cyan-400 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-zinc-500">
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
      <Card className="border-zinc-800 bg-zinc-950">
        <CardHeader className="border-b border-zinc-800/80 pb-3">
          <CardTitle className="flex items-center justify-between text-xs font-semibold text-zinc-200">
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="h-3.5 w-3.5 text-emerald-400" />
              Daily Run Volume &amp; Spend
            </span>
            <span className="font-mono text-[10px] font-normal text-zinc-500">
              {byDay.length} active day{byDay.length === 1 ? "" : "s"}
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="p-4">
          {byDay.length === 0 ? (
            <p className="py-6 text-center text-xs text-zinc-500">
              Daily activity bars will appear here once runs are recorded.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex h-36 items-end gap-2 overflow-x-auto rounded-lg border border-zinc-800/70 bg-zinc-900/35 px-4 pt-6 pb-3">
                {byDay.map((d) => {
                  const barPct = Math.max(8, Math.round((d.runs / maxDayRuns) * 100));
                  return (
                    <div
                      key={d.date}
                      className="group flex min-w-[54px] flex-1 flex-col items-center justify-end gap-1.5 h-full"
                      title={`${d.date}: ${d.runs} run(s), ${d.tokens.toLocaleString()} tokens, ${formatUsd(d.costUsd)}`}
                    >
                      <span className="font-mono text-[10px] text-zinc-400 group-hover:text-emerald-300">
                        {d.runs}
                      </span>
                      <div className="flex w-full max-w-[44px] flex-1 items-end">
                        <div
                          className="w-full rounded-t bg-emerald-500/75 transition-colors group-hover:bg-emerald-400"
                          style={{ height: `${barPct}%` }}
                        />
                      </div>
                      <span className="font-mono text-[10px] text-zinc-500">
                        {d.date.slice(5)}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="overflow-x-auto rounded-lg border border-zinc-800/80">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-zinc-800 bg-zinc-900/60 font-mono text-[10px] uppercase text-zinc-400">
                      <th className="px-3 py-2">Date (UTC)</th>
                      <th className="px-3 py-2 text-right">Runs</th>
                      <th className="px-3 py-2 text-right">Tokens</th>
                      <th className="px-3 py-2 text-right">Spend</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-800/70 font-mono text-[11px]">
                    {[...byDay].reverse().slice(0, 10).map((d) => (
                      <tr key={d.date} className="hover:bg-zinc-900/35">
                        <td className="px-3 py-2 text-zinc-200">{d.date}</td>
                        <td className="px-3 py-2 text-right text-zinc-300">{d.runs}</td>
                        <td className="px-3 py-2 text-right text-zinc-400">
                          {d.tokens.toLocaleString()}
                        </td>
                        <td className="px-3 py-2 text-right text-emerald-300">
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
            <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
              <Webhook className="h-4 w-4 text-emerald-400" />
              Webhook Deliveries Inspector
            </h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Configured custom webhook endpoints from{" "}
              <span className="font-mono text-zinc-300">webhooks/*.yaml</span> and recent
              idempotency-tracked ingress deliveries.
            </p>
          </div>
          <Badge variant="outline" className="border-zinc-800 font-mono text-[11px] text-zinc-400">
            {webhookData?.totalDeliveries ?? 0} recorded deliver
            {(webhookData?.totalDeliveries ?? 0) === 1 ? "y" : "ies"}
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.35fr]">
          {/* Configured Webhooks */}
          <Card className="border-zinc-800 bg-zinc-950">
            <CardHeader className="border-b border-zinc-800/80 pb-3">
              <CardTitle className="flex items-center justify-between text-xs font-semibold text-zinc-200">
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                  Configured Webhooks
                </span>
                <span className="font-mono text-[10px] font-normal text-zinc-500">
                  {webhookData?.webhooks.length ?? 0} custom
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-2.5">
              {(webhookData?.webhooks.length ?? 0) === 0 ? (
                <div className="rounded-lg border border-dashed border-zinc-800 p-5 text-center text-xs text-zinc-500">
                  No custom webhooks configured in <span className="font-mono">webhooks/</span>.
                  Built-in GitHub ingress is available at{" "}
                  <span className="font-mono text-zinc-300">POST /webhooks/github</span>.
                </div>
              ) : (
                webhookData!.webhooks.map((wh) => (
                  <div
                    key={wh.name}
                    className="rounded-lg border border-zinc-800/90 bg-zinc-900/40 p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold text-zinc-100">
                        {wh.name}
                      </span>
                      <Badge
                        className={
                          wh.enabled
                            ? "bg-emerald-500/15 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/15"
                            : "bg-zinc-800 font-mono text-[10px] text-zinc-400 hover:bg-zinc-800"
                        }
                      >
                        {wh.enabled ? "enabled" : "disabled"}
                      </Badge>
                    </div>
                    <div className="rounded bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300/90">
                      POST {wh.endpointPath}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-zinc-400">
                      <span>
                        auth={wh.authMode}
                        {wh.signatureScheme ? ` (${wh.signatureScheme})` : ""}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <KeyRound className="h-2.5 w-2.5 text-zinc-500" />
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
          <Card className="border-zinc-800 bg-zinc-950">
            <CardHeader className="border-b border-zinc-800/80 pb-3">
              <CardTitle className="flex items-center justify-between text-xs font-semibold text-zinc-200">
                <span className="inline-flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-sky-400" />
                  Recent Recorded Deliveries
                </span>
                <span className="font-mono text-[10px] font-normal text-zinc-500">
                  webhook_deliveries
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {(webhookData?.deliveries.length ?? 0) === 0 ? (
                <div className="flex flex-col items-center justify-center p-8 text-center">
                  <XCircle className="mb-2 h-6 w-6 text-zinc-700" />
                  <p className="text-xs font-medium text-zinc-300">No webhook deliveries yet</p>
                  <p className="mt-1 max-w-xs text-[11px] text-zinc-500">
                    Verified deliveries sent to <span className="font-mono">/webhooks/:name</span>{" "}
                    or <span className="font-mono">/webhooks/github</span> are recorded here for
                    deduplication and auditability.
                  </p>
                </div>
              ) : (
                <div className="max-h-80 overflow-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-zinc-900/95">
                      <tr className="border-b border-zinc-800 font-mono text-[10px] uppercase text-zinc-400">
                        <th className="px-4 py-2">Webhook</th>
                        <th className="px-4 py-2">Delivery ID</th>
                        <th className="px-4 py-2 text-right">Received</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70 font-mono text-[11px]">
                      {webhookData!.deliveries.map((del) => (
                        <tr
                          key={`${del.webhookName}-${del.deliveryId}`}
                          className="hover:bg-zinc-900/40"
                        >
                          <td className="px-4 py-2.5">
                            <Badge
                              variant="outline"
                              className="border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                            >
                              {del.webhookName}
                            </Badge>
                          </td>
                          <td className="px-4 py-2.5 text-zinc-200">{del.deliveryId}</td>
                          <td className="px-4 py-2.5 text-right text-zinc-400">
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
