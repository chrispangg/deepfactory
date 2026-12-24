"use client";

import {
  AlertTriangle,
  Award,
  Bot,
  CheckCircle2,
  Cpu,
  FileCode2,
  FileText,
  FlaskConical,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Webhook,
  Workflow,
  XCircle,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api-client";
import { SAMPLE_FACTORY_FILES, SAMPLE_MODE_WRITE_NOTICE } from "@/lib/sample-data";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  FactoryEditableFile,
  FactoryFileCategory,
  SpecDiagnostic,
} from "@/types/api";

interface FactoryStudioViewProps {
  isSampleMode?: boolean;
  onFactorySaved?: () => void;
}

const CATEGORY_META: Record<
  FactoryFileCategory,
  { label: string; icon: typeof FileCode2 }
> = {
  manifest: { label: "Manifest", icon: Workflow },
  worker: { label: "Workers", icon: Bot },
  stage: { label: "Stages", icon: GitBranch },
  scorer: { label: "Scorers", icon: Award },
  runner: { label: "Runners", icon: Cpu },
  automation: { label: "Automations", icon: Zap },
  webhook: { label: "Webhooks", icon: Webhook },
  skill: { label: "Skills", icon: Sparkles },
  benchmark: { label: "Benchmarks", icon: FlaskConical },
};

