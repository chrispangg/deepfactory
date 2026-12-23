"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Loader2,
} from "lucide-react";
import { memo, type ReactNode, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { RunDiffResponse, RunFilesResponse } from "@/types/api";
import {
  buildFileChanges,
  type DiffRow,
  type FileChange,
  formatBytes,
  getInitiallyOpenPaths,
} from "../utils/run-changes";

const ROWS_PER_PAGE = 1000;

const ROW_CLASSES: Record<DiffRow["kind"], string> = {
  context: "text-zinc-400",
  add: "bg-emerald-950/60 text-emerald-200",
  delete: "bg-rose-950/50 text-rose-200",
  hunk: "bg-zinc-900/60 text-zinc-500",
  note: "text-zinc-500 italic",
};

const ROW_SIGNS: Partial<Record<DiffRow["kind"], string>> = { add: "+", delete: "-" };

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 gap-2 font-mono text-xs tabular-nums">
      {additions > 0 && <span className="text-emerald-400">+{additions.toLocaleString()}</span>}
      {deletions > 0 && <span className="text-rose-400">−{deletions.toLocaleString()}</span>}
    </span>
  );
}

function FileSummary({ file }: { file: FileChange }) {
  const size = file.sizeBytes === undefined ? null : formatBytes(file.sizeBytes);
  let text: string | null = null;
  if (file.binary) text = size ? `Binary, ${size}` : "Binary";
  else if (file.contentsMissing) text = "Contents unavailable";
  else if (file.shownBytes !== undefined) text = size;
  else if (file.rows.length === 0 && file.status === "added") text = "Empty";

  return (
    <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-2 text-xs text-zinc-400">
      {file.status === "added" && <span>New</span>}
      {file.status === "deleted" && <span>Deleted</span>}
      {text ? (
        <span className="tabular-nums">{text}</span>
      ) : (
        <LineCounts additions={file.additions} deletions={file.deletions} />
      )}
    </span>
  );
}

function FilePath({ file }: { file: FileChange }) {
  const nameStart = file.path.lastIndexOf("/") + 1;
  return (
    <span className="min-w-0 py-2.5 text-left">
      {/* The folder shrinks first, so the file name stays readable in a narrow panel. */}
      <span className="flex min-w-0 font-mono text-xs" title={file.path}>
        <span className="min-w-0 shrink-[999] truncate">{file.path.slice(0, nameStart)}</span>
        <span className="min-w-0 truncate">{file.path.slice(nameStart)}</span>
      </span>
      {file.previousPath && (
        <span className="mt-0.5 block truncate text-xs text-zinc-500" title={file.previousPath}>
          Renamed from <span className="font-mono">{file.previousPath}</span>
        </span>
      )}
      {file.modeChange && (
        <span className="mt-0.5 block text-xs text-zinc-500">
          File mode changed from {file.modeChange.from} to {file.modeChange.to}
        </span>
      )}
    </span>
  );
}

function FileRows({ file }: { file: FileChange }) {
  const [limit, setLimit] = useState(ROWS_PER_PAGE);
  const hidden = file.rows.length - limit;

  return (
    <>
      <div className="overflow-x-auto" tabIndex={0} role="group" aria-label={`Lines in ${file.path}`}>
        <div className="w-max min-w-full pb-1.5 font-mono text-xs leading-5 [tab-size:4]">
          {file.rows.slice(0, limit).map((row, i) => (
            <div
              key={i}
              className={cn(
                "grid grid-cols-[2.75rem_1.125rem_1fr] whitespace-pre pr-4",
                ROW_CLASSES[row.kind],
              )}
            >
              <span className="select-none pr-2.5 text-right text-zinc-500">{row.line}</span>
              <span className="select-none">{ROW_SIGNS[row.kind]}</span>
              <span>{row.text || (row.kind === "hunk" ? "⋯" : " ")}</span>
            </div>
          ))}
        </div>
      </div>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setLimit((v) => v + ROWS_PER_PAGE)}
          className="w-full border-t border-zinc-800 px-4 py-2.5 text-left text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
        >
          Show {Math.min(hidden, ROWS_PER_PAGE).toLocaleString()} more lines (
          {hidden.toLocaleString()} left)
        </button>
      )}
      {hidden <= 0 && file.shownBytes !== undefined && file.sizeBytes !== undefined && (
        <p className="border-t border-zinc-800 px-4 py-2.5 text-xs text-zinc-400">
          This file is too large to show in full. These are the first{" "}
          {formatBytes(file.shownBytes)} of {formatBytes(file.sizeBytes)}.
        </p>
      )}
    </>
  );
}

