import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FileDiff,
  FileText,
  GitPullRequest,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import type {
  FactoryEditableFile,
  FactoryEditPrResponse,
  FactoryEditPrSummary,
  FactoryFileCategory,
  FactorySource,
} from "@/types/api";
import { computeLineDiff } from "../utils/line-diff";

const CATEGORY_ORDER: FactoryFileCategory[] = [
  "manifest",
  "stage",
  "worker",
  "runner",
  "scorer",
  "skill",
  "automation",
  "webhook",
  "benchmark",
];

const CATEGORY_LABELS: Record<FactoryFileCategory, string> = {
  manifest: "Factory",
  stage: "Stages",
  worker: "Workers",
  runner: "Runners",
  scorer: "Scorers",
  skill: "Skills",
  automation: "Automations",
  webhook: "Webhooks",
  benchmark: "Benchmarks",
};

type FileViewMode = "view" | "edit" | "diff";

interface ValidationState {
  status: "idle" | "checking" | "valid" | "invalid" | "error";
  problems: string[];
  notices: string[];
  error?: string;
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  return `${(sizeBytes / 1024).toFixed(1)} KB`;
}

function groupFiles(
  files: FactoryEditableFile[],
): Array<{ category: FactoryFileCategory; label: string; files: FactoryEditableFile[] }> {
  const byCategory = new Map<FactoryFileCategory, FactoryEditableFile[]>();
  for (const file of files) {
    const list = byCategory.get(file.category) ?? [];
    list.push(file);
    byCategory.set(file.category, list);
  }
  return CATEGORY_ORDER.flatMap((category) => {
    const list = byCategory.get(category);
    if (!list || list.length === 0) return [];
    return [{ category, label: CATEGORY_LABELS[category], files: list }];
  });
}

function formatPinnedFooter(
  sourceKind: "repo" | "server",
  factoryName: string,
  factorySource: FactorySource | undefined,
  gitSha: string | undefined,
  readOnlyReason?: string,
): string {
  if (sourceKind === "repo" && factorySource) {
    const base = `Pinned to ${factorySource.owner}/${factorySource.name} (${factorySource.branch} at ${factorySource.commit.slice(0, 7)}). Later commits don't change this run.`;
    return readOnlyReason ? `${base} ${readOnlyReason}` : base;
  }
  const commitPart = gitSha ? ` at ${gitSha.slice(0, 7)}` : "";
  return `Pinned to this server's factory (${factoryName}${commitPart}) when this run started. Later edits don't change this run.`;
}

interface FactoryFilesViewerProps {
  files: FactoryEditableFile[];
  filesAvailable: boolean;
  sourceKind: "repo" | "server";
  factoryName: string;
  factorySource?: FactorySource;
  gitSha?: string;
  selectedPath?: string;
  onSelectPath: (path: string) => void;
  targetKind?: "task" | "run";
  targetId?: string;
  canEdit: boolean;
  readOnlyReason?: string;
  editRevision?: string;
  openPrs?: FactoryEditPrSummary[];
}

