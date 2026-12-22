"use client";

import {
  Activity,
  AlertCircle,
  ArrowLeft,
  Award,
  Bot,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Cpu,
  ExternalLink,
  FileCode2,
  FileDiff,
  FilePlus2,
  GitBranch,
  GitPullRequest,
  Info,
  Layers,
  Loader2,
  Mail,
  MessageSquare,
  Network,
  PanelLeft,
  PauseCircle,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  User,
  Wrench,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import {
  getSampleRunDetail,
  getSampleRunDiff,
  getSampleRunEvents,
  getSampleRunFiles,
  SAMPLE_MODE_WRITE_NOTICE,
} from "@/lib/sample-data";
import { isSafeHttpUrl } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type {
  EventRecord,
  RunDetailResponse,
  RunDiffResponse,
  RunFilesResponse,
  RunRecord,
  RunSnapshotFileEntry,
} from "@/types/api";
import {
  formatCompactTokens,
  formatCostUsd,
  formatDuration,
  formatRelativeTime,
  getRepoLabel,
  getRunDurationMs,
  getRunTitle,
  getTotalTokens,
  isRunActive,
  isRunLive,
  RunSourceBadge,
  RunStatusPill,
  type RunsOverviewMode,
} from "../utils/run-utils";

interface CloudRunDetailViewProps {
  runId: string;
  runs: RunRecord[];
  nowMs: number;
  returnMode: RunsOverviewMode;
  isSampleMode?: boolean;
  onBack: () => void;
  onSelectRun: (runId: string) => void;
  onRefreshRuns: () => Promise<void>;
  onInspectTask?: (taskId: string, stageName?: string) => void;
}

type DetailSubTab = "conversation" | "diff" | "turns" | "details";
type EventFilterMode = "all" | "messages_tools" | "tools_only";

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  for (const key of ["command", "cmd", "path", "file_path", "filepath", "pattern", "query", "url"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      const val = obj[key].trim();
      return val.length > 72 ? `${val.slice(0, 69)}...` : val;
    }
  }
  const keys = Object.keys(obj);
  return keys.length > 0 ? keys.slice(0, 3).join(", ") : "";
}

function EventItem({ rec }: { rec: EventRecord }) {
  const ev = rec.event;
  switch (ev.kind) {
    case "user_message":
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-xl border border-emerald-500/30 bg-emerald-950/35 px-3.5 py-2.5 text-xs text-emerald-50">
            <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] text-emerald-300/80">
              <User className="h-3 w-3" />
              <span>{typeof ev.author === "string" ? ev.author : "user"}</span>
              <span className="text-zinc-500">·</span>
              <span>#{rec.seq}</span>
            </div>
            <p className="whitespace-pre-wrap leading-relaxed">{String(ev.content ?? "")}</p>
          </div>
        </div>
      );

    case "assistant_text":
      return (
        <div className="flex justify-start">
          <div className="max-w-[92%] rounded-xl border border-zinc-800 bg-zinc-900/80 px-3.5 py-2.5 text-xs text-zinc-100">
            <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] text-zinc-400">
              <Bot className="h-3 w-3 text-emerald-400" />
              <span>assistant</span>
              <span className="text-zinc-600">·</span>
              <span className="text-zinc-500">#{rec.seq}</span>
            </div>
            <p className="whitespace-pre-wrap leading-relaxed">{String(ev.text ?? "")}</p>
          </div>
        </div>
      );

    case "tool_use": {
      const preview = summarizeToolInput(ev.input);
      return (
        <details className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 px-3 py-2 text-xs">
          <summary className="flex cursor-pointer items-center gap-2 font-mono text-[11px] text-sky-300">
            <Wrench className="h-3 w-3 shrink-0" />
            <span className="font-semibold">{String(ev.name ?? "tool")}</span>
            {preview && <span className="truncate text-zinc-400">{preview}</span>}
            {typeof ev.callId === "string" && ev.callId && (
              <span className="ml-auto shrink-0 text-[10px] text-zinc-600">{ev.callId}</span>
            )}
          </summary>
          <pre className="mt-2 overflow-x-auto rounded bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-300">
            {JSON.stringify(ev.input ?? {}, null, 2)}
          </pre>
        </details>
      );
    }

    case "tool_result": {
      const output = String(ev.output ?? "");
      const firstLine = output.split(/\r?\n/)[0] ?? "";
      const summaryLine = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
      return (
        <details className="rounded-lg border border-zinc-800/70 bg-zinc-950/75 px-3 py-1.5 text-xs">
          <summary
            className={`flex cursor-pointer items-center gap-2 font-mono text-[11px] ${
              ev.isError ? "text-rose-300" : "text-zinc-400"
            }`}
          >
            <Terminal className="h-3 w-3 shrink-0" />
            <span className="shrink-0">
              tool result{ev.isError ? " (error)" : ""}
            </span>
            {summaryLine && <span className="truncate text-zinc-500">{summaryLine}</span>}
            {typeof ev.callId === "string" && ev.callId && (
              <span className="ml-auto shrink-0 text-[10px] text-zinc-600">{ev.callId}</span>
            )}
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-300">
            {output || "(empty output)"}
          </pre>
        </details>
      );
    }

    case "session_init":
      return (
        <div className="flex items-center gap-2 px-1 font-mono text-[10px] text-zinc-500">
          <Code2 className="h-3 w-3 text-sky-400/80" />
          <span>
            session started ({String(ev.harnessType ?? "")} · {String(ev.sessionId ?? "")}
            {ev.model ? ` · ${String(ev.model)}` : ""})
          </span>
        </div>
      );

    case "run_status":
      return (
        <div className="flex items-center gap-2 px-1 font-mono text-[10px] text-zinc-500">
          <Info className="h-3 w-3" />
          <span>
            status → {String(ev.status ?? "")}
            {ev.reason ? ` (${String(ev.reason)})` : ""}
          </span>
        </div>
      );

    case "usage": {
      const u = (ev.usage ?? {}) as { inputTokens?: number; outputTokens?: number; costUsd?: number };
      return (
        <div className="flex items-center gap-2 px-1 font-mono text-[10px] text-zinc-500">
          <Zap className="h-3 w-3 text-amber-400/70" />
          <span>
            usage: {(u.inputTokens ?? 0).toLocaleString()} in / {(u.outputTokens ?? 0).toLocaleString()} out
            {u.costUsd !== undefined ? ` · ${formatCostUsd(u.costUsd)}` : ""}
          </span>
        </div>
      );
    }

    case "gate_opened":
      return (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-amber-300">
            <ShieldAlert className="h-3.5 w-3.5" />
            Human Gate Opened: {String(ev.gateName ?? "")}
          </div>
          <p className="mt-1 whitespace-pre-wrap">{String(ev.prompt ?? "")}</p>
        </div>
      );

    case "gate_answered":
      return (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/25 px-3 py-2 text-xs text-emerald-200">
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-emerald-300">
            <CheckCircle2 className="h-3.5 w-3.5" />
            Gate Answered: {String(ev.gateName ?? "")} → {String(ev.answer ?? "")}
          </div>
          {typeof ev.note === "string" && ev.note && (
            <p className="mt-1 text-zinc-300">{ev.note}</p>
          )}
        </div>
      );

    case "run_completed":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 font-mono text-[11px] text-zinc-300">
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          <span>
            turn completed ({String(ev.status ?? "")})
            {ev.summary ? ` — ${String(ev.summary)}` : ""}
          </span>
        </div>
      );

    case "error":
      return (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-xs text-rose-200">
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold text-rose-300">
            <AlertCircle className="h-3.5 w-3.5" />
            {String(ev.code ?? "ERROR")}
          </div>
          <p className="mt-1 whitespace-pre-wrap">{String(ev.message ?? "")}</p>
        </div>
      );

    default:
      return null;
  }
}