const CATEGORY_ORDER: FactoryFileCategory[] = [
  "manifest",
  "worker",
  "stage",
  "scorer",
  "runner",
  "automation",
  "webhook",
  "skill",
  "benchmark",
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function FactoryStudioView({
  isSampleMode = false,
  onFactorySaved,
}: FactoryStudioViewProps) {
  const [factoryName, setFactoryName] = useState<string>("");
  const [files, setFiles] = useState<FactoryEditableFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [diagnostics, setDiagnostics] = useState<SpecDiagnostic[]>([]);
  const [lastCheckState, setLastCheckState] = useState<
    { ok: boolean; saved: boolean; path: string; checkedAt: string } | null
  >(null);
  const [sampleNotice, setSampleNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadFiles = useCallback(
    async (preserveSelection = true) => {
      if (isSampleMode) {
        setFactoryName(SAMPLE_FACTORY_FILES.factoryName);
        setFiles(SAMPLE_FACTORY_FILES.files);
        setSelectedPath((prev) => {
          if (preserveSelection && prev && SAMPLE_FACTORY_FILES.files.some((f) => f.path === prev)) {
            return prev;
          }
          return SAMPLE_FACTORY_FILES.files[0]?.path ?? null;
        });
        setError(null);
        setLoading(false);
        return;
      }
      try {
        const res = await api.listFactoryFiles();
        setFactoryName(res.factoryName);
        setFiles(res.files);
        setSelectedPath((prev) => {
          if (preserveSelection && prev && res.files.some((f) => f.path === prev)) {
            return prev;
          }
          return res.files[0]?.path ?? null;
        });
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [isSampleMode],
  );

  useEffect(() => {
    void loadFiles(false);
  }, [loadFiles]);

  const activeFile = useMemo(
    () => files.find((f) => f.path === selectedPath) ?? null,
    [files, selectedPath],
  );

  const activeContent = activeFile
    ? (drafts[activeFile.path] ?? activeFile.content)
    : "";

  const isDirty = activeFile
    ? drafts[activeFile.path] !== undefined && drafts[activeFile.path] !== activeFile.content
    : false;

  const groupedFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? files.filter(
          (f) => f.path.toLowerCase().includes(q) || f.category.toLowerCase().includes(q),
        )
      : files;

    const map = new Map<FactoryFileCategory, FactoryEditableFile[]>();
    for (const cat of CATEGORY_ORDER) map.set(cat, []);
    for (const file of filtered) {
      const list = map.get(file.category);
      if (list) list.push(file);
    }
    return CATEGORY_ORDER.filter((cat) => (map.get(cat)?.length ?? 0) > 0).map((cat) => ({
      category: cat,
      meta: CATEGORY_META[cat],
      items: map.get(cat)!,
    }));
  }, [files, searchQuery]);

  const lineCount = useMemo(() => activeContent.split("\n").length, [activeContent]);

  const handleValidateOrSave = useCallback(
    async (validateOnly: boolean) => {
      if (!activeFile) return;
      if (isSampleMode) {
        setError(null);
        const isEmpty = activeContent.trim().length === 0;
        const previewDiagnostics: SpecDiagnostic[] = isEmpty
          ? [
              {
                severity: "error",
                code: "EMPTY_SPEC_FILE",
                message: "Spec file cannot be empty.",
                file: activeFile.path,
                line: 1,
              },
            ]
          : [];
        setDiagnostics(previewDiagnostics);
        setLastCheckState({
          ok: !isEmpty,
          saved: false,
          path: activeFile.path,
          checkedAt: new Date().toLocaleTimeString(),
        });
        setSampleNotice(
          validateOnly
            ? "Preview syntax check completed locally. Full Open Factory Spec v0.2.0 overlay compilation runs on a live `specfoundry serve` backend."
            : SAMPLE_MODE_WRITE_NOTICE,
        );
        return;
      }

      if (validateOnly) setValidating(true);
      else setSaving(true);
      setError(null);
      setSampleNotice(null);

      try {
        const res = await api.saveFactoryFile({
          path: activeFile.path,
          content: activeContent,
          validateOnly,
        });
        setDiagnostics(res.diagnostics ?? []);
        setLastCheckState({
          ok: res.ok,
          saved: res.saved,
          path: res.path,
          checkedAt: new Date().toLocaleTimeString(),
        });

        if (res.ok && res.saved) {
          setFiles((prev) =>
            prev.map((f) =>
              f.path === activeFile.path
                ? {
                    ...f,
                    content: activeContent,
                    sizeBytes: new TextEncoder().encode(activeContent).byteLength,
                  }
                : f,
            ),
          );
          setDrafts((prev) => {
            const next = { ...prev };
            delete next[activeFile.path];
            return next;
          });
          onFactorySaved?.();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setValidating(false);
        setSaving(false);
      }
    },
    [activeFile, activeContent, isSampleMode, onFactorySaved],
  );

  const handleRevert = () => {
    if (!activeFile) return;
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[activeFile.path];
      return next;
    });
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleValidateOrSave(false);
      return;
    }
    if (e.key === "Tab" && activeFile) {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const updated = `${activeContent.slice(0, start)}  ${activeContent.slice(end)}`;
      setDrafts((prev) => ({ ...prev, [activeFile.path]: updated }));
      requestAnimationFrame(() => {
        target.selectionStart = start + 2;
        target.selectionEnd = start + 2;
      });
    }
  };

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  if (loading && files.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-12 text-xs text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
        Loading Open Factory Spec workspace...
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col lg:grid lg:grid-cols-[290px_1fr]">
      {/* Left Pane: Factory File Explorer */}
      <aside className="flex shrink-0 flex-col border-b border-zinc-800/90 bg-zinc-950 lg:min-h-0 lg:border-r lg:border-b-0">
        <div className="flex items-center justify-between border-b border-zinc-800/70 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="truncate text-[11px] font-medium uppercase tracking-wider text-zinc-300">
              {factoryName || "Factory Studio"}
            </span>
          </div>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6 text-zinc-400 hover:text-zinc-100"
            aria-label="Reload factory files"
            onClick={() => void loadFiles(true)}
          >
            <RefreshCw className="h-3 w-3" />
          </Button>
        </div>

        <div className="border-b border-zinc-800/70 p-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-zinc-500" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter spec files..."
              className="h-7 border-zinc-800 bg-zinc-900/70 pl-8 text-xs text-zinc-200 placeholder:text-zinc-500"
            />
          </div>
        </div>

        <div className="max-h-60 overflow-y-auto p-2 space-y-3 lg:max-h-none lg:flex-1">
          {groupedFiles.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-500">
              No editable Open Factory Spec files match this filter.
            </div>
          ) : (
            groupedFiles.map(({ category, meta, items }) => {
              const Icon = meta.icon;
              return (
                <div key={category} className="space-y-1">
                  <div className="flex items-center justify-between px-2 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                    <span className="inline-flex items-center gap-1.5">
                      <Icon className="h-3 w-3" />
                      {meta.label}
                    </span>
                    <span className="font-mono">{items.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {items.map((file) => {
                      const active = file.path === selectedPath;
                      const fileDirty =
                        drafts[file.path] !== undefined && drafts[file.path] !== file.content;
                      return (
                        <button
                          key={file.path}
                          type="button"
                          onClick={() => setSelectedPath(file.path)}
                          className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                            active
                              ? "border border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                              : "border border-transparent text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {file.language === "yaml" ? (
                              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                            ) : (
                              <FileText className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />
                            )}
                            <span className="truncate font-mono text-[11px]">{file.path}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5">
                            {fileDirty && (
                              <span
                                className="h-2 w-2 rounded-full bg-amber-400"
                                title="Unsaved changes"
                              />
                            )}
                            <span className="font-mono text-[10px] text-zinc-500">
                              {formatBytes(file.sizeBytes)}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Right Pane: Code Editor + Compiler Diagnostics */}
      <section className="flex min-h-0 flex-1 flex-col bg-zinc-950 lg:overflow-y-auto">
        {!activeFile ? (
          <div className="flex flex-1 items-center justify-center p-8 text-center">
            <div className="max-w-sm space-y-2">
              <FileCode2 className="mx-auto h-8 w-8 text-zinc-600" />
              <p className="text-sm font-medium text-zinc-300">Select a factory file to edit</p>
              <p className="text-xs text-zinc-500">
                Inspect and edit <span className="font-mono">factory.yaml</span>, worker prompts,
                stages, scorers, runners, automations, and webhooks with live Open Factory Spec
                v0.2.0 validation.
              </p>
            </div>
          </div>
        ) : (
          <>
            {/* Editor Toolbar */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-950 px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="truncate font-mono text-xs font-semibold text-zinc-100">
                  {activeFile.path}
                </span>
                <Badge
                  variant="outline"
                  className="border-zinc-700 font-mono text-[10px] text-zinc-400"
                >
                  {activeFile.language}
                </Badge>
                <span className="font-mono text-[10px] text-zinc-500">
                  {lineCount} lines · {formatBytes(new TextEncoder().encode(activeContent).byteLength)}
                </span>
                {isDirty && (
                  <Badge className="bg-amber-500/15 font-mono text-[10px] text-amber-300 hover:bg-amber-500/15">
                    modified
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-2">
                {isDirty && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2.5 text-xs text-zinc-400 hover:text-zinc-100"
                    onClick={handleRevert}
                  >
                    <RotateCcw className="mr-1.5 h-3 w-3" />
                    Revert
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={validating || saving}
                  onClick={() => void handleValidateOrSave(true)}
                  className="h-7 border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  {validating ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="mr-1.5 h-3.5 w-3.5 text-sky-400" />
                  )}
                  Validate
                </Button>
                <Button
                  size="sm"
                  disabled={saving || validating}
                  onClick={() => void handleValidateOrSave(false)}
                  className="h-7 bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-500"
                >
                  {saving ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  Save
                </Button>
              </div>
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

            {error && (
              <div className="shrink-0 border-b border-rose-500/30 bg-rose-950/40 px-4 py-1.5 text-xs text-rose-200">
                {error}
              </div>
            )}

            {/* Below lg the page scrolls, so there is no height to fill and the editor sets its own. */}
            <textarea
              // Opens each file at its top instead of at the last file's scroll position.
              key={activeFile.path}
              value={activeContent}
              onChange={(e) =>
                setDrafts((prev) => ({ ...prev, [activeFile.path]: e.target.value }))
              }
              onKeyDown={handleEditorKeyDown}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-label={`Editor for ${activeFile.path}`}
              className="block h-[70svh] min-h-80 w-full shrink-0 resize-none bg-zinc-950 p-4 font-mono text-xs leading-6 text-zinc-100 focus:outline-none selection:bg-emerald-500/30 lg:h-auto lg:min-h-40 lg:flex-1"
            />

            {/* Live Open Factory Spec v0.2.0 Compiler Diagnostics Panel */}
            <div className="shrink-0 border-t border-zinc-800/90 bg-zinc-900/50">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/70 px-4 py-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                    Open Factory Spec v0.2.0 Compiler
                  </span>
                  {lastCheckState ? (
                    lastCheckState.ok ? (
                      <Badge className="bg-emerald-500/15 font-mono text-[10px] text-emerald-300 hover:bg-emerald-500/15">
                        <CheckCircle2 className="mr-1 h-3 w-3" />
                        {lastCheckState.saved ? "Saved & Valid" : "Valid Spec"} (
                        {lastCheckState.checkedAt})
                      </Badge>
                    ) : (
                      <Badge className="bg-rose-500/15 font-mono text-[10px] text-rose-300 hover:bg-rose-500/15">
                        <XCircle className="mr-1 h-3 w-3" />
                        Validation Failed — Disk Unchanged ({lastCheckState.checkedAt})
                      </Badge>
                    )
                  ) : (
                    <span className="font-mono text-[10px] text-zinc-500">
                      Click Validate or Save (Ctrl/Cmd+S) to run overlay compilation
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 font-mono text-[10px]">
                  <span className={errorCount > 0 ? "text-rose-400" : "text-zinc-500"}>
                    {errorCount} error{errorCount === 1 ? "" : "s"}
                  </span>
                  <span className="text-zinc-600">·</span>
                  <span className={warningCount > 0 ? "text-amber-400" : "text-zinc-500"}>
                    {warningCount} warning{warningCount === 1 ? "" : "s"}
                  </span>
                </div>
              </div>

              <div className="max-h-44 overflow-y-auto p-3">
                {diagnostics.length === 0 ? (
                  <div className="flex items-center gap-2 px-1 text-xs text-zinc-500">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/70" />
                    {lastCheckState
                      ? "Zero diagnostics reported by the v0.2.0 compiler."
                      : "Ready. Changes are validated against a temporary factory overlay before writing to disk."}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {diagnostics.map((d, idx) => {
                      const isErr = d.severity === "error";
                      const location =
                        d.line !== undefined
                          ? `${d.file}:${d.line}${d.column !== undefined ? `:${d.column}` : ""}`
                          : d.file;
                      const canJump = files.some((f) => f.path === d.file);
                      return (
                        <div
                          key={`${d.code}-${d.file}-${d.line ?? 0}-${idx}`}
                          className={`flex items-start gap-2.5 rounded-md border px-3 py-2 text-xs ${
                            isErr
                              ? "border-rose-500/35 bg-rose-950/30 text-rose-100"
                              : "border-amber-500/35 bg-amber-950/25 text-amber-100"
                          }`}
                        >
                          {isErr ? (
                            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                          ) : (
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                          )}
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                              <span className="font-semibold">{d.code}</span>
                              {canJump ? (
                                <button
                                  type="button"
                                  onClick={() => setSelectedPath(d.file)}
                                  className="underline decoration-dotted underline-offset-2 hover:text-white"
                                >
                                  {location}
                                </button>
                              ) : (
                                <span className="text-zinc-300">{location}</span>
                              )}
                              {d.instancePath && (
                                <span className="text-zinc-400">{d.instancePath}</span>
                              )}
                            </div>
                            <p className="text-xs leading-relaxed text-zinc-200/95">{d.message}</p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
