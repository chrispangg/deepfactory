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
  countChanges,
  type DiffRow,
  type FileChange,
  formatBytes,
  getInitiallyOpenPaths,
} from "../utils/run-changes";

const ROWS_PER_PAGE = 1000;

const ROW_CLASSES: Record<DiffRow["kind"], string> = {
  context: "text-muted-foreground",
  add: "bg-diff-add-bg text-diff-add-fg",
  delete: "bg-diff-del-bg text-diff-del-fg",
  hunk: "bg-muted text-muted-foreground",
  note: "text-muted-foreground italic",
};

const ROW_SIGNS: Partial<Record<DiffRow["kind"], string>> = { add: "+", delete: "-" };

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 gap-2 font-mono text-xs tabular-nums">
      {additions > 0 && <span className="text-status-ok">+{additions.toLocaleString()}</span>}
      {deletions > 0 && <span className="text-status-fail">−{deletions.toLocaleString()}</span>}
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
    <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-2 font-mono text-xs text-muted-foreground">
      {file.status === "added" && <span className="text-status-ok">New</span>}
      {file.status === "deleted" && <span className="text-status-fail">Deleted</span>}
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
        <span className="min-w-0 shrink-[999] truncate text-muted-foreground">
          {file.path.slice(0, nameStart)}
        </span>
        <span className="min-w-0 truncate">{file.path.slice(nameStart)}</span>
      </span>
      {file.previousPath && (
        <span className="mt-0.5 block truncate text-xs text-muted-foreground" title={file.previousPath}>
          Renamed from <span className="font-mono">{file.previousPath}</span>
        </span>
      )}
      {file.modeChange && (
        <span className="mt-0.5 block text-xs text-muted-foreground">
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
                "grid grid-cols-[2.75rem_1.125rem_1fr] pr-4 whitespace-pre",
                ROW_CLASSES[row.kind],
              )}
            >
              <span className="pr-2.5 text-right text-muted-foreground/80 select-none">{row.line}</span>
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
          className="w-full border-t border-border px-4 py-2.5 text-left font-mono text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          Show {Math.min(hidden, ROWS_PER_PAGE).toLocaleString()} more lines ({hidden.toLocaleString()}{" "}
          left)
        </button>
      )}
      {hidden <= 0 && file.shownBytes !== undefined && file.sizeBytes !== undefined && (
        <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
          This file is too large to show in full. These are the first {formatBytes(file.shownBytes)} of{" "}
          {formatBytes(file.sizeBytes)}.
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
      <li className="border-b border-border">
        <h3 className={cn(headerClass, "pl-10 font-normal text-foreground/85")}>
          <FilePath file={file} />
          <FileSummary file={file} />
        </h3>
      </li>
    );
  }

  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li className="border-b border-border">
      <h3 className={cn("sticky top-0 z-10 font-normal", open ? "bg-card" : "bg-background")}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={onToggle}
          className={cn(
            headerClass,
            "outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal",
            open ? "text-foreground" : "text-foreground/85",
          )}
        >
          <Chevron className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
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
      <p className="font-mono text-sm font-medium text-foreground">{title}</p>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{children}</p>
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
      className="size-8 text-muted-foreground hover:text-foreground"
      aria-label={copied ? "Patch copied" : "Copy patch"}
      title={hasNewFiles ? "Copy patch (without files git isn't tracking yet)" : "Copy patch"}
      onClick={() => void copy()}
    >
      {copied ? <Check className="size-4 text-status-ok" /> : <Copy className="size-4" />}
    </Button>
  );
}

interface ChangesViewProps {
  diff: RunDiffResponse | null;
  files: RunFilesResponse | null;
  loading?: boolean;
  /** Chat provides its own pane heading above the file summary. */
  showHeading?: boolean;
  error?: string;
  /** Chooses whose changes these are, under the header. */
  picker?: ReactNode;
}

/**
 * A run's changes, one collapsible section per file. Fills its container and scrolls inside it, and
 * adapts to the container's width rather than the window's, so it fits a side panel or a full page.
 */
export const ChangesView = memo(function ChangesView({
  diff,
  files,
  loading = false,
  showHeading = true,
  error,
  picker,
}: ChangesViewProps) {
  const changes = useMemo(() => buildFileChanges(diff, files), [diff, files]);
  const initiallyOpen = useMemo(() => getInitiallyOpenPaths(changes), [changes]);
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());

  const isOpen = (path: string) => toggled.get(path) ?? initiallyOpen.has(path);
  const expandable = changes.filter((f) => f.rows.length > 0);
  const anyOpen = expandable.some((f) => isOpen(f.path));

  const { additions, deletions, uncounted } = countChanges(changes);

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
      <div className="flex h-full items-center justify-center gap-2 p-8 font-mono text-xs text-muted-foreground">
        <Loader2 className="size-4 animate-spin text-signal-text" aria-hidden />
        Loading changes
      </div>
    );
  } else if (error) {
    body = <EmptyState title="Changes unavailable">{error}</EmptyState>;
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
    <section aria-label="Changes" className="@container flex h-full min-h-0 flex-col bg-background">
      {picker}
      {(showHeading || changes.length > 0) && (
        <div
          className={cn(
            "flex shrink-0 items-center gap-2 border-b border-border pr-2 pl-4",
            showHeading ? "h-12" : "h-10",
          )}
        >
          {showHeading && (
            <h2 className="font-mono text-xs font-semibold text-foreground uppercase">Changes</h2>
          )}
          {changes.length > 0 && (
            <div className="flex min-w-0 items-center gap-2 overflow-hidden">
              <span className="shrink-0 font-mono text-xs text-muted-foreground">
                {changes.length} {changes.length === 1 ? "file" : "files"}
              </span>
              <LineCounts additions={additions} deletions={deletions} />
              {uncounted > 0 && (
                <span className="hidden truncate font-mono text-xs text-muted-foreground @lg:inline">
                  not counting {uncounted} large {uncounted === 1 ? "file" : "files"}
                </span>
              )}
            </div>
          )}
          <div className="ml-auto flex shrink-0 items-center @sm:gap-1">
            {expandable.length > 1 && (
              <Button
                size="icon"
                variant="ghost"
                className="size-8 text-muted-foreground hover:text-foreground"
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
              <CopyPatchButton patch={diff.unifiedDiff} hasNewFiles={diff.untrackedFiles.length > 0} />
            )}
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </section>
  );
});