function UnifiedDiffViewer({ diff }: { diff: RunDiffResponse | null }) {
  const [copied, setCopied] = useState(false);

  if (!diff || (!diff.unifiedDiff && diff.untrackedFiles.length === 0)) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center">
        <div className="max-w-sm space-y-2">
          <FileDiff className="mx-auto h-8 w-8 text-zinc-600" />
          <p className="text-sm font-medium text-zinc-300">No workspace diff captured yet</p>
          <p className="text-xs text-zinc-500">
            Attach a git repository when launching a Cloud Agent Run to inspect unified diffs,
            untracked files, and line stats after each turn.
          </p>
        </div>
      </div>
    );
  }

  const lines = diff.unifiedDiff ? diff.unifiedDiff.split("\n") : [];

  const handleCopyDiff = async () => {
    try {
      await navigator.clipboard.writeText(diff.unifiedDiff);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 font-mono text-xs">
        <div className="flex flex-wrap items-center gap-3 text-zinc-300">
          {diff.branchName && (
            <span className="inline-flex items-center gap-1 text-emerald-300">
              <GitBranch className="h-3.5 w-3.5" />
              {diff.branchName}
            </span>
          )}
          <span>{diff.stats.filesChanged} file(s) changed</span>
          <span className="text-emerald-400">+{diff.stats.insertions}</span>
          <span className="text-rose-400">-{diff.stats.deletions}</span>
        </div>
        <div className="flex items-center gap-2">
          {diff.headSha && (
            <span className="text-[11px] text-zinc-500">HEAD {diff.headSha.slice(0, 8)}</span>
          )}
          {diff.unifiedDiff && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 border-zinc-700 bg-zinc-950 px-2 text-[11px] text-zinc-300"
              onClick={() => void handleCopyDiff()}
            >
              {copied ? (
                <>
                  <Check className="mr-1 h-3 w-3 text-emerald-400" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="mr-1 h-3 w-3" />
                  Copy Patch
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {diff.untrackedFiles.length > 0 && (
        <div className="rounded-lg border border-emerald-500/25 bg-emerald-950/20 p-3">
          <div className="mb-1.5 font-mono text-[11px] font-medium text-emerald-300">
            New untracked files ({diff.untrackedFiles.length})
          </div>
          <ul className="space-y-0.5 font-mono text-xs text-emerald-200/90">
            {diff.untrackedFiles.map((f) => (
              <li key={f}>+ {f}</li>
            ))}
          </ul>
        </div>
      )}

      {lines.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 font-mono text-[11px] leading-5">
          {lines.map((line, i) => {
            let cls = "text-zinc-300";
            if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) {
              cls = "bg-zinc-900/90 font-semibold text-zinc-200";
            } else if (line.startsWith("@@")) {
              cls = "bg-sky-950/40 text-sky-300";
            } else if (line.startsWith("+")) {
              cls = "bg-emerald-950/35 text-emerald-300";
            } else if (line.startsWith("-")) {
              cls = "bg-rose-950/35 text-rose-300";
            }
            return (
              <div key={i} className={`flex whitespace-pre ${cls}`}>
                <span className="w-10 shrink-0 select-none border-r border-zinc-800/70 pr-2 text-right text-[10px] text-zinc-600">
                  {i + 1}
                </span>
                <span className="px-3">{line || " "}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function CloudRunDetailView({
  runId,
  runs,
  nowMs,
  returnMode,
  isSampleMode = false,
  onBack,
  onSelectRun,
  onRefreshRuns,
  onInspectTask,
}: CloudRunDetailViewProps) {
  const [subTab, setSubTab] = useState<DetailSubTab>("conversation");
  const [eventFilter, setEventFilter] = useState<EventFilterMode>("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const [showSwitcher, setShowSwitcher] = useState(false);
  const [detail, setDetail] = useState<RunDetailResponse | null>(null);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [diff, setDiff] = useState<RunDiffResponse | null>(null);
  const [snapshotFiles, setSnapshotFiles] = useState<RunFilesResponse | null>(null);
  const [selectedSnapshotPath, setSelectedSnapshotPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [streamConnected, setStreamConnected] = useState(false);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [scoring, setScoring] = useState(false);
  const [childPrompt, setChildPrompt] = useState("");
  const [spawningChild, setSpawningChild] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [sampleNotice, setSampleNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const onRefreshRunsRef = useRef(onRefreshRuns);
  onRefreshRunsRef.current = onRefreshRuns;

  const loadSelectedRun = useCallback(
    async (targetId: string) => {
      if (isSampleMode) {
        setDetail(getSampleRunDetail(targetId));
        setEvents(getSampleRunEvents(targetId));
        setDiff(getSampleRunDiff(targetId));
        setSnapshotFiles(getSampleRunFiles(targetId));
        setActionError(null);
        setLoading(false);
        return;
      }
      try {
        const [d, ev, df, fl] = await Promise.all([
          api.getRunDetail(targetId),
          api.getRunEvents(targetId),
          api.getRunDiff(targetId),
          api.getRunFiles(targetId).catch(() => null),
        ]);
        setDetail(d);
        setEvents(ev.events);
        setDiff(df);
        setSnapshotFiles(fl);
        setActionError(null);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [isSampleMode],
  );

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    setEvents([]);
    setDiff(null);
    setSnapshotFiles(null);
    setSelectedSnapshotPath(null);
    setSampleNotice(null);
    void loadSelectedRun(runId);
  }, [runId, loadSelectedRun]);

  // Per-run SSE stream for real-time events, tool calls, and status updates (live backend only)
  useEffect(() => {
    if (isSampleMode) {
      setStreamConnected(false);
      return;
    }
    const es = new EventSource(`/api/v1/runs/${encodeURIComponent(runId)}/stream`);
    const reload = () => {
      void loadSelectedRun(runId);
      void onRefreshRunsRef.current();
    };
    es.addEventListener("connected", () => setStreamConnected(true));
    es.addEventListener("event", (e) => {
      try {
        const msg = JSON.parse((e as MessageEvent).data) as {
          seq?: number;
          payload: EventRecord["event"];
          ts: string;
        };
        if (msg.seq !== undefined) {
          setEvents((prev) => {
            if (prev.some((p) => p.seq === msg.seq)) return prev;
            return [...prev, { seq: msg.seq!, runId, event: msg.payload, ts: msg.ts }];
          });
        }
        if (msg.payload?.kind === "run_status" || msg.payload?.kind === "run_completed") {
          reload();
        }
      } catch {
        // Ignore malformed SSE event
      }
    });
    es.addEventListener("run_updated", reload);
    es.addEventListener("message_updated", reload);
    es.onerror = () => setStreamConnected(false);
    return () => {
      setStreamConnected(false);
      es.close();
    };
  }, [isSampleMode, runId, loadSelectedRun]);

  useEffect(() => {
    if (autoScroll && subTab === "conversation") {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [events.length, autoScroll, subTab]);

  const activeRun = detail?.run ?? runs.find((r) => r.id === runId) ?? null;

  const currentIdx = useMemo(() => runs.findIndex((r) => r.id === runId), [runs, runId]);
  const prevRun = currentIdx > 0 ? runs[currentIdx - 1] : null;
  const nextRun = currentIdx >= 0 && currentIdx < runs.length - 1 ? runs[currentIdx + 1] : null;

  const visibleEvents = useMemo(() => {
    return events.filter((rec) => {
      const k = rec.event.kind;
      if (eventFilter === "tools_only") {
        return k === "tool_use" || k === "tool_result" || k === "error";
      }
      if (eventFilter === "messages_tools") {
        return (
          k === "user_message" ||
          k === "assistant_text" ||
          k === "tool_use" ||
          k === "tool_result" ||
          k === "gate_opened" ||
          k === "gate_answered" ||
          k === "error"
        );
      }
      return true;
    });
  }, [events, eventFilter]);

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(runId);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1600);
    } catch {
      // Clipboard may be unavailable
    }
  };

  const handleFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRun || !followUpText.trim()) return;
    if (isSampleMode) {
      setSampleNotice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setSendingFollowUp(true);
    setActionError(null);
    try {
      await api.sendRunFollowUp(activeRun.id, {
        content: followUpText.trim(),
        author: "web-user",
      });
      setFollowUpText("");
      await Promise.all([loadSelectedRun(activeRun.id), onRefreshRuns()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingFollowUp(false);
    }
  };

  const handleCancel = async () => {
    if (!activeRun) return;
    if (isSampleMode) {
      setSampleNotice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setCancelling(true);
    setActionError(null);
    try {
      await api.cancelRun(activeRun.id);
      await Promise.all([loadSelectedRun(activeRun.id), onRefreshRuns()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  };

  const handleInterrupt = async () => {
    if (!activeRun) return;
    if (isSampleMode) {
      setSampleNotice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setInterrupting(true);
    setActionError(null);
    try {
      await api.interruptRun(activeRun.id);
      await Promise.all([loadSelectedRun(activeRun.id), onRefreshRuns()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setInterrupting(false);
    }
  };

  const handleScoreRun = async () => {
    if (!activeRun) return;
    if (isSampleMode) {
      setSampleNotice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setScoring(true);
    setActionError(null);
    try {
      await api.scoreRun(activeRun.id);
      await loadSelectedRun(activeRun.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setScoring(false);
    }
  };

  const handleSpawnChild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRun || !childPrompt.trim()) return;
    if (isSampleMode) {
      setSampleNotice(SAMPLE_MODE_WRITE_NOTICE);
      return;
    }
    setSpawningChild(true);
    setActionError(null);
    try {
      const res = await api.spawnChildRun(activeRun.id, { prompt: childPrompt.trim() });
      setChildPrompt("");
      await Promise.all([loadSelectedRun(activeRun.id), onRefreshRuns()]);
      onSelectRun(res.run.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSpawningChild(false);
    }
  };

  const handlePrefillRetry = () => {
    if (!activeRun) return;
    const errSummary = activeRun.errorMessage
      ? `The previous turn failed with: "${activeRun.errorMessage}". Please diagnose the root cause and fix it.`
      : "Please retry the previous step, verify all checks pass, and summarize the result.";
    setFollowUpText(errSummary);
    setSubTab("conversation");
    window.setTimeout(() => composerRef.current?.focus(), 50);
  };

  const repoLabel = activeRun ? getRepoLabel(activeRun) : null;
  const branch =
    activeRun?.gitOutcome?.branchName ??
    activeRun?.repoSpec?.workingBranch ??
    activeRun?.repoSpec?.baseBranch;
  const duration = activeRun ? formatDuration(getRunDurationMs(activeRun, nowMs)) : "—";
  const totalTokens = activeRun ? getTotalTokens(activeRun) : 0;
  const cost = formatCostUsd(activeRun?.usage?.costUsd);
  const live = activeRun ? isRunLive(activeRun.status) : false;
  const active = activeRun ? isRunActive(activeRun.status) : false;

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Optional Compact Quick-Switcher Rail */}
      {showSwitcher && (
        <aside className="hidden w-[270px] shrink-0 flex-col border-r border-zinc-800/90 bg-zinc-950 lg:flex">
          <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2">
            <span className="font-mono text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              All Runs ({runs.length})
            </span>
            <button
              type="button"
              onClick={() => setShowSwitcher(false)}
              className="text-[11px] text-zinc-500 hover:text-zinc-200"
            >
              hide
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
            {runs.map((r) => {
              const selected = r.id === runId;
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => onSelectRun(r.id)}
                  className={`w-full rounded-lg border p-2 text-left transition-colors ${
                    selected
                      ? "border-emerald-500/45 bg-zinc-900"
                      : "border-zinc-800/80 bg-zinc-950 hover:border-zinc-700 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-mono text-[10px] text-zinc-400">{r.id}</span>
                    <RunStatusPill status={r.status} compact />
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] font-medium text-zinc-200">
                    {getRunTitle(r)}
                  </p>
                </button>
              );
            })}
          </div>
        </aside>
      )}

      {/* Main Focused Detail Workspace */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-zinc-950">
        {/* Top Breadcrumb & Navigation Bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/35 px-4 py-2">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-zinc-300 hover:text-white"
              onClick={onBack}
            >
              <ArrowLeft className="mr-1.5 h-3.5 w-3.5" />
              Back to {returnMode === "kanban" ? "Kanban" : "List"}
            </Button>
            <span className="text-zinc-700">/</span>
            <button
              type="button"
              onClick={() => void handleCopyId()}
              className="inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900/80 px-2 py-0.5 font-mono text-[11px] text-zinc-200 hover:border-zinc-700"
              title="Copy run ID"
            >
              <span>{runId}</span>
              {copiedId ? (
                <Check className="h-3 w-3 text-emerald-400" />
              ) : (
                <Copy className="h-3 w-3 text-zinc-500" />
              )}
            </button>
            <span
              className={`hidden sm:inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                isSampleMode
                  ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                  : streamConnected
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-zinc-800 bg-zinc-900 text-zinc-500"
              }`}
            >
              <Activity className="h-2.5 w-2.5" />
              {isSampleMode ? "Sample snapshot" : streamConnected ? "Stream live" : "Syncing"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant={showSwitcher ? "secondary" : "ghost"}
              className="hidden h-7 px-2 text-[11px] text-zinc-300 lg:inline-flex"
              onClick={() => setShowSwitcher((v) => !v)}
            >
              <PanelLeft className="mr-1.5 h-3.5 w-3.5" />
              Runs Rail
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-zinc-400 hover:text-zinc-100"
              aria-label="Refresh run detail"
              onClick={() => void loadSelectedRun(runId)}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
            <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-900/70">
              <button
                type="button"
                disabled={!prevRun}
                onClick={() => prevRun && onSelectRun(prevRun.id)}
                aria-label="Previous run"
                className="flex h-7 w-7 items-center justify-center text-zinc-300 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!nextRun}
                onClick={() => nextRun && onSelectRun(nextRun.id)}
                aria-label="Next run"
                className="flex h-7 w-7 items-center justify-center border-l border-zinc-800 text-zinc-300 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>

        {!activeRun && loading ? (
          <div className="flex flex-1 items-center justify-center text-xs text-zinc-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
            Loading run {runId}...
          </div>
        ) : !activeRun ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <AlertCircle className="h-8 w-8 text-zinc-600" />
            <p className="text-sm font-medium text-zinc-200">Run {runId} could not be loaded</p>
            <Button size="sm" variant="outline" onClick={onBack}>
              Return to {returnMode === "kanban" ? "Kanban" : "List"}
            </Button>
          </div>
        ) : (
          <>
            {/* Hero Run Header & Telemetry Strip */}
            <div className="shrink-0 space-y-3 border-b border-zinc-800/90 px-4 py-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-zinc-100 sm:text-base">
                      {getRunTitle(activeRun)}
                    </h2>
                    <RunStatusPill status={activeRun.status} />
                    <RunSourceBadge run={activeRun} />
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400">
                    {activeRun.triggerSource && <span>trigger={activeRun.triggerSource}</span>}
                    {activeRun.parentRunId && (
                      <>
                        <span>·</span>
                        <button
                          type="button"
                          onClick={() => onSelectRun(activeRun.parentRunId!)}
                          className="text-violet-300 hover:underline"
                        >
                          parent:{activeRun.parentRunId}
                        </button>
                      </>
                    )}
                    {activeRun.taskId && onInspectTask && (
                      <>
                        <span>·</span>
                        <button
                          type="button"
                          onClick={() => onInspectTask(activeRun.taskId!, activeRun.stageName)}
                          className="text-cyan-300 hover:underline"
                        >
                          blueprint task:{activeRun.taskId}
                          {activeRun.stageName ? ` @ ${activeRun.stageName}` : ""}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Action Buttons */}
                <div className="flex flex-wrap items-center gap-2">
                  {isSafeHttpUrl(activeRun.gitOutcome?.prUrl) && (
                    <a
                      href={activeRun.gitOutcome.prUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-purple-500/35 bg-purple-500/15 px-3 text-xs font-medium text-purple-200 hover:bg-purple-500/25"
                    >
                      <GitPullRequest className="h-3.5 w-3.5" />
                      PR #{activeRun.gitOutcome.prNumber ?? ""}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}

                  {activeRun.status === "paused_on_gate" && activeRun.taskId && onInspectTask && (
                    <Button
                      size="sm"
                      className="h-8 bg-amber-500 text-xs font-medium text-zinc-950 hover:bg-amber-400"
                      onClick={() => onInspectTask(activeRun.taskId!, activeRun.stageName)}
                    >
                      <ShieldAlert className="mr-1.5 h-3.5 w-3.5" />
                      Review Gate
                    </Button>
                  )}

                  {(activeRun.status === "succeeded" || activeRun.status === "failed") && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={scoring}
                      onClick={() => void handleScoreRun()}
                      className="h-8 border-zinc-700 bg-zinc-900 text-xs text-zinc-200 hover:bg-zinc-800"
                    >
                      {scoring ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Award className="mr-1.5 h-3.5 w-3.5 text-amber-400" />
                      )}
                      Score Run
                    </Button>
                  )}

                  {activeRun.status === "running" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={interrupting}
                      onClick={() => void handleInterrupt()}
                      className="h-8 border-amber-500/40 bg-amber-500/10 text-xs text-amber-200 hover:bg-amber-500/20"
                    >
                      {interrupting ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <PauseCircle className="mr-1.5 h-3.5 w-3.5" />
                      )}
                      Interrupt Turn
                    </Button>
                  )}

                  {active && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={cancelling}
                      onClick={() => void handleCancel()}
                      className="h-8 border-rose-500/40 text-xs text-rose-300 hover:bg-rose-950/60 hover:text-rose-200"
                    >
                      {cancelling ? (
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Square className="mr-1.5 h-3 w-3" />
                      )}
                      Cancel Run
                    </Button>
                  )}
                </div>
              </div>

              {/* Compact Telemetry Grid */}
              <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 px-3 py-2">
                  <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                    <Cpu className="h-3 w-3" />
                    Runtime
                  </div>
                  <div className="mt-1 truncate font-mono text-xs text-zinc-100">
                    {activeRun.workerName} · {activeRun.harnessType}
                  </div>
                  <div className="truncate font-mono text-[10px] text-zinc-400">
                    {activeRun.model ?? "default model"}
                    {activeRun.reasoningLevel ? ` (${activeRun.reasoningLevel})` : ""}
                  </div>
                </div>

                <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 px-3 py-2">
                  <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                    <Clock className="h-3 w-3" />
                    Timing
                  </div>
                  <div
                    className={`mt-1 font-mono text-xs font-medium ${
                      live ? "text-sky-300" : "text-zinc-100"
                    }`}
                  >
                    {duration}
                    {live ? " (live)" : ""}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-1.5 font-mono text-[10px] leading-snug text-zinc-400">
                    <span>started {formatRelativeTime(activeRun.startedAt, nowMs)}</span>
                    {activeRun.finishedAt && (
                      <span>· ended {formatRelativeTime(activeRun.finishedAt, nowMs)}</span>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 px-3 py-2">
                  <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                    <GitBranch className="h-3 w-3" />
                    Workspace
                  </div>
                  <div className="mt-1 truncate font-mono text-xs text-zinc-100">
                    {repoLabel ?? "Scratch sandbox"}
                  </div>
                  <div className="flex items-center gap-2 truncate font-mono text-[10px] text-zinc-400">
                    {branch && <span className="truncate text-emerald-300/90">{branch}</span>}
                    {activeRun.gitOutcome && activeRun.gitOutcome.filesChanged > 0 && (
                      <span className="shrink-0">
                        <span className="text-emerald-400">+{activeRun.gitOutcome.insertions}</span>
                        /<span className="text-rose-400">-{activeRun.gitOutcome.deletions}</span>
                      </span>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/45 px-3 py-2">
                  <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider text-zinc-500">
                    <Zap className="h-3 w-3" />
                    Usage
                  </div>
                  <div className="mt-1 font-mono text-xs text-zinc-100">
                    {totalTokens > 0 ? `${formatCompactTokens(totalTokens)} tokens` : "No usage yet"}
                    {cost ? <span className="ml-1.5 text-emerald-400">{cost}</span> : null}
                  </div>
                  <div className="truncate font-mono text-[10px] text-zinc-400">
                    {activeRun.usage
                      ? `${activeRun.usage.inputTokens.toLocaleString()} in / ${activeRun.usage.outputTokens.toLocaleString()} out`
                      : `${detail?.messages.length ?? 0} turn(s) · ${events.length} event(s)`}
                  </div>
                </div>
              </div>

              {/* Error Diagnostics Banner */}
              {activeRun.status === "failed" && (activeRun.errorMessage || activeRun.errorCode) && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-xs text-rose-200">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <div>
                      <span className="font-mono font-semibold text-rose-300">
                        {activeRun.errorCode ?? "RUN_FAILED"}
                      </span>
                      {activeRun.errorMessage && (
                        <p className="mt-0.5 text-rose-100/90">{activeRun.errorMessage}</p>
                      )}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 border-rose-500/40 bg-rose-950/60 text-[11px] text-rose-200 hover:bg-rose-900/60"
                    onClick={handlePrefillRetry}
                  >
                    Prefill Retry Follow-Up
                  </Button>
                </div>
              )}

              {/* Paused on Human Gate Banner */}
              {activeRun.status === "paused_on_gate" && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-100">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
                    <span>
                      This run is checkpointed and waiting on an open human gate before it can
                      resume.
                    </span>
                  </div>
                  {activeRun.taskId && onInspectTask && (
                    <Button
                      size="sm"
                      className="h-7 bg-amber-500 text-[11px] font-medium text-zinc-950 hover:bg-amber-400"
                      onClick={() => onInspectTask(activeRun.taskId!, activeRun.stageName)}
                    >
                      Open Gate in Blueprint
                    </Button>
                  )}
                </div>
              )}
            </div>

            {/* Detail Sub-Tabs */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-4 py-1.5">
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant={subTab === "conversation" ? "secondary" : "ghost"}
                  className="h-7 px-3 text-xs"
                  onClick={() => setSubTab("conversation")}
                >
                  <MessageSquare className="mr-1.5 h-3.5 w-3.5" />
                  Conversation
                  <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                    ({events.length})
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant={subTab === "diff" ? "secondary" : "ghost"}
                  className="h-7 px-3 text-xs"
                  onClick={() => setSubTab("diff")}
                >
                  <FileDiff className="mr-1.5 h-3.5 w-3.5" />
                  Diff
                  {diff && diff.stats.filesChanged > 0 && (
                    <span className="ml-1.5 font-mono text-[10px] text-emerald-400">
                      ({diff.stats.filesChanged})
                    </span>
                  )}
                </Button>
                <Button
                  size="sm"
                  variant={subTab === "turns" ? "secondary" : "ghost"}
                  className="h-7 px-3 text-xs"
                  onClick={() => setSubTab("turns")}
                >
                  <Layers className="mr-1.5 h-3.5 w-3.5" />
                  Turns &amp; Agents
                  <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                    ({detail?.messages.length ?? 0})
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant={subTab === "details" ? "secondary" : "ghost"}
                  className="h-7 px-3 text-xs"
                  onClick={() => setSubTab("details")}
                >
                  <Info className="mr-1.5 h-3.5 w-3.5" />
                  Metadata
                </Button>
              </div>

              {subTab === "conversation" && (
                <div className="flex items-center gap-1.5">
                  <div className="flex items-center rounded-md border border-zinc-800 bg-zinc-900/70 p-0.5 text-[11px]">
                    {(
                      [
                        ["all", "All"],
                        ["messages_tools", "Chat & Tools"],
                        ["tools_only", "Tools"],
                      ] as Array<[EventFilterMode, string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setEventFilter(mode)}
                        className={`rounded px-2 py-0.5 transition-colors ${
                          eventFilter === mode
                            ? "bg-zinc-800 font-medium text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setAutoScroll((v) => !v)}
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                      autoScroll
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                        : "border-zinc-800 bg-zinc-900 text-zinc-400"
                    }`}
                  >
                    auto-scroll:{autoScroll ? "on" : "off"}
                  </button>
                </div>
              )}
            </div>

            {sampleNotice && (
              <div className="flex shrink-0 items-center justify-between border-b border-amber-500/30 bg-amber-950/35 px-4 py-1.5 text-xs text-amber-100">
                <span>{sampleNotice}</span>
                <button
                  type="button"
                  onClick={() => setSampleNotice(null)}
                  className="font-mono text-[10px] text-amber-300 hover:text-white"
                >
                  dismiss
                </button>
              </div>
            )}

            {actionError && (
              <div className="shrink-0 border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
                {actionError}
              </div>
            )}

            {/* Sub-Tab Content */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {subTab === "conversation" && (
                <div className="mx-auto max-w-4xl space-y-3 p-4">
                  {visibleEvents.length === 0 ? (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-8 text-center text-xs text-zinc-400">
                      {events.length === 0
                        ? "Waiting for agent events..."
                        : "No events match the selected filter."}
                    </div>
                  ) : (
                    visibleEvents.map((ev) => <EventItem key={`${ev.seq}-${ev.ts}`} rec={ev} />)
                  )}
                  <div ref={transcriptEndRef} />
                </div>
              )}

              {subTab === "diff" && (
                <div className="space-y-4">
                  <UnifiedDiffViewer diff={diff} />
                  {snapshotFiles && snapshotFiles.files.length > 0 && (
                    <div className="mx-auto max-w-5xl px-4 pb-6">
                      <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
                        <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2.5">
                          <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                            <FileCode2 className="h-3.5 w-3.5 text-emerald-400" />
                            Snapshot File Browser ({snapshotFiles.files.length})
                          </div>
                          <span className="font-mono text-[10px] text-zinc-500">
                            {snapshotFiles.snapshotKey}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 divide-y divide-zinc-800/80 md:grid-cols-3 md:divide-x md:divide-y-0">
                          <div className="max-h-72 overflow-y-auto p-2 space-y-1">
                            {snapshotFiles.files.map((file: RunSnapshotFileEntry) => {
                              const activeFile =
                                (selectedSnapshotPath ?? snapshotFiles.files[0]?.path) ===
                                file.path;
                              return (
                                <button
                                  key={file.path}
                                  type="button"
                                  onClick={() => setSelectedSnapshotPath(file.path)}
                                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${
                                    activeFile
                                      ? "bg-emerald-500/15 text-emerald-300"
                                      : "text-zinc-300 hover:bg-zinc-800/60"
                                  }`}
                                >
                                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                                    {file.kind === "untracked" ? (
                                      <FilePlus2 className="h-3 w-3 shrink-0 text-emerald-400" />
                                    ) : (
                                      <FileCode2 className="h-3 w-3 shrink-0 text-sky-400" />
                                    )}
                                    <span className="truncate">{file.path}</span>
                                  </span>
                                  <span className="shrink-0 text-[10px] text-zinc-500">
                                    {file.sizeBytes}B
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                          <div className="md:col-span-2 max-h-72 overflow-auto bg-zinc-950 p-3">
                            {(() => {
                              const current =
                                snapshotFiles.files.find(
                                  (f) => f.path === selectedSnapshotPath,
                                ) ?? snapshotFiles.files[0];
                              if (!current) return null;
                              return (
                                <div className="space-y-2">
                                  <div className="flex items-center justify-between font-mono text-[10px] text-zinc-400">
                                    <span>{current.path}</span>
                                    <span>
                                      {current.kind} · {current.sizeBytes} bytes
                                    </span>
                                  </div>
                                  <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-200">
                                    {current.preview ?? "(Binary or diff-only file — inspect unified diff above)"}
                                  </pre>
                                </div>
                              );
                            })()}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {subTab === "turns" && (
                <div className="mx-auto max-w-4xl space-y-4 p-4">
                  {/* Turn History */}
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <div className="text-xs font-medium text-zinc-200">
                        Turn History ({detail?.messages.length ?? 0})
                      </div>
                    </div>
                    {!detail || detail.messages.length === 0 ? (
                      <p className="text-xs text-zinc-500">
                        No turn messages recorded (Blueprint stage runs execute from task stage
                        prompts).
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {detail.messages.map((m) => (
                          <div
                            key={m.id}
                            className="flex items-start justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950 px-3 py-2.5 text-xs"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-zinc-500">
                                <span className="text-zinc-300">Turn #{m.seq}</span>
                                <span>({m.role})</span>
                                {m.author && <span>by {m.author}</span>}
                                <span>· {formatRelativeTime(m.createdAt, nowMs)}</span>
                              </div>
                              <p className="whitespace-pre-wrap text-zinc-200">{m.content}</p>
                              {m.snapshotKey && (
                                <div className="font-mono text-[10px] text-zinc-500">
                                  snapshot: {m.snapshotKey}
                                </div>
                              )}
                            </div>
                            <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                              {m.status}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Run Scores */}
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                        <Award className="h-3.5 w-3.5 text-amber-400" />
                        Run Scores ({detail?.scores?.length ?? 0})
                      </div>
                      {(activeRun.status === "succeeded" || activeRun.status === "failed") && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={scoring}
                          onClick={() => void handleScoreRun()}
                          className="h-7 border-zinc-700 bg-zinc-950 text-[11px]"
                        >
                          {scoring ? (
                            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                          ) : (
                            <Award className="mr-1 h-3 w-3 text-amber-400" />
                          )}
                          Evaluate Now
                        </Button>
                      )}
                    </div>
                    {(detail?.scores?.length ?? 0) === 0 ? (
                      <p className="text-xs text-zinc-500">
                        No scorer verdicts recorded for this run yet.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {detail!.scores!.map((s) => (
                          <div
                            key={s.id}
                            className="flex items-start justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950 px-3 py-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-zinc-200">
                                {s.scorerName}
                                {s.modelUsed && (
                                  <span className="ml-2 font-mono text-[10px] text-zinc-500">
                                    {s.modelUsed}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-zinc-400">{s.rationale}</p>
                            </div>
                            <Badge
                              className={`shrink-0 font-mono text-[10px] ${
                                s.passed
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              {s.label} ({s.score})
                            </Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Multi-Agent Child Sub-Agents & Mailbox */}
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                        <Network className="h-3.5 w-3.5 text-sky-400" />
                        Child Sub-Agent Runs ({detail?.children?.length ?? 0})
                      </div>
                      {activeRun.parentRunId && (
                        <button
                          type="button"
                          onClick={() => onSelectRun(activeRun.parentRunId!)}
                          className="font-mono text-[11px] text-sky-300 hover:underline"
                        >
                          Parent: {activeRun.parentRunId}
                        </button>
                      )}
                    </div>

                    <form onSubmit={handleSpawnChild} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={childPrompt}
                        onChange={(e) => setChildPrompt(e.target.value)}
                        placeholder="Spawn a child sub-agent run with a delegated task..."
                        className="flex h-8 flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-3 text-xs text-zinc-200 placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-zinc-500"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={spawningChild || !childPrompt.trim()}
                        className="h-8 bg-sky-600 px-3 text-xs text-white hover:bg-sky-500"
                      >
                        {spawningChild ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          "Spawn Child"
                        )}
                      </Button>
                    </form>

                    {(detail?.children?.length ?? 0) > 0 && (
                      <div className="space-y-1.5">
                        {detail!.children!.map((child) => (
                          <button
                            key={child.id}
                            type="button"
                            onClick={() => onSelectRun(child.id)}
                            className="flex w-full items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-left text-xs hover:border-zinc-600"
                          >
                            <div className="min-w-0">
                              <span className="font-mono text-[11px] text-zinc-300">
                                {child.id}
                              </span>
                              <p className="truncate text-zinc-400">{getRunTitle(child)}</p>
                            </div>
                            <RunStatusPill status={child.status} compact />
                          </button>
                        ))}
                      </div>
                    )}

                    {(detail?.mailbox?.length ?? 0) > 0 && (
                      <div className="space-y-1.5 border-t border-zinc-800/70 pt-3">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                          <Mail className="h-3.5 w-3.5 text-zinc-400" />
                          Inter-Agent Mailbox ({detail!.mailbox!.length})
                        </div>
                        {detail!.mailbox!.map((m) => (
                          <div
                            key={m.id}
                            className="rounded-lg border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-xs"
                          >
                            <div className="font-mono text-[10px] text-zinc-500">
                              [{m.kind}] {m.fromRunId} → {m.toRunId}
                            </div>
                            <p className="mt-0.5 whitespace-pre-wrap text-zinc-300">{m.body}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {subTab === "details" && (
                <div className="mx-auto max-w-4xl space-y-4 p-4">
                  <div className="grid grid-cols-1 gap-3 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 text-xs sm:grid-cols-2">
                    <div>
                      <div className="text-zinc-500">Run ID</div>
                      <div className="font-mono text-zinc-200">{activeRun.id}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Status</div>
                      <div className="mt-0.5">
                        <RunStatusPill status={activeRun.status} compact />
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Worker / Harness</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.workerName} / {activeRun.harnessType}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Model / Reasoning</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.model ?? "default"}
                        {activeRun.reasoningLevel ? ` (${activeRun.reasoningLevel})` : ""}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Runner / Sandbox Target</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.runnerName ?? "default"} ({activeRun.sandboxTarget ?? "pending"})
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Harness Session ID</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.harnessSessionId ?? "—"}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Workspace Snapshot Key</div>
                      <div className="font-mono text-zinc-200 break-all">
                        {activeRun.workspaceSnapshotKey ?? "—"}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Trigger / External Ref</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.triggerSource ?? "api"}
                        {activeRun.externalRef ? ` · ${activeRun.externalRef}` : ""}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Lease Owner</div>
                      <div className="font-mono text-zinc-200">{activeRun.leaseOwner ?? "—"}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Blueprint Task / Stage</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.taskId
                          ? `${activeRun.taskId}${activeRun.stageName ? ` @ ${activeRun.stageName}` : ""}`
                          : "Standalone Cloud Run"}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Started At</div>
                      <div className="font-mono text-zinc-200">{activeRun.startedAt}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Finished At</div>
                      <div className="font-mono text-zinc-200">{activeRun.finishedAt ?? "—"}</div>
                    </div>
                  </div>

                  {activeRun.repoSpec && (
                    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-2">
                      <div className="text-xs font-medium text-zinc-300">Repository Spec</div>
                      <pre className="overflow-x-auto rounded-lg bg-zinc-950 p-3 font-mono text-[11px] text-zinc-300">
                        {JSON.stringify(activeRun.repoSpec, null, 2)}
                      </pre>
                    </div>
                  )}

                  <details className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
                    <summary className="cursor-pointer font-mono text-xs font-medium text-zinc-300">
                      Raw Normalized Events ({events.length})
                    </summary>
                    <pre className="mt-3 max-h-96 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-[11px] text-zinc-300">
                      {JSON.stringify(events, null, 2)}
                    </pre>
                  </details>
                </div>
              )}
            </div>

            {/* Sticky Bottom Follow-Up Composer */}
            <form
              onSubmit={handleFollowUp}
              className="shrink-0 border-t border-zinc-800/90 bg-zinc-950 p-3"
            >
              <div className="mx-auto flex max-w-4xl items-end gap-2">
                <Textarea
                  ref={composerRef}
                  value={followUpText}
                  onChange={(e) => setFollowUpText(e.target.value)}
                  disabled={activeRun.status === "paused_on_gate"}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      void handleFollowUp(e);
                    }
                  }}
                  placeholder={
                    activeRun.status === "paused_on_gate"
                      ? "Run is paused on a human gate — respond to the gate to resume execution."
                      : activeRun.status === "running" || activeRun.status === "queued"
                        ? "Queue a follow-up instruction for this live run... (Ctrl/Cmd+Enter to send)"
                        : "Send a follow-up to transparently resume from the latest workspace snapshot... (Ctrl/Cmd+Enter to send)"
                  }
                  className="min-h-[44px] max-h-32 flex-1 resize-none bg-zinc-900/90 text-xs disabled:opacity-50"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    sendingFollowUp ||
                    !followUpText.trim() ||
                    activeRun.status === "paused_on_gate"
                  }
                  className="h-10 bg-emerald-600 px-3.5 text-xs text-white hover:bg-emerald-500"
                >
                  {sendingFollowUp ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      Send
                    </>
                  )}
                </Button>
              </div>
            </form>
          </>
        )}
      </section>
    </div>
  );
}