export function FactoryFilesViewer({
  files,
  filesAvailable,
  sourceKind,
  factoryName,
  factorySource,
  gitSha,
  selectedPath,
  onSelectPath,
  targetKind,
  targetId,
  canEdit,
  readOnlyReason,
  editRevision,
  openPrs,
}: FactoryFilesViewerProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [mode, setMode] = useState<FileViewMode>("view");
  const [reloadedBase, setReloadedBase] = useState<{
    commit: string;
    files: FactoryEditableFile[];
  } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [currentRevision, setCurrentRevision] = useState<string | undefined>(editRevision);
  const [validation, setValidation] = useState<ValidationState>({
    status: "idle",
    problems: [],
    notices: [],
  });
  const [submitting, setSubmitting] = useState(false);
  const [prResponse, setPrResponse] = useState<FactoryEditPrResponse | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const validateSeqRef = useRef(0);

  // Sync editRevision if the parent reloads the run's factory payload.
  useEffect(() => {
    if (editRevision !== undefined) {
      setCurrentRevision((prev) => prev ?? editRevision);
    }
  }, [editRevision]);

  const baseFiles = reloadedBase?.files ?? files;
  const baseCommit = reloadedBase?.commit ?? factorySource?.commit;

  const baseByPath = useMemo(
    () => new Map(baseFiles.map((file) => [file.path, file])),
    [baseFiles],
  );

  const editedPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const [path, content] of Object.entries(drafts)) {
      if (baseByPath.get(path)?.content !== content) {
        paths.add(path);
      }
    }
    return paths;
  }, [drafts, baseByPath]);

  const hasChanges = editedPaths.size > 0;
  const groups = useMemo(() => groupFiles(baseFiles), [baseFiles]);

  const activeFile = useMemo(() => {
    if (baseFiles.length === 0) return null;
    if (selectedPath) {
      const exact = baseFiles.find((f) => f.path === selectedPath);
      if (exact) return exact;
    }
    return baseFiles.find((f) => f.path === "factory.yaml") ?? baseFiles[0]!;
  }, [baseFiles, selectedPath]);

  const activeContent = activeFile
    ? (drafts[activeFile.path] ?? activeFile.content)
    : "";
  const activeIsEdited = activeFile ? editedPaths.has(activeFile.path) : false;

  const lines = useMemo(() => activeContent.split("\n"), [activeContent]);
  const activeByteLength = useMemo(
    () => new TextEncoder().encode(activeContent).byteLength,
    [activeContent],
  );
  const diffRows = useMemo(
    () => (activeFile && mode === "diff" ? computeLineDiff(activeFile.content, activeContent) : []),
    [activeFile, activeContent, mode],
  );

  // If the user switches to an unedited file while in diff mode, switch back to edit mode.
  useEffect(() => {
    if (mode === "diff" && !activeIsEdited) {
      setMode(canEdit ? "edit" : "view");
    }
  }, [mode, activeIsEdited, canEdit]);

  // Debounced live validation against the Open Factory Spec v0.2.0 schema & repo-factory limits.
  useEffect(() => {
    if (!canEdit || !targetKind || !targetId) return;
    if (!hasChanges) {
      setValidation({ status: "idle", problems: [], notices: [] });
      return;
    }

    const edits: Record<string, string> = {};
    for (const path of editedPaths) {
      edits[path] = drafts[path]!;
    }

    const seq = ++validateSeqRef.current;
    const controller = new AbortController();
    setValidation((prev) => ({ ...prev, status: "checking", error: undefined }));

    const timer = window.setTimeout(() => {
      const payload = {
        edits,
        ...(reloadedBase
          ? { baseFiles: reloadedBase.files.map((f) => ({ path: f.path, content: f.content })) }
          : {}),
      };
      const call =
        targetKind === "task"
          ? api.validateTaskFactory(targetId, payload, controller.signal)
          : api.validateRunFactory(targetId, payload, controller.signal);

      call
        .then((res) => {
          if (seq !== validateSeqRef.current) return;
          setValidation({
            status: res.ok ? "valid" : "invalid",
            problems: res.problems ?? [],
            notices: res.notices ?? [],
          });
        })
        .catch((err) => {
          if (controller.signal.aborted || seq !== validateSeqRef.current) return;
          setValidation({
            status: "error",
            problems: [],
            notices: [],
            error: err instanceof Error ? err.message : "Could not validate factory files.",
          });
        });
    }, 320);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canEdit, targetKind, targetId, hasChanges, editedPaths, drafts, reloadedBase]);

  const copyContent = async () => {
    if (!activeFile) return;
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopiedPath(activeFile.path);
      window.setTimeout(() => {
        setCopiedPath((current) => (current === activeFile.path ? null : current));
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const handleEditChange = (path: string, nextValue: string) => {
    setPrResponse(null);
    setSubmitError(null);
    setDrafts((prev) => {
      if (baseByPath.get(path)?.content === nextValue) {
        const next = { ...prev };
        delete next[path];
        return next;
      }
      return { ...prev, [path]: nextValue };
    });
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.currentTarget.blur();
      return;
    }
    if (e.key === "Tab" && activeFile) {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const updated = `${activeContent.slice(0, start)}  ${activeContent.slice(end)}`;
      handleEditChange(activeFile.path, updated);
      window.requestAnimationFrame(() => {
        target.selectionStart = start + 2;
        target.selectionEnd = start + 2;
      });
    }
  };

  const handleDiscard = () => {
    setDrafts({});
    setValidation({ status: "idle", problems: [], notices: [] });
    setPrResponse(null);
    setSubmitError(null);
    setMode("view");
  };

  const handleOpenPr = useCallback(
    async (options?: { allowConcurrentPr?: boolean }) => {
      if (!canEdit || !targetKind || !targetId || !hasChanges) return;
      const edits: Record<string, string> = {};
      for (const path of editedPaths) {
        edits[path] = drafts[path]!;
      }

      setSubmitting(true);
      setSubmitError(null);
      setPrResponse(null);

      try {
        const requestBody = {
          ...(baseCommit ? { baseCommit } : {}),
          ...(reloadedBase ? { baseFiles: reloadedBase.files } : {}),
          edits,
          ...(currentRevision !== undefined ? { expectedEditRevision: currentRevision } : {}),
          ...(options?.allowConcurrentPr ? { allowConcurrentPr: true } : {}),
        };
        const res =
          targetKind === "task"
            ? await api.openTaskFactoryPr(targetId, requestBody)
            : await api.openRunFactoryPr(targetId, requestBody);

        setPrResponse(res);
        if (res.ok) {
          setCurrentRevision(res.editRevision);
        } else {
          if (res.editRevision !== undefined) {
            setCurrentRevision(res.editRevision);
          }
          if (res.code === "validation_failed" && res.problems) {
            setValidation({ status: "invalid", problems: res.problems, notices: [] });
          }
        }
      } catch (err) {
        setSubmitError(
          err instanceof Error ? err.message : "Could not open a pull request.",
        );
      } finally {
        setSubmitting(false);
      }
    },
    [
      canEdit,
      targetKind,
      targetId,
      hasChanges,
      editedPaths,
      drafts,
      baseCommit,
      reloadedBase,
      currentRevision,
    ],
  );

  const handleLoadLatestFromMain = (latestCommit: string, latestFiles: FactoryEditableFile[]) => {
    setReloadedBase({ commit: latestCommit, files: latestFiles });
    setDrafts({});
    setValidation({ status: "idle", problems: [], notices: [] });
    setPrResponse(null);
    setSubmitError(null);
    setMode("edit");
  };

  if (!filesAvailable || baseFiles.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <Lock className="size-5 text-zinc-500" aria-hidden />
        <p className="text-sm font-medium text-zinc-200">
          Factory files aren&apos;t available for this run
        </p>
        <p className="max-w-md text-[13px] text-zinc-400">
          This run started before factory source files were saved with each run, so the exact files
          it used aren&apos;t on record.
        </p>
      </div>
    );
  }

  const repoShortName = factorySource?.name ?? factoryName;
  const defaultBranch = factorySource?.branch ?? "main";
  const showEditFooter =
    canEdit && (mode !== "view" || hasChanges || prResponse !== null || submitError !== null || reloadedBase !== null);
  const canSubmitPr =
    canEdit &&
    hasChanges &&
    !submitting &&
    validation.status === "valid";

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col lg:flex-row">
      {/* Desktop grouped file tree */}
      <nav
        aria-label="Factory files"
        className="hidden w-64 shrink-0 overflow-y-auto border-r border-zinc-800 bg-zinc-950/60 p-2.5 lg:block"
      >
        <div className="space-y-4">
          {groups.map((group) => (
            <div key={group.category} className="space-y-1">
              <p className="px-2 text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
                {group.label}
              </p>
              <ul className="space-y-0.5">
                {group.files.map((file) => {
                  const isActive = activeFile?.path === file.path;
                  const isEdited = editedPaths.has(file.path);
                  const FileIcon = file.language === "markdown" ? FileText : FileCode2;
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        aria-current={isActive ? "true" : undefined}
                        title={file.path}
                        onClick={() => onSelectPath(file.path)}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                          isActive
                            ? "bg-zinc-800/90 text-zinc-100"
                            : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileIcon className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                          <span className="min-w-0 truncate">{file.path}</span>
                        </span>
                        {isEdited && (
                          <span className="shrink-0 font-sans text-[11px] font-medium text-amber-300">
                            edited
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </nav>

      {/* Phone file picker */}
      <div className="shrink-0 border-b border-zinc-800 px-3 py-2 lg:hidden">
        <label className="flex items-center gap-2 text-xs text-zinc-400">
          <span className="sr-only">Factory file</span>
          <select
            aria-label="Factory file"
            value={activeFile?.path ?? ""}
            onChange={(e) => onSelectPath(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 font-mono text-xs text-zinc-100 focus-visible:border-zinc-500 focus-visible:outline-none"
          >
            {groups.map((group) => (
              <optgroup key={group.category} label={group.label}>
                {group.files.map((file) => (
                  <option key={file.path} value={file.path}>
                    {editedPaths.has(file.path) ? `${file.path} (edited)` : file.path}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      </div>

      {/* Main file viewer / editor / diff pane */}
      {activeFile && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* File toolbar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2 sm:px-4">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="min-w-0 truncate font-mono text-xs font-medium text-zinc-100"
                title={activeFile.path}
              >
                {activeFile.path}
              </span>
              <span className="hidden shrink-0 text-xs text-zinc-500 sm:inline">
                {lines.length} {lines.length === 1 ? "line" : "lines"} ·{" "}
                {formatBytes(activeByteLength)}
              </span>
              {activeIsEdited && (
                <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-300">
                  edited
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {canEdit ? (
                <div
                  role="group"
                  aria-label="File view mode"
                  className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-900/70 p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={mode === "view"}
                    onClick={() => setMode("view")}
                    className={cn(
                      "inline-flex h-6 items-center gap-1 rounded px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                      mode === "view"
                        ? "bg-zinc-800 text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    <Eye className="size-3" aria-hidden />
                    View
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "edit"}
                    onClick={() => setMode("edit")}
                    className={cn(
                      "inline-flex h-6 items-center gap-1 rounded px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                      mode === "edit"
                        ? "bg-zinc-800 text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200",
                    )}
                  >
                    <Pencil className="size-3" aria-hidden />
                    Edit
                  </button>
                  {activeIsEdited && (
                    <button
                      type="button"
                      aria-pressed={mode === "diff"}
                      onClick={() => setMode("diff")}
                      className={cn(
                        "inline-flex h-6 items-center gap-1 rounded px-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                        mode === "diff"
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      <FileDiff className="size-3" aria-hidden />
                      Diff
                    </button>
                  )}
                </div>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-400">
                  <Lock className="size-3" aria-hidden />
                  Read-only
                </span>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-zinc-300"
                onClick={() => void copyContent()}
              >
                {copiedPath === activeFile.path ? (
                  <>
                    <Check className="size-3.5 text-emerald-400" aria-hidden />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" aria-hidden />
                    Copy
                  </>
                )}
              </Button>
            </div>
          </div>

          {/* Existing open factory-edit PRs notice when entering edit mode */}
          {canEdit &&
            mode !== "view" &&
            openPrs &&
            openPrs.length > 0 &&
            prResponse === null && (
              <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs text-zinc-300 sm:px-4">
                <GitPullRequest className="size-3.5 shrink-0 text-amber-400" aria-hidden />
                <span className="min-w-0">
                  Open factory PR{openPrs.length > 1 ? "s" : ""} on {repoShortName}:{" "}
                  {openPrs.slice(0, 2).map((pr, idx) => (
                    <span key={pr.number}>
                      {idx > 0 && ", "}
                      <a
                        href={pr.url}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono text-emerald-300 underline-offset-2 hover:underline"
                      >
                        #{pr.number}
                      </a>
                      {pr.author ? ` (${pr.author})` : ""}
                    </span>
                  ))}
                </span>
              </div>
            )}

          {/* Content area: Edit textarea, Diff table, or Read-only line-numbered view */}
          {canEdit && mode === "edit" ? (
            <div className="flex min-h-0 flex-1 flex-col bg-zinc-950">
              <textarea
                key={`${activeFile.path}:${baseCommit ?? "pinned"}`}
                aria-label={`Edit ${activeFile.path}`}
                value={activeContent}
                onChange={(e) => handleEditChange(activeFile.path, e.target.value)}
                onKeyDown={handleEditorKeyDown}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                className="min-h-0 w-full flex-1 resize-none bg-zinc-950 p-3 font-mono text-xs leading-5 text-zinc-100 outline-none selection:bg-emerald-500/30 sm:p-4"
              />
            </div>
          ) : canEdit && mode === "diff" ? (
            <div
              tabIndex={0}
              role="region"
              aria-label={`Diff of ${activeFile.path}`}
              className="min-h-0 flex-1 overflow-auto bg-zinc-950 outline-none focus-visible:ring-1 focus-visible:ring-zinc-600 focus-visible:ring-inset"
            >
              <pre className="min-w-full py-2 font-mono text-xs leading-5 sm:py-3">
                <table className="w-full border-collapse">
                  <tbody>
                    {diffRows.map((row, idx) => {
                      const lineNum = row.newLine ?? row.oldLine ?? "";
                      return (
                        <tr
                          key={idx}
                          className={cn(
                            row.kind === "removed" && "bg-rose-500/15",
                            row.kind === "added" && "bg-emerald-500/15",
                          )}
                        >
                          <td
                            aria-hidden
                            className="w-11 pr-2 pl-3 text-right align-top text-zinc-500 select-none tabular-nums"
                          >
                            {lineNum}
                          </td>
                          <td
                            aria-hidden
                            className={cn(
                              "w-5 pr-2 text-center align-top select-none",
                              row.kind === "removed" && "text-rose-400",
                              row.kind === "added" && "text-emerald-400",
                              row.kind === "context" && "text-zinc-600",
                            )}
                          >
                            {row.kind === "removed" ? "−" : row.kind === "added" ? "+" : " "}
                          </td>
                          <td
                            className={cn(
                              "pr-4 whitespace-pre",
                              row.kind === "removed" && "text-rose-200",
                              row.kind === "added" && "text-emerald-200",
                              row.kind === "context" && "text-zinc-200",
                            )}
                          >
                            {row.text || " "}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </pre>
            </div>
          ) : (
            <div
              tabIndex={0}
              role="region"
              aria-label={`Contents of ${activeFile.path}`}
              className="min-h-0 flex-1 overflow-auto bg-zinc-950 outline-none focus-visible:ring-1 focus-visible:ring-zinc-600 focus-visible:ring-inset"
            >
              <pre className="min-w-full p-3 font-mono text-xs leading-5 text-zinc-200 sm:p-4">
                <table className="w-full border-collapse">
                  <tbody>
                    {lines.map((line, idx) => (
                      <tr key={idx}>
                        <td
                          aria-hidden
                          className="w-10 pr-4 text-right align-top text-zinc-600 select-none tabular-nums"
                        >
                          {idx + 1}
                        </td>
                        <td className="whitespace-pre text-zinc-200">{line || " "}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </pre>
            </div>
          )}

          {/* Bottom bar: Edit / Validation / PR action bar OR Read-only pinned footer */}
          {showEditFooter ? (
            <div className="shrink-0 space-y-2.5 border-t border-zinc-800 bg-zinc-950/95 px-3 py-3 sm:px-4">
              {/* PR Created Banner */}
              {prResponse?.ok && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="flex items-center gap-1.5 font-medium text-emerald-200">
                      <GitPullRequest className="size-3.5 shrink-0" aria-hidden />
                      Opened PR #{prResponse.pr.number} in {factorySource?.owner}/{repoShortName}
                    </p>
                    <p className="text-zinc-300">
                      Branch <span className="font-mono">{prResponse.branch}</span> →{" "}
                      <span className="font-mono">{prResponse.baseBranch}</span>
                      {prResponse.rebasedFrom && (
                        <>
                          {" "}
                          (rebased cleanly onto latest{" "}
                          <span className="font-mono">{prResponse.baseCommit.slice(0, 7)}</span>)
                        </>
                      )}
                    </p>
                  </div>
                  <Button asChild size="sm" variant="outline" className="h-7 shrink-0 text-xs">
                    <a href={prResponse.pr.url} target="_blank" rel="noreferrer">
                      Open PR #{prResponse.pr.number}
                      <ExternalLink className="size-3" aria-hidden />
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </Button>
                </div>
              )}

              {/* Concurrent Edit Conflict Banner */}
              {prResponse && !prResponse.ok && prResponse.code === "concurrent_edit" && (
                <div
                  role="alert"
                  className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden />
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium text-amber-200">
                        Someone else just opened a pull request for this factory
                      </p>
                      <p className="break-words text-amber-100/90">{prResponse.error}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {prResponse.existingPr && (
                      <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                        <a href={prResponse.existingPr.url} target="_blank" rel="noreferrer">
                          Open PR #{prResponse.existingPr.number}
                          <ExternalLink className="size-3" aria-hidden />
                        </a>
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={submitting}
                      className="h-7 text-xs"
                      onClick={() => void handleOpenPr({ allowConcurrentPr: true })}
                    >
                      Open a separate PR anyway
                    </Button>
                  </div>
                </div>
              )}

              {/* Main Branch Moved Conflict Banner */}
              {prResponse &&
                !prResponse.ok &&
                (prResponse.code === "merge_conflict" ||
                  prResponse.code === "merge_validation_failed") && (
                  <div
                    role="alert"
                    className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden />
                      <div className="min-w-0 space-y-1">
                        <p className="font-medium text-amber-200">
                          {prResponse.branch ?? defaultBranch} changed since this run started
                        </p>
                        <p className="break-words text-amber-100/90">{prResponse.error}</p>
                        {prResponse.problems && prResponse.problems.length > 0 && (
                          <ul className="list-disc space-y-0.5 pl-4 text-rose-200">
                            {prResponse.problems.map((problem, idx) => (
                              <li key={idx}>{problem}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                    {prResponse.latestCommit && prResponse.latestFiles && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={() =>
                            handleLoadLatestFromMain(
                              prResponse.latestCommit!,
                              prResponse.latestFiles!,
                            )
                          }
                        >
                          <RefreshCw className="size-3" aria-hidden />
                          Load latest from {prResponse.branch ?? defaultBranch}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

              {/* Permission / Remote / Generic Error Banner */}
              {((prResponse &&
                !prResponse.ok &&
                prResponse.code !== "concurrent_edit" &&
                prResponse.code !== "merge_conflict" &&
                prResponse.code !== "merge_validation_failed" &&
                prResponse.code !== "validation_failed") ||
                submitError) && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-100"
                >
                  <XCircle className="mt-0.5 size-4 shrink-0 text-rose-400" aria-hidden />
                  <p className="min-w-0 break-words">
                    {submitError ?? (!prResponse?.ok ? prResponse?.error : "")}
                  </p>
                </div>
              )}

              {/* Live Validation Status */}
              {hasChanges && (
                <div className="space-y-1 text-xs">
                  {validation.status === "checking" && (
                    <p className="flex items-center gap-1.5 text-zinc-400">
                      <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />
                      Checking against schema and server limits...
                    </p>
                  )}
                  {validation.status === "valid" && (
                    <div className="space-y-1">
                      <p className="flex items-center gap-1.5 text-emerald-400">
                        <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                        Valid, and within this server&apos;s limits
                      </p>
                      {validation.notices.length > 0 && (
                        <ul className="space-y-0.5 pl-5 text-amber-300/90">
                          {validation.notices.map((notice, idx) => (
                            <li key={idx}>{notice}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  {validation.status === "invalid" && (
                    <div role="alert" className="space-y-1 text-rose-300">
                      <p className="flex items-center gap-1.5 font-medium">
                        <XCircle className="size-3.5 shrink-0 text-rose-400" aria-hidden />
                        Can&apos;t open a PR yet
                      </p>
                      <ul className="max-h-28 list-disc space-y-0.5 overflow-y-auto pl-5 text-rose-200">
                        {validation.problems.map((problem, idx) => (
                          <li key={idx} className="break-words">
                            {problem}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {validation.status === "error" && validation.error && (
                    <p role="alert" className="flex items-center gap-1.5 text-rose-300">
                      <XCircle className="size-3.5 shrink-0 text-rose-400" aria-hidden />
                      {validation.error}
                    </p>
                  )}
                </div>
              )}

              {/* Pinned run invariant reminder */}
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <Lock className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                <p className="min-w-0 break-words">
                  This run keeps the version it started with. New runs use your change once the PR
                  is merged.
                  {reloadedBase && (
                    <>
                      {" "}
                      Editing from <span className="font-mono">{defaultBranch}</span> at{" "}
                      <span className="font-mono">{reloadedBase.commit.slice(0, 7)}</span>.
                    </>
                  )}
                </p>
              </div>

              {/* Action buttons */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  disabled={!canSubmitPr}
                  className="bg-emerald-500 px-3 text-xs font-medium text-zinc-950 hover:bg-emerald-400 disabled:bg-emerald-500/40 disabled:text-zinc-950/70"
                  onClick={() => void handleOpenPr()}
                >
                  {submitting ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      Opening PR...
                    </>
                  ) : (
                    `Open a PR in ${repoShortName}`
                  )}
                </Button>
                {hasChanges && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={submitting}
                    className="px-2.5 text-xs text-zinc-300"
                    onClick={handleDiscard}
                  >
                    Discard
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-2 border-t border-zinc-800 bg-zinc-950/90 px-3 py-2 text-xs text-zinc-400 sm:px-4">
              <Lock className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
              <p className="min-w-0 break-words">
                {formatPinnedFooter(sourceKind, factoryName, factorySource, gitSha, readOnlyReason)}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
