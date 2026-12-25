import { Check, Copy, FileCode2, FileText, Lock } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type {
  FactoryEditableFile,
  FactoryFileCategory,
  FactorySource,
} from "@/types/api";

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
): string {
  if (sourceKind === "repo" && factorySource) {
    return `Pinned to ${factorySource.owner}/${factorySource.name} (${factorySource.branch} at ${factorySource.commit.slice(0, 7)}). Later commits don't change this run.`;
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
}: FactoryFilesViewerProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const groups = useMemo(() => groupFiles(files), [files]);

  const activeFile = useMemo(() => {
    if (files.length === 0) return null;
    if (selectedPath) {
      const exact = files.find((f) => f.path === selectedPath);
      if (exact) return exact;
    }
    return files.find((f) => f.path === "factory.yaml") ?? files[0]!;
  }, [files, selectedPath]);

  const lines = useMemo(() => (activeFile ? activeFile.content.split("\n") : []), [activeFile]);

  const copyContent = async () => {
    if (!activeFile) return;
    try {
      await navigator.clipboard.writeText(activeFile.content);
      setCopiedPath(activeFile.path);
      window.setTimeout(() => {
        setCopiedPath((current) => (current === activeFile.path ? null : current));
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  if (!filesAvailable || files.length === 0) {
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
                  const FileIcon = file.language === "markdown" ? FileText : FileCode2;
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        aria-current={isActive ? "true" : undefined}
                        title={file.path}
                        onClick={() => onSelectPath(file.path)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-500",
                          isActive
                            ? "bg-zinc-800/90 text-zinc-100"
                            : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200",
                        )}
                      >
                        <FileIcon className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                        <span className="min-w-0 truncate">{file.path}</span>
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
                    {file.path}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      </div>

      {/* Read-only file content */}
      {activeFile && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2 sm:px-4">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="min-w-0 truncate font-mono text-xs font-medium text-zinc-100"
                title={activeFile.path}
              >
                {activeFile.path}
              </span>
              <span className="hidden shrink-0 text-xs text-zinc-500 sm:inline">
                {lines.length} {lines.length === 1 ? "line" : "lines"} ·{" "}
                {formatBytes(activeFile.sizeBytes)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-400">
                <Lock className="size-3" aria-hidden />
                Read-only
              </span>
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

          <div className="flex shrink-0 items-center gap-2 border-t border-zinc-800 bg-zinc-950/90 px-3 py-2 text-xs text-zinc-400 sm:px-4">
            <Lock className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
            <p className="min-w-0 break-words">
              {formatPinnedFooter(sourceKind, factoryName, factorySource, gitSha)}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
