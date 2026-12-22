import {
  AlertCircle,
  Award,
  Bot,
  CheckCircle2,
  Clock,
  Code2,
  ExternalLink,
  FileCode2,
  FileDiff,
  FilePlus2,
  GitBranch,
  GitPullRequest,
  Info,
  Loader2,
  Mail,
  MessageSquare,
  Network,
  Plus,
  Send,
  Square,
  Terminal,
  User,
  Wrench,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/api";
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
  RunStatus,
} from "@/types";

interface CloudRunsViewProps {
  runs: RunRecord[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onOpenLaunch: () => void;
  onRefreshRuns: () => Promise<void>;
}

type RunSubTab = "conversation" | "diff" | "details";
type FilterBucket = "all" | "active" | "succeeded" | "failed";

function RunStatusPill({ status }: { status: RunStatus }) {
  switch (status) {
    case "queued":
      return (
        <Badge className="bg-zinc-700/60 text-zinc-200 hover:bg-zinc-700/60 font-mono text-[10px]">
          <Clock className="mr-1 h-2.5 w-2.5" />
          queued
        </Badge>
      );
    case "running":
      return (
        <Badge className="bg-sky-500/15 text-sky-300 hover:bg-sky-500/15 font-mono text-[10px]">
          <Loader2 className="mr-1 h-2.5 w-2.5 animate-spin" />
          running
        </Badge>
      );
    case "succeeded":
      return (
        <Badge className="bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/15 font-mono text-[10px]">
          <CheckCircle2 className="mr-1 h-2.5 w-2.5" />
          succeeded
        </Badge>
      );
    case "failed":
      return (
        <Badge className="bg-rose-500/15 text-rose-300 hover:bg-rose-500/15 font-mono text-[10px]">
          <XCircle className="mr-1 h-2.5 w-2.5" />
          failed
        </Badge>
      );
    case "cancelled":
      return (
        <Badge className="bg-amber-500/15 text-amber-300 hover:bg-amber-500/15 font-mono text-[10px]">
          <Square className="mr-1 h-2.5 w-2.5" />
          cancelled
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary" className="font-mono text-[10px]">
          {status}
        </Badge>
      );
  }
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
          <div className="max-w-[90%] rounded-xl border border-zinc-800 bg-zinc-900/80 px-3.5 py-2.5 text-xs text-zinc-100">
            <div className="mb-1 flex items-center gap-1.5 font-mono text-[10px] text-zinc-400">
              <Bot className="h-3 w-3 text-emerald-400" />
              <span>assistant</span>
            </div>
            <p className="whitespace-pre-wrap leading-relaxed">{String(ev.text ?? "")}</p>
          </div>
        </div>
      );

    case "tool_use":
      return (
        <details className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-xs">
          <summary className="flex cursor-pointer items-center gap-2 font-mono text-[11px] text-sky-300">
            <Wrench className="h-3 w-3 shrink-0" />
            <span className="font-semibold">{String(ev.name ?? "tool")}</span>
            <span className="truncate text-zinc-500">{String(ev.callId ?? "")}</span>
          </summary>
          <pre className="mt-2 overflow-x-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
            {JSON.stringify(ev.input ?? {}, null, 2)}
          </pre>
        </details>
      );

    case "tool_result":
      return (
        <details className="rounded-lg border border-zinc-800/70 bg-zinc-950/70 px-3 py-1.5 text-xs">
          <summary
            className={`flex cursor-pointer items-center gap-2 font-mono text-[11px] ${
              ev.isError ? "text-rose-300" : "text-zinc-400"
            }`}
          >
            <Terminal className="h-3 w-3 shrink-0" />
            <span>
              tool result ({String(ev.callId ?? "")}){ev.isError ? " — error" : ""}
            </span>
          </summary>
          <pre className="mt-2 max-h-60 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
            {String(ev.output ?? "")}
          </pre>
        </details>
      );