function FileSection({
  file,
  open,
  onToggle,
}: {
  file: FileChange;
  open: boolean;
  onToggle: () => void;
}) {
  const bodyId = useId();
  const headerClass = "flex min-h-[42px] w-full items-center gap-2.5 px-4";

  if (file.rows.length === 0) {
    return (
      <li className="border-b border-zinc-800">
        <h3 className={cn(headerClass, "pl-10 font-normal text-zinc-300")}>
          <FilePath file={file} />
          <FileSummary file={file} />
        </h3>
      </li>
    );
  }

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li className="border-b border-zinc-800">
      <h3 className={cn("sticky top-0 z-10 font-normal", open ? "bg-zinc-900" : "bg-zinc-950")}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggle}
          className={cn(
            headerClass,
            "outline-none hover:bg-zinc-900 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-zinc-500",
            open ? "text-zinc-100" : "text-zinc-300",
          )}
        >
          <Chevron className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
          <FilePath file={file} />
          <FileSummary file={file} />
        </button>
      </h3>
      {open && (
        <div id={bodyId}>
          <FileRows file={file} />
        </div>
      )}
    </li>
  );
}

function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 p-8 text-center">
      <p className="text-sm font-medium text-zinc-200">{title}</p>
      <p className="max-w-sm text-xs leading-relaxed text-zinc-400">{children}</p>
    </div>
  );
}

function CopyPatchButton({ patch, hasNewFiles }: { patch: string; hasNewFiles: boolean }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(patch);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <Button
      size="icon"
      variant="ghost"
      className="size-8 text-zinc-400 hover:text-zinc-100"
      aria-label={copied ? "Patch copied" : "Copy patch"}
      title={hasNewFiles ? "Copy patch (without files git isn't tracking yet)" : "Copy patch"}
      onClick={() => void copy()}
    >
      {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
    </Button>
  );
}

interface ChangesViewProps {
  diff: RunDiffResponse | null;
  files: RunFilesResponse | null;
  loading?: boolean;
  /** Extra header controls, such as a PR link or a close button. */
  actions?: ReactNode;
}

/**
 * A run's changes, one collapsible section per file. Fills its container and scrolls inside it, and
 * adapts to the container's width rather than the window's, so it fits a side panel or a full page.
 */
export const ChangesView = memo(function ChangesView({
  diff,
  files,
  loading = false,
  actions,
}: ChangesViewProps) {
  const changes = useMemo(() => buildFileChanges(diff, files), [diff, files]);
  const initiallyOpen = useMemo(() => getInitiallyOpenPaths(changes), [changes]);
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());

  const isOpen = (path: string) => toggled.get(path) ?? initiallyOpen.has(path);
  const expandable = changes.filter((f) => f.rows.length > 0);
  const anyOpen = expandable.some((f) => isOpen(f.path));

  const counted = changes.filter((f) => f.shownBytes === undefined);
  const uncounted = changes.length - counted.length;
  const additions = counted.reduce((sum, f) => sum + f.additions, 0);
  const deletions = counted.reduce((sum, f) => sum + f.deletions, 0);

  let body: ReactNode;
  if (changes.length > 0) {
    body = (
      <ul>
        {changes.map((file) => (
          <FileSection
            key={file.path}
            file={file}
            open={isOpen(file.path)}
            onToggle={() => setToggled(new Map(toggled).set(file.path, !isOpen(file.path)))}
          />
        ))}
      </ul>
    );
  } else if (loading) {
    body = (
      <div className="flex h-full items-center justify-center gap-2 p-8 text-xs text-zinc-400">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Loading changes
      </div>
    );
  } else if (!diff?.snapshotKey) {
    body = (
      <EmptyState title="No changes yet">
        Changes to the run&apos;s repository appear here each time the agent finishes a turn.
      </EmptyState>
    );
  } else if (!diff.branchName) {
    body = (
      <EmptyState title="No repository">
        This run has no repository, so there are no changes to show.
      </EmptyState>
    );
  } else {
    body = (
      <EmptyState title="No files changed">
        The agent hasn&apos;t changed anything in the repository.
      </EmptyState>
    );
  }

  return (
    <section aria-label="Changes" className="@container flex h-full min-h-0 flex-col bg-zinc-950">
      <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-zinc-800 pl-4 pr-2">
        <h2 className="text-sm font-medium text-zinc-100">Changes</h2>
        {changes.length > 0 && (
          <>
            <span className="shrink-0 text-xs text-zinc-400">
              {changes.length} {changes.length === 1 ? "file" : "files"}
            </span>
            <LineCounts additions={additions} deletions={deletions} />
            {uncounted > 0 && (
              <span className="hidden truncate text-xs text-zinc-500 @lg:inline">
                not counting {uncounted} large {uncounted === 1 ? "file" : "files"}
              </span>
            )}
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {expandable.length > 1 && (
            <Button
              size="icon"
              variant="ghost"
              className="size-8 text-zinc-400 hover:text-zinc-100"
              aria-label={anyOpen ? "Collapse all files" : "Expand all files"}
              title={anyOpen ? "Collapse all files" : "Expand all files"}
              onClick={() => setToggled(new Map(expandable.map((f) => [f.path, !anyOpen])))}
            >
              {anyOpen ? (
                <ChevronsDownUp className="size-4" />
              ) : (
                <ChevronsUpDown className="size-4" />
              )}
            </Button>
          )}
          {diff?.unifiedDiff && (
            <CopyPatchButton
              patch={diff.unifiedDiff}
              hasNewFiles={diff.untrackedFiles.length > 0}
            />
          )}
          {actions}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </section>
  );
});