    case "session_init":
      return (
        <div className="flex items-center gap-2 px-1 font-mono text-[10px] text-zinc-500">
          <Code2 className="h-3 w-3" />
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

function formatSnapshotFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function UnifiedDiffViewer({
  diff,
  snapshotFiles,
}: {
  diff: RunDiffResponse | null;
  snapshotFiles: RunFilesResponse | null;
}) {
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const files = snapshotFiles?.files ?? [];

  useEffect(() => {
    setSelectedFilePath((prev) =>
      prev && files.some((f) => f.path === prev) ? prev : null,
    );
  }, [files]);

  const selectedFile: RunSnapshotFileEntry | null =
    files.find((f) => f.path === selectedFilePath) ?? null;

  if (
    (!diff || (!diff.unifiedDiff && diff.untrackedFiles.length === 0)) &&
    files.length === 0
  ) {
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

  const lines = diff?.unifiedDiff ? diff.unifiedDiff.split("\n") : [];

  return (
    <div className="space-y-4 p-4">
      {diff && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 font-mono text-xs">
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
          {diff.headSha && (
            <span className="text-[11px] text-zinc-500">HEAD {diff.headSha.slice(0, 8)}</span>
          )}
        </div>
      )}

      {/* Captured Snapshot File Browser */}
      {files.length > 0 && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-900/70 px-3 py-2">
            <div className="flex items-center gap-1.5 font-mono text-[11px] font-medium text-zinc-200">
              <FileCode2 className="h-3.5 w-3.5 text-emerald-400" />
              Captured Snapshot Files ({files.length})
            </div>
            <span className="font-mono text-[10px] text-zinc-500">
              Click any file to preview captured content
            </span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr]">
            <div className="max-h-72 overflow-y-auto border-b border-zinc-800/80 p-2 space-y-1 lg:border-r lg:border-b-0">
              {files.map((file) => {
                const active = file.path === selectedFile?.path;
                const isUntracked = file.kind === "untracked";
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedFilePath(active ? null : file.path)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors ${
                      active
                        ? "border border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                        : "border border-transparent text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {isUntracked ? (
                        <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <FileDiff className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                      )}
                      <span className="truncate">{file.path}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span
                        className={`rounded px-1 text-[9px] uppercase ${
                          isUntracked
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {isUntracked ? "new" : "mod"}
                      </span>
                      <span className="text-[10px] text-zinc-500">
                        {formatSnapshotFileSize(file.sizeBytes)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="min-h-[160px] max-h-80 overflow-auto bg-zinc-950 p-3">
              {!selectedFile ? (
                <div className="flex h-full min-h-[136px] items-center justify-center text-center text-xs text-zinc-500">
                  Select an untracked or modified file on the left to inspect its snapshot preview.
                </div>
              ) : selectedFile.isBinary || selectedFile.preview === undefined ? (
                <div className="flex h-full min-h-[136px] flex-col items-center justify-center gap-1 text-center font-mono text-xs text-zinc-400">
                  <span>Binary file ({formatSnapshotFileSize(selectedFile.sizeBytes)})</span>
                  <span className="text-[11px] text-zinc-500">
                    UTF-8 preview omitted for binary content.
                  </span>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2 font-mono text-[11px]">
                    <span className="font-semibold text-zinc-200">{selectedFile.path}</span>
                    <div className="flex items-center gap-2 text-[10px] text-zinc-400">
                      <span>{selectedFile.kind}</span>
                      <span>·</span>
                      <span>{formatSnapshotFileSize(selectedFile.sizeBytes)}</span>
                      {selectedFile.truncated && (
                        <Badge className="bg-amber-500/15 font-mono text-[9px] text-amber-300 hover:bg-amber-500/15">
                          truncated at 16 KiB
                        </Badge>
                      )}
                    </div>
                  </div>
                  {selectedFile.kind === "modified" ? (
                    <div className="font-mono text-[11px] leading-5">
                      {selectedFile.preview.split("\n").map((line, i) => {
                        let cls = "px-2 text-zinc-300";
                        if (
                          line.startsWith("+++") ||
                          line.startsWith("---") ||
                          line.startsWith("diff --git")
                        ) {
                          cls = "bg-zinc-900/90 px-2 font-semibold text-zinc-200";
                        } else if (line.startsWith("@@")) {
                          cls = "bg-sky-950/40 px-2 text-sky-300";
                        } else if (line.startsWith("+")) {
                          cls = "bg-emerald-950/35 px-2 text-emerald-300";
                        } else if (line.startsWith("-")) {
                          cls = "bg-rose-950/35 px-2 text-rose-300";
                        }
                        return (
                          <div key={i} className={`whitespace-pre ${cls}`}>
                            {line || " "}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <pre className="whitespace-pre font-mono text-[11px] leading-5 text-zinc-200">
                      {selectedFile.preview}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {lines.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 font-mono text-[11px] leading-5">
          {lines.map((line, i) => {
            let cls = "px-3 text-zinc-300";
            if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) {
              cls = "bg-zinc-900/90 px-3 font-semibold text-zinc-200";
            } else if (line.startsWith("@@")) {
              cls = "bg-sky-950/40 px-3 text-sky-300";
            } else if (line.startsWith("+")) {
              cls = "bg-emerald-950/35 px-3 text-emerald-300";
            } else if (line.startsWith("-")) {
              cls = "bg-rose-950/35 px-3 text-rose-300";
            }
            return (
              <div key={i} className={`whitespace-pre ${cls}`}>
                {line || " "}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function CloudRunsView({
  runs,
  selectedRunId,
  onSelectRun,
  onOpenLaunch,
  onRefreshRuns,
}: CloudRunsViewProps) {
  const [filter, setFilter] = useState<FilterBucket>("all");
  const [subTab, setSubTab] = useState<RunSubTab>("conversation");
  const [detail, setDetail] = useState<RunDetailResponse | null>(null);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [diff, setDiff] = useState<RunDiffResponse | null>(null);
  const [snapshotFiles, setSnapshotFiles] = useState<RunFilesResponse | null>(null);
  const [followUpText, setFollowUpText] = useState("");
  const [sendingFollowUp, setSendingFollowUp] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [scoring, setScoring] = useState(false);
  const [childPrompt, setChildPrompt] = useState("");
  const [spawningChild, setSpawningChild] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const filteredRuns = useMemo(() => {
    return runs.filter((r) => {
      if (filter === "active") return r.status === "queued" || r.status === "running";
      if (filter === "succeeded") return r.status === "succeeded";
      if (filter === "failed") return r.status === "failed" || r.status === "cancelled";
      return true;
    });
  }, [runs, filter]);

  const loadSelectedRun = useCallback(async (runId: string) => {
    try {
      const [d, ev, df, fl] = await Promise.all([
        api.getRunDetail(runId),
        api.getRunEvents(runId),
        api.getRunDiff(runId),
        api.getRunFiles(runId).catch(() => null),
      ]);
      setDetail(d);
      setEvents(ev.events);
      setDiff(df);
      setSnapshotFiles(fl);
      setActionError(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null);
      setEvents([]);
      setDiff(null);
      setSnapshotFiles(null);
      return;
    }
    void loadSelectedRun(selectedRunId);
  }, [selectedRunId, loadSelectedRun]);

  // Subscribe to per-run SSE stream for instant live tokens/tool-calls
  useEffect(() => {
    if (!selectedRunId) return;
    const es = new EventSource(`/api/v1/runs/${encodeURIComponent(selectedRunId)}/stream`);
    const reload = () => {
      void loadSelectedRun(selectedRunId);
      void onRefreshRuns();
    };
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
            return [...prev, { seq: msg.seq!, runId: selectedRunId, event: msg.payload, ts: msg.ts }];
          });
        }
      } catch {
        // Ignore malformed SSE event
      }
    });
    es.addEventListener("run_updated", reload);
    es.addEventListener("message_updated", reload);
    return () => es.close();
  }, [selectedRunId, loadSelectedRun, onRefreshRuns]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [events.length]);

  const activeRun = detail?.run ?? runs.find((r) => r.id === selectedRunId) ?? null;

  const handleFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRun || !followUpText.trim()) return;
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

  const handleScoreRun = async () => {
    if (!activeRun) return;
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

  return (
    <div className="flex flex-col lg:grid lg:h-full lg:grid-cols-[310px_1fr]">
      {/* Left Sidebar: Cloud Agent Runs List */}
      <aside className="flex shrink-0 flex-col border-b border-zinc-800/90 bg-zinc-950 lg:min-h-0 lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between border-b border-zinc-800/70 px-3.5 py-2.5">
          <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            Cloud Runs ({filteredRuns.length})
          </span>
          <Button
            size="sm"
            className="h-7 bg-emerald-600 px-2.5 text-[11px] text-white hover:bg-emerald-500"
            onClick={onOpenLaunch}
          >
            <Plus className="mr-1 h-3 w-3" />
            New Run
          </Button>
        </div>

        {/* Status Filter Pills */}
        <div className="flex items-center gap-1 border-b border-zinc-800/70 px-2.5 py-2">
          {(["all", "active", "succeeded", "failed"] as FilterBucket[]).map((bucket) => (
            <button
              key={bucket}
              type="button"
              onClick={() => setFilter(bucket)}
              className={`rounded-md px-2 py-1 text-[11px] capitalize transition-colors ${
                filter === bucket
                  ? "bg-zinc-800 text-zinc-100 font-medium"
                  : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              {bucket}
            </button>
          ))}
        </div>

        <div className="max-h-56 overflow-y-auto p-2.5 space-y-1.5 lg:max-h-none lg:flex-1">
          {filteredRuns.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-800 p-5 text-center space-y-2.5">
              <Bot className="mx-auto h-6 w-6 text-zinc-600" />
              <p className="text-xs text-zinc-400">No cloud agent runs match this filter.</p>
              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onOpenLaunch}>
                <Plus className="mr-1 h-3 w-3" />
                Launch Cloud Agent
              </Button>
            </div>
          ) : (
            filteredRuns.map((run) => {
              const selected = run.id === selectedRunId;
              const repoLabel =
                run.repoSpec?.owner && run.repoSpec?.name
                  ? `${run.repoSpec.owner}/${run.repoSpec.name}`
                  : run.repoSpec?.cloneUrl
                    ? run.repoSpec.cloneUrl.split("/").slice(-1)[0]
                    : null;
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => onSelectRun(run.id)}
                  className={`w-full rounded-lg border p-2.5 text-left transition-colors ${
                    selected
                      ? "border-emerald-500/40 bg-zinc-900"
                      : "border-zinc-800/80 bg-zinc-950 hover:border-zinc-700 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-mono text-[11px] font-medium text-zinc-300">{run.id}</span>
                    <RunStatusPill status={run.status} />
                  </div>
                  <p className="mt-1.5 line-clamp-2 text-xs font-medium text-zinc-100">
                    {run.title || String(run.inputs?.prompt ?? "Untitled run")}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                    <span className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-400">
                      {run.harnessType}
                    </span>
                    {repoLabel && (
                      <span className="inline-flex items-center gap-1 truncate max-w-[140px]">
                        <GitBranch className="h-2.5 w-2.5 shrink-0" />
                        {repoLabel}
                      </span>
                    )}
                    {run.gitOutcome && run.gitOutcome.filesChanged > 0 && (
                      <span className="ml-auto">
                        <span className="text-emerald-400">+{run.gitOutcome.insertions}</span>/
                        <span className="text-rose-400">-{run.gitOutcome.deletions}</span>
                      </span>
                    )}
                    {run.gitOutcome?.prUrl && (
                      <span className="inline-flex items-center gap-0.5 text-purple-300">
                        <GitPullRequest className="h-2.5 w-2.5" />#{run.gitOutcome.prNumber}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Main Area: Run Workspace */}
      <section className="flex min-h-0 flex-1 flex-col bg-zinc-950">
        {!activeRun ? (
          <div className="flex flex-1 items-center justify-center p-8 text-center">
            <div className="max-w-md space-y-3">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                <Bot className="h-6 w-6" />
              </div>
              <h2 className="text-base font-semibold text-zinc-100">Cloud Agent Runs</h2>
              <p className="text-xs leading-relaxed text-zinc-400">
                Launch standalone coding agents on any repository or scratch sandbox, stream tool
                calls in real time, inspect captured git diffs, and continue runs with follow-up
                messages backed by durable workspace snapshots.
              </p>
              <Button
                size="sm"
                className="bg-emerald-600 text-xs text-white hover:bg-emerald-500"
                onClick={onOpenLaunch}
              >
                <Plus className="mr-1.5 h-3.5 w-3.5" />
                Launch Cloud Agent Run
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* Run Header */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-zinc-800/90 px-4 py-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate text-sm font-semibold text-zinc-100">
                    {activeRun.title || String(activeRun.inputs?.prompt ?? activeRun.id)}
                  </h2>
                  <RunStatusPill status={activeRun.status} />
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400">
                  <span>{activeRun.id}</span>
                  <span>·</span>
                  <span>harness={activeRun.harnessType}</span>
                  {activeRun.model && (
                    <>
                      <span>·</span>
                      <span>model={activeRun.model}</span>
                    </>
                  )}
                  {activeRun.gitOutcome?.branchName && (
                    <>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1 text-emerald-300">
                        <GitBranch className="h-3 w-3" />
                        {activeRun.gitOutcome.branchName}
                      </span>
                    </>
                  )}
                  {activeRun.usage && (
                    <>
                      <span>·</span>
                      <span>
                        {activeRun.usage.inputTokens.toLocaleString()} in /{" "}
                        {activeRun.usage.outputTokens.toLocaleString()} out
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                {activeRun.gitOutcome?.prUrl && (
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

                {(activeRun.status === "queued" || activeRun.status === "running") && (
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

            {/* Sub-Tabs */}
            <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800/80 px-4 py-1.5">
              <Button
                size="sm"
                variant={subTab === "conversation" ? "secondary" : "ghost"}
                className="h-7 px-3 text-xs"
                onClick={() => setSubTab("conversation")}
              >
                <MessageSquare className="mr-1.5 h-3.5 w-3.5" />
                Conversation
                <span className="ml-1.5 font-mono text-[10px] text-zinc-400">
                  ({detail?.messages.length ?? 0})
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
                variant={subTab === "details" ? "secondary" : "ghost"}
                className="h-7 px-3 text-xs"
                onClick={() => setSubTab("details")}
              >
                <Info className="mr-1.5 h-3.5 w-3.5" />
                Details
              </Button>
            </div>

            {actionError && (
              <div className="shrink-0 border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
                {actionError}
              </div>
            )}

            {/* Sub-Tab Content */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {subTab === "conversation" && (
                <div className="mx-auto max-w-4xl space-y-3 p-4">
                  {events.length === 0 ? (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
                      Waiting for agent events...
                    </div>
                  ) : (
                    events.map((ev) => <EventItem key={`${ev.seq}-${ev.ts}`} rec={ev} />)
                  )}
                  <div ref={transcriptEndRef} />
                </div>
              )}

              {subTab === "diff" && (
                <UnifiedDiffViewer diff={diff} snapshotFiles={snapshotFiles} />
              )}

              {subTab === "details" && (
                <div className="mx-auto max-w-3xl space-y-4 p-4">
                  <div className="grid grid-cols-1 gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-xs sm:grid-cols-2">
                    <div>
                      <div className="text-zinc-500">Run ID</div>
                      <div className="font-mono text-zinc-200">{activeRun.id}</div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Worker / Harness</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.workerName} / {activeRun.harnessType}
                      </div>
                    </div>
                    <div>
                      <div className="text-zinc-500">Runner / Target</div>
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
                      <div className="text-zinc-500">Trigger Source</div>
                      <div className="font-mono text-zinc-200">
                        {activeRun.triggerSource ?? "api"}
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

                  {detail && detail.messages.length > 0 && (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 space-y-2">
                      <div className="text-xs font-medium text-zinc-300">
                        Turn History ({detail.messages.length})
                      </div>
                      <div className="space-y-1.5">
                        {detail.messages.map((m) => (
                          <div
                            key={m.id}
                            className="flex items-start justify-between gap-2 rounded border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <span className="font-mono text-[10px] text-zinc-500">
                                Turn #{m.seq} ({m.role})
                              </span>
                              <p className="mt-0.5 text-zinc-200">{m.content}</p>
                            </div>
                            <Badge variant="secondary" className="shrink-0 font-mono text-[10px]">
                              {m.status}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Slice 9: On-Demand Scores */}
                  {detail && (detail.scores?.length ?? 0) > 0 && (
                    <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 space-y-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                        <Award className="h-3.5 w-3.5 text-amber-400" />
                        Run Scores ({detail.scores!.length})
                      </div>
                      <div className="space-y-1.5">
                        {detail.scores!.map((s) => (
                          <div
                            key={s.id}
                            className="flex items-start justify-between gap-2 rounded border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-zinc-200">{s.scorerName}</div>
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
                    </div>
                  )}

                  {/* Slice 10: Multi-Agent Child Runs & Durable Mailbox */}
                  <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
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
                            className="flex w-full items-center justify-between gap-2 rounded border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-left text-xs hover:border-zinc-600"
                          >
                            <div className="min-w-0">
                              <span className="font-mono text-[11px] text-zinc-300">{child.id}</span>
                              <p className="truncate text-zinc-400">
                                {child.title || String(child.inputs?.prompt ?? "")}
                              </p>
                            </div>
                            <RunStatusPill status={child.status} />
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
                            className="rounded border border-zinc-800/80 bg-zinc-950 px-3 py-2 text-xs"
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
            </div>

            {/* Sticky Bottom Follow-Up Composer */}
            <form
              onSubmit={handleFollowUp}
              className="shrink-0 border-t border-zinc-800/90 bg-zinc-950 p-3"
            >
              <div className="mx-auto flex max-w-4xl items-end gap-2">
                <Textarea
                  value={followUpText}
                  onChange={(e) => setFollowUpText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      void handleFollowUp(e);
                    }
                  }}
                  placeholder={
                    activeRun.status === "running" || activeRun.status === "queued"
                      ? "Queue a follow-up instruction for this live run... (Ctrl/Cmd+Enter to send)"
                      : "Send a follow-up to transparently resume from the latest workspace snapshot... (Ctrl/Cmd+Enter to send)"
                  }
                  className="min-h-[44px] max-h-32 flex-1 resize-none bg-zinc-900/90 text-xs"
                />
                <Button
                  type="submit"
                  size="sm"
                  disabled={sendingFollowUp || !followUpText.trim()}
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
