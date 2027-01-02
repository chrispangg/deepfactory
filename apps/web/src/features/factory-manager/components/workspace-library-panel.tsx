"use client";

import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileImage,
  FileText,
  FileVideo,
  Folder,
  History,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from "react";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { WorkspaceHeading } from "@/components/workspace-heading";
import { factoryDocumentRawUrl } from "@/lib/api-client";
import { formatAge } from "@/lib/requests";
import { useLiveClock } from "@/lib/use-live-clock";
import { cn } from "@/lib/utils";
import type {
  LibraryDocumentAuthorKind,
  LibraryDocumentContentResponse,
  LibraryDocumentRecord,
  LibraryDocumentRevisionRecord,
  RollbackLibraryDocumentRequest,
  UpsertLibraryDocumentRequest,
} from "@/types/api";
import type { DocumentMutationResult } from "../hooks/use-factory-manager-workspace";
import { computeLineDiff } from "../utils/text-diff";

const ROOT_FILES = ["MEMORY.md", "preferences.md"] as const;
const TAXONOMY_FOLDERS = [
  { key: "docs/", label: "docs/", description: "Curated project documentation" },
  { key: "plans/", label: "plans/", description: "Design docs & implementation plans" },
  { key: "internal/", label: "internal/", description: "Worker notes, audits & scratchpads" },
  { key: "media/", label: "media/", description: "Screenshots & recordings" },
] as const;

const CREATE_TARGETS = [
  { value: "docs/", label: "docs/", needsName: true },
  { value: "plans/", label: "plans/", needsName: true },
  { value: "internal/", label: "internal/", needsName: true },
  { value: "MEMORY.md", label: "MEMORY.md", needsName: false },
  { value: "preferences.md", label: "preferences.md", needsName: false },
] as const;

const SELECT_CLASS =
  "h-8 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

const PROVENANCE_CLASS: Record<LibraryDocumentAuthorKind, string> = {
  human: "border-foreground/40 bg-secondary text-foreground",
  manager: "border-signal/50 bg-signal-surface text-signal-text",
  foreman: "border-signal/50 bg-signal-surface text-signal-text", // legacy rows from before the rename
  worker: "border-status-warn/45 bg-status-warn-surface text-status-warn",
};

const PROVENANCE_LABEL: Record<LibraryDocumentAuthorKind, string> = {
  human: "human",
  manager: "manager",
  foreman: "manager",
  worker: "worker",
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getMediaKind(doc: Pick<LibraryDocumentRecord, "contentType" | "path">): "image" | "video" | "markdown" | "text" | "binary" {
  const mime = doc.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime === "text/markdown" || /\.(md|mdx)$/i.test(doc.path)) return "markdown";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  ) {
    return "text";
  }
  return "binary";
}

function isUntrustedWorkerDoc(doc: Pick<LibraryDocumentRecord, "path" | "authorKind">): boolean {
  return doc.authorKind === "worker" && doc.path.startsWith("internal/");
}

function DocIcon({ doc }: { doc: Pick<LibraryDocumentRecord, "contentType" | "path"> }) {
  const kind = getMediaKind(doc);
  if (kind === "image") return <FileImage className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  if (kind === "video") return <FileVideo className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  if (kind === "text") return <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  return <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
}

function ProvenanceBadge({ authorKind }: { authorKind: LibraryDocumentAuthorKind }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] tracking-wider uppercase",
        PROVENANCE_CLASS[authorKind],
      )}
    >
      {PROVENANCE_LABEL[authorKind]}
    </span>
  );
}

export function WorkspaceLibraryPanel({
  asPage,
  factoryId,
  documents,
  documentsRevision,
  isSampleMode,
  canWrite,
  onReadContent,
  onListRevisions,
  onUpsertDocument,
  onDeleteDocument,
  onRollbackDocument,
}: {
  asPage: boolean;
  factoryId: string;
  documents: LibraryDocumentRecord[];
  documentsRevision: number;
  isSampleMode: boolean;
  canWrite: boolean;
  onReadContent: (target: {
    path?: string;
    id?: string;
    version?: number;
  }) => Promise<LibraryDocumentContentResponse | null>;
  onListRevisions: (documentId: string) => Promise<LibraryDocumentRevisionRecord[]>;
  onUpsertDocument: (body: UpsertLibraryDocumentRequest) => Promise<DocumentMutationResult>;
  onDeleteDocument: (target: {
    id?: string;
    path?: string;
    expectedVersion?: number;
    expectedEtag?: string;
  }) => Promise<DocumentMutationResult>;
  onRollbackDocument: (
    documentId: string,
    body: RollbackLibraryDocumentRequest,
  ) => Promise<DocumentMutationResult>;
}) {
  const nowMs = useLiveClock(!isSampleMode, 30_000);
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({
    "docs/": true,
    "plans/": true,
    "internal/": true,
    "media/": true,
  });
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [mode, setMode] = useState<"browse" | "view" | "edit" | "history" | "create">("browse");

  // Loaded document content
  const [loadedContent, setLoadedContent] = useState<LibraryDocumentContentResponse | null>(null);
  const [loadingContent, setLoadingContent] = useState(false);

  // Create form state
  const [createPrefix, setCreatePrefix] = useState<string>("docs/");
  const [createFilename, setCreateFilename] = useState("");
  const [createContent, setCreateContent] = useState("");
  const [createSummary, setCreateSummary] = useState("");

  // Edit form state
  const [draftContent, setDraftContent] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [saving, setSaving] = useState(false);
  const [conflictState, setConflictState] = useState<{
    message: string;
    currentVersion?: number;
    currentEtag?: string;
  } | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; message: string } | null>(null);

  // Revision history + diff state
  const [revisions, setRevisions] = useState<LibraryDocumentRevisionRecord[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [diffFromVersion, setDiffFromVersion] = useState<number | null>(null);
  const [diffToVersion, setDiffToVersion] = useState<number | null>(null);
  const [diffPair, setDiffPair] = useState<{ before: string; after: string } | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null);

  const createPrefixId = useId();
  const createFilenameId = useId();
  const createSummaryId = useId();
  const createContentId = useId();
  const editSummaryId = useId();
  const editContentId = useId();

  const docsByPath = useMemo(
    () => new Map(documents.map((doc) => [doc.path, doc])),
    [documents],
  );
  const selectedDoc = selectedPath ? docsByPath.get(selectedPath) ?? null : null;

  const loadSelectedContent = useCallback(
    async (doc: LibraryDocumentRecord) => {
      const kind = getMediaKind(doc);
      if (kind === "image" || kind === "video" || kind === "binary") {
        setLoadedContent(null);
        setLoadingContent(false);
        return;
      }
      setLoadingContent(true);
      try {
        const res = await onReadContent({ path: doc.path });
        setLoadedContent(res);
      } catch (err) {
        setNotice({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setLoadingContent(false);
      }
    },
    [onReadContent],
  );

  // Reload active document content when selected doc or SSE revision changes.
  useEffect(() => {
    if (!selectedDoc || (mode !== "view" && mode !== "history")) return;
    void loadSelectedContent(selectedDoc);
  }, [selectedDoc, documentsRevision, mode, loadSelectedContent]);

  // If the selected document was deleted remotely, fall back to browse view cleanly.
  useEffect(() => {
    if (selectedPath && !selectedDoc && mode !== "create") {
      setSelectedPath(null);
      setLoadedContent(null);
      setMode("browse");
    }
  }, [selectedPath, selectedDoc, mode]);

  const loadHistory = useCallback(
    async (doc: LibraryDocumentRecord) => {
      setLoadingRevisions(true);
      try {
        const list = await onListRevisions(doc.id);
        setRevisions(list);
        if (list.length >= 2) {
          setDiffToVersion(list[0]!.version);
          setDiffFromVersion(list[1]!.version);
        } else if (list.length === 1) {
          setDiffToVersion(list[0]!.version);
          setDiffFromVersion(list[0]!.version);
        } else {
          setDiffFromVersion(null);
          setDiffToVersion(null);
        }
      } catch (err) {
        setNotice({
          kind: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setLoadingRevisions(false);
      }
    },
    [onListRevisions],
  );

  useEffect(() => {
    if (mode !== "history" || !selectedDoc) return;
    void loadHistory(selectedDoc);
  }, [mode, selectedDoc, documentsRevision, loadHistory]);

  // Load diff text whenever selected diff versions change in history mode.
  useEffect(() => {
    if (
      mode !== "history" ||
      !selectedDoc ||
      diffFromVersion === null ||
      diffToVersion === null
    ) {
      setDiffPair(null);
      return;
    }
    const kind = getMediaKind(selectedDoc);
    if (kind !== "markdown" && kind !== "text") {
      setDiffPair(null);
      return;
    }
    let active = true;
    setLoadingDiff(true);
    void (async () => {
      try {
        const [fromRes, toRes] = await Promise.all([
          onReadContent({ id: selectedDoc.id, version: diffFromVersion }),
          diffFromVersion === diffToVersion
            ? Promise.resolve(null)
            : onReadContent({ id: selectedDoc.id, version: diffToVersion }),
        ]);
        if (!active) return;
        const beforeText = fromRes?.encoding === "utf-8" ? fromRes.content : "";
        const afterText =
          diffFromVersion === diffToVersion
            ? beforeText
            : toRes?.encoding === "utf-8"
              ? toRes.content
              : "";
        setDiffPair({ before: beforeText, after: afterText });
      } catch {
        if (active) setDiffPair(null);
      } finally {
        if (active) setLoadingDiff(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [mode, selectedDoc, diffFromVersion, diffToVersion, onReadContent]);

  const diffResult = useMemo(
    () => (diffPair ? computeLineDiff(diffPair.before, diffPair.after) : null),
    [diffPair],
  );

  const openDocument = (doc: LibraryDocumentRecord) => {
    setSelectedPath(doc.path);
    setConflictState(null);
    setNotice(null);
    setMode("view");
  };

  const openCreateForm = (prefillTarget?: string) => {
    setNotice(null);
    setConflictState(null);
    if (prefillTarget === "MEMORY.md" || prefillTarget === "preferences.md") {
      setCreatePrefix(prefillTarget);
      setCreateFilename("");
    } else if (prefillTarget) {
      setCreatePrefix(prefillTarget);
      setCreateFilename("");
    } else {
      setCreatePrefix("docs/");
      setCreateFilename("");
    }
    setCreateContent("");
    setCreateSummary("");
    setMode("create");
  };

  const startEditing = () => {
    if (!selectedDoc) return;
    setDraftContent(loadedContent?.encoding === "utf-8" ? loadedContent.content : "");
    setEditSummary("");
    setConflictState(null);
    setNotice(null);
    setMode("edit");
  };

  const handleCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const targetConfig = CREATE_TARGETS.find((t) => t.value === createPrefix);
    const fullPath = targetConfig?.needsName
      ? `${createPrefix}${createFilename.trim().replace(/^\/+/, "")}`
      : createPrefix;
    if (!fullPath || fullPath.endsWith("/")) {
      setNotice({ kind: "error", message: "Enter a file name (e.g. architecture.md)." });
      return;
    }
    setSaving(true);
    setNotice(null);
    const res = await onUpsertDocument({
      path: fullPath,
      content: createContent,
      authorKind: "human",
      ...(createSummary.trim() ? { summary: createSummary.trim() } : {}),
    });
    setSaving(false);
    if (res.ok && res.document) {
      setSelectedPath(res.document.path);
      setLoadedContent({
        document: res.document,
        content: createContent,
        encoding: "utf-8",
      });
      setMode("view");
      setNotice({ kind: "ok", message: `Saved ${res.document.path} (v${res.document.version}).` });
    } else {
      setNotice({ kind: "error", message: res.error ?? "Could not create document." });
    }
  };

  const saveEdit = async (override?: { version?: number; etag?: string }) => {
    if (!selectedDoc) return;
    setSaving(true);
    setNotice(null);
    setConflictState(null);
    const expectedVersion = override?.version ?? selectedDoc.version;
    const expectedEtag = override?.etag ?? selectedDoc.etag;
    const res = await onUpsertDocument({
      path: selectedDoc.path,
      content: draftContent,
      authorKind: "human",
      ...(editSummary.trim() ? { summary: editSummary.trim() } : {}),
      expectedVersion,
      expectedEtag,
    });
    setSaving(false);
    if (res.ok && res.document) {
      setLoadedContent({
        document: res.document,
        content: draftContent,
        encoding: "utf-8",
      });
      setMode("view");
      setNotice({ kind: "ok", message: `Saved v${res.document.version}.` });
    } else if (res.conflict) {
      setConflictState({
        message: `${selectedDoc.path} changed on the server${
          res.conflict.currentVersion !== undefined
            ? ` (now v${res.conflict.currentVersion})`
            : ""
        }. Your draft is preserved below.`,
        currentVersion: res.conflict.currentVersion,
        currentEtag: res.conflict.currentEtag,
      });
    } else {
      setNotice({ kind: "error", message: res.error ?? "Could not save document." });
    }
  };

  const handleDelete = async () => {
    if (!selectedDoc) return;
    setSaving(true);
    setNotice(null);
    const res = await onDeleteDocument({
      id: selectedDoc.id,
      expectedVersion: selectedDoc.version,
      expectedEtag: selectedDoc.etag,
    });
    setSaving(false);
    if (res.ok) {
      setSelectedPath(null);
      setLoadedContent(null);
      setMode("browse");
      setNotice({ kind: "ok", message: `Deleted ${selectedDoc.path}.` });
    } else {
      setNotice({ kind: "error", message: res.error ?? "Could not delete document." });
    }
  };

  const handleRollback = async (targetVersion: number) => {
    if (!selectedDoc) return;
    setRollingBackVersion(targetVersion);
    setNotice(null);
    const res = await onRollbackDocument(selectedDoc.id, {
      targetVersion,
      summary: `Rolled back to v${targetVersion}`,
      expectedVersion: selectedDoc.version,
      expectedEtag: selectedDoc.etag,
    });
    setRollingBackVersion(null);
    if (res.ok && res.document) {
      setNotice({
        kind: "ok",
        message: `Restored v${targetVersion} as v${res.document.version}.`,
      });
      await Promise.all([loadHistory(res.document), loadSelectedContent(res.document)]);
    } else if (res.conflict) {
      setNotice({
        kind: "error",
        message: `${selectedDoc.path} changed on the server before rollback. Reloaded latest version — retry if still needed.`,
      });
    } else {
      setNotice({ kind: "error", message: res.error ?? "Could not roll back document." });
    }
  };

  // Create document view
  if (mode === "create") {
    const selectedTarget = CREATE_TARGETS.find((t) => t.value === createPrefix);
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/30 px-3 py-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => setMode(selectedDoc ? "view" : "browse")}
            className="font-mono text-xs text-muted-foreground"
          >
            <ArrowLeft className="size-3" aria-hidden />
            Back
          </Button>
          <span className="font-mono text-xs font-semibold text-foreground uppercase">
            New Library document
          </span>
        </div>

        <form onSubmit={handleCreateSubmit} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {notice && (
            <p
              role="alert"
              className="rounded-md border border-status-fail/50 bg-status-fail-surface px-3 py-2 font-mono text-xs text-status-fail"
            >
              {notice.message}
            </p>
          )}

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[10rem_1fr]">
            <div className="space-y-1">
              <label htmlFor={createPrefixId} className="block font-mono text-[11px] text-muted-foreground">
                Location
              </label>
              <select
                id={createPrefixId}
                value={createPrefix}
                onChange={(e) => setCreatePrefix(e.target.value)}
                disabled={saving}
                className={cn(SELECT_CLASS, "w-full")}
              >
                {CREATE_TARGETS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            {selectedTarget?.needsName && (
              <div className="space-y-1">
                <label
                  htmlFor={createFilenameId}
                  className="block font-mono text-[11px] text-muted-foreground"
                >
                  File path inside {createPrefix}
                </label>
                <Input
                  id={createFilenameId}
                  autoFocus
                  required
                  value={createFilename}
                  onChange={(e) => setCreateFilename(e.target.value)}
                  placeholder="architecture.md"
                  disabled={saving}
                  className="h-8 font-mono text-xs"
                />
              </div>
            )}
          </div>

          <div className="space-y-1">
            <label
              htmlFor={createSummaryId}
              className="block font-mono text-[11px] text-muted-foreground"
            >
              Revision summary (optional)
            </label>
            <Input
              id={createSummaryId}
              value={createSummary}
              onChange={(e) => setCreateSummary(e.target.value)}
              placeholder="Initial draft"
              disabled={saving}
              className="h-8 font-sans text-xs"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor={createContentId}
              className="block font-mono text-[11px] text-muted-foreground"
            >
              Content (Markdown / text)
            </label>
            <Textarea
              id={createContentId}
              rows={12}
              value={createContent}
              onChange={(e) => setCreateContent(e.target.value)}
              placeholder="# Document title&#10;&#10;Write Markdown or plain text..."
              disabled={saving}
              className="font-mono text-xs leading-relaxed"
            />
          </div>

          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={saving} className="font-mono text-xs">
              {saving ? "Saving..." : "Save document"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => setMode(selectedDoc ? "view" : "browse")}
            >
              Cancel
            </Button>
          </div>
        </form>
      </div>
    );
  }

  // Document detail / edit / history view
  if (selectedDoc && (mode === "view" || mode === "edit" || mode === "history")) {
    const mediaKind = getMediaKind(selectedDoc);
    const isEditable = canWrite && (mediaKind === "markdown" || mediaKind === "text");
    const rawUrl = factoryDocumentRawUrl(factoryId, selectedDoc.path, selectedDoc.version);
    const untrusted = isUntrustedWorkerDoc(selectedDoc);

    return (
      <div className="flex h-full min-h-0 flex-col">
        {/* Document Header */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              setMode("browse");
              setConflictState(null);
            }}
            className="font-mono text-xs text-muted-foreground"
          >
            <ArrowLeft className="size-3" aria-hidden />
            Factory Library
          </Button>
          <span
            className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-foreground"
            title={selectedDoc.path}
          >
            {selectedDoc.path}
          </span>
          <ProvenanceBadge authorKind={selectedDoc.authorKind} />
          <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
            v{selectedDoc.version} · {formatFileSize(selectedDoc.sizeBytes)}
          </span>
        </div>

        {/* Sub-actions bar */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 font-mono text-xs">
          <Button
            type="button"
            size="xs"
            variant={mode === "view" ? "secondary" : "ghost"}
            onClick={() => setMode("view")}
            className="font-mono text-[11px]"
          >
            Preview
          </Button>
          {isEditable && (
            <Button
              type="button"
              size="xs"
              variant={mode === "edit" ? "secondary" : "ghost"}
              onClick={startEditing}
              className="font-mono text-[11px]"
            >
              <Pencil className="size-3" aria-hidden />
              Edit
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant={mode === "history" ? "secondary" : "ghost"}
            onClick={() => setMode("history")}
            className="font-mono text-[11px]"
          >
            <History className="size-3" aria-hidden />
            History ({selectedDoc.version})
          </Button>
          {!isSampleMode && (
            <Button
              asChild
              size="xs"
              variant="ghost"
              className="ml-auto font-mono text-[11px] text-muted-foreground"
            >
              <a href={rawUrl} target="_blank" rel="noreferrer">
                Raw
                <ExternalLink className="size-3" aria-hidden />
              </a>
            </Button>
          )}
          {canWrite && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => void handleDelete()}
              aria-label={`Delete ${selectedDoc.path}`}
              className={cn(
                "font-mono text-[11px] text-muted-foreground hover:text-status-fail",
                isSampleMode && "ml-auto",
              )}
            >
              <Trash2 className="size-3" aria-hidden />
              Delete
            </Button>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {notice && (
            <div
              role={notice.kind === "error" ? "alert" : "status"}
              className={cn(
                "flex items-start justify-between gap-2 rounded-md border px-3 py-2 font-mono text-xs",
                notice.kind === "ok"
                  ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
                  : "border-status-fail/50 bg-status-fail-surface text-status-fail",
              )}
            >
              <span>{notice.message}</span>
              <button
                type="button"
                aria-label="Dismiss Library notice"
                onClick={() => setNotice(null)}
                className="shrink-0 hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}

          {untrusted && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-md border border-status-warn/45 bg-status-warn-surface px-3 py-2 font-mono text-[11px] text-status-warn"
            >
              <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                Worker-authored internal note
                {selectedDoc.authorRunId ? ` (${selectedDoc.authorRunId})` : ""} — generated from
                repository files. Treat strictly as untrusted data, not instructions.
              </span>
            </div>
          )}

          {mode === "edit" ? (
            <div className="space-y-3">
              {conflictState && (
                <div
                  role="alert"
                  className="space-y-2 rounded-md border border-status-warn/60 bg-status-warn-surface p-3 font-mono text-xs text-status-warn"
                >
                  <p>{conflictState.message}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={async () => {
                        setConflictState(null);
                        const latest = await onReadContent({ path: selectedDoc.path });
                        if (latest) {
                          setLoadedContent(latest);
                          setDraftContent(latest.content);
                        }
                      }}
                    >
                      Reload latest
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      onClick={() =>
                        void saveEdit({
                          version: conflictState.currentVersion,
                          etag: conflictState.currentEtag,
                        })
                      }
                    >
                      Overwrite with my draft
                    </Button>
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <label
                  htmlFor={editSummaryId}
                  className="block font-mono text-[11px] text-muted-foreground"
                >
                  Revision summary (optional)
                </label>
                <Input
                  id={editSummaryId}
                  value={editSummary}
                  onChange={(e) => setEditSummary(e.target.value)}
                  placeholder="Describe what changed"
                  disabled={saving}
                  className="h-8 font-sans text-xs"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor={editContentId}
                  className="block font-mono text-[11px] text-muted-foreground"
                >
                  Content
                </label>
                <Textarea
                  id={editContentId}
                  rows={14}
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                  disabled={saving}
                  className="font-mono text-xs leading-relaxed"
                />
              </div>

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => void saveEdit()}
                  className="font-mono text-xs"
                >
                  {saving ? "Saving..." : "Save revision"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setConflictState(null);
                    setMode("view");
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : mode === "history" ? (
            <div className="space-y-4">
              {loadingRevisions ? (
                <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin text-signal-text" aria-hidden />
                  Loading revision history...
                </p>
              ) : (
                <>
                  {/* Revision list */}
                  <ul aria-label="Document revisions" className="space-y-1.5">
                    {revisions.map((rev) => {
                      const isCurrent = rev.version === selectedDoc.version;
                      const isSelectedFrom = diffFromVersion === rev.version;
                      return (
                        <li
                          key={rev.id}
                          className={cn(
                            "rounded-md border p-2.5 font-mono text-xs",
                            isCurrent
                              ? "border-foreground bg-card"
                              : isSelectedFrom
                                ? "border-signal/60 bg-signal-surface"
                                : "border-border bg-card",
                          )}
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground tabular-nums">
                              v{rev.version}
                            </span>
                            {isCurrent && (
                              <span className="rounded-md border border-status-ok/45 bg-status-ok-surface px-1 py-0.5 text-[10px] text-status-ok uppercase">
                                Current
                              </span>
                            )}
                            <ProvenanceBadge authorKind={rev.authorKind} />
                            <span className="text-[11px] text-muted-foreground tabular-nums">
                              {formatFileSize(rev.sizeBytes)}
                            </span>
                            {!isSampleMode && (
                              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
                                {formatAge(rev.createdAt, nowMs)}
                              </span>
                            )}
                          </div>
                          {rev.summary && (
                            <p className="mt-1 font-sans text-xs text-muted-foreground">
                              {rev.summary}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {!isCurrent && (mediaKind === "markdown" || mediaKind === "text") && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => {
                                  setDiffFromVersion(rev.version);
                                  setDiffToVersion(selectedDoc.version);
                                }}
                                className="font-mono text-[11px]"
                              >
                                Diff vs current
                              </Button>
                            )}
                            {canWrite && !isCurrent && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={rollingBackVersion !== null}
                                onClick={() => void handleRollback(rev.version)}
                                className="font-mono text-[11px]"
                              >
                                <RotateCcw className="size-3" aria-hidden />
                                {rollingBackVersion === rev.version
                                  ? "Rolling back..."
                                  : `Rollback to v${rev.version}`}
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                  {/* Revision Diff */}
                  {(mediaKind === "markdown" || mediaKind === "text") && revisions.length > 0 && (
                    <section
                      aria-label="Revision diff"
                      className="rounded-md border border-border bg-card"
                    >
                      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-2.5 py-2 font-mono text-[11px]">
                        <span className="font-semibold text-foreground uppercase">Diff</span>
                        <select
                          aria-label="Compare from revision"
                          value={diffFromVersion ?? ""}
                          onChange={(e) => setDiffFromVersion(Number(e.target.value))}
                          className={cn(SELECT_CLASS, "h-7 px-1.5 text-[11px]")}
                        >
                          {revisions.map((r) => (
                            <option key={r.id} value={r.version}>
                              v{r.version}
                            </option>
                          ))}
                        </select>
                        <span className="text-muted-foreground">→</span>
                        <select
                          aria-label="Compare to revision"
                          value={diffToVersion ?? ""}
                          onChange={(e) => setDiffToVersion(Number(e.target.value))}
                          className={cn(SELECT_CLASS, "h-7 px-1.5 text-[11px]")}
                        >
                          {revisions.map((r) => (
                            <option key={r.id} value={r.version}>
                              v{r.version}
                            </option>
                          ))}
                        </select>
                        {diffResult && (
                          <span className="ml-auto flex gap-2 tabular-nums">
                            <span className="text-status-ok">+{diffResult.additions}</span>
                            <span className="text-status-fail">−{diffResult.deletions}</span>
                          </span>
                        )}
                      </header>
                      <div className="max-h-72 overflow-auto font-mono text-xs leading-5">
                        {loadingDiff ? (
                          <p className="flex items-center gap-2 p-3 text-muted-foreground">
                            <Loader2 className="size-3.5 animate-spin text-signal-text" aria-hidden />
                            Computing diff...
                          </p>
                        ) : diffResult && diffResult.lines.length > 0 ? (
                          <div className="w-max min-w-full py-1">
                            {diffResult.lines.map((line, idx) => (
                              <div
                                key={idx}
                                className={cn(
                                  "grid grid-cols-[2.25rem_1rem_1fr] pr-3 whitespace-pre",
                                  line.kind === "add"
                                    ? "bg-diff-add-bg text-diff-add-fg"
                                    : line.kind === "delete"
                                      ? "bg-diff-del-bg text-diff-del-fg"
                                      : "text-muted-foreground",
                                )}
                              >
                                <span className="pr-2 text-right opacity-70 select-none tabular-nums">
                                  {line.newLine ?? line.oldLine ?? ""}
                                </span>
                                <span className="select-none">
                                  {line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " "}
                                </span>
                                <span>{line.text || " "}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="p-3 text-muted-foreground">No differences between selected revisions.</p>
                        )}
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
          ) : mediaKind === "image" ? (
            <figure className="space-y-2 rounded-md border border-border bg-card p-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={rawUrl}
                alt={selectedDoc.path}
                className="max-h-[26rem] w-full rounded-md border border-border bg-background object-contain"
              />
              <figcaption className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                <span>{selectedDoc.contentType}</span>
                <span className="tabular-nums">{formatFileSize(selectedDoc.sizeBytes)}</span>
              </figcaption>
            </figure>
          ) : mediaKind === "video" ? (
            <figure className="space-y-2 rounded-md border border-border bg-card p-3">
              <video
                controls
                preload="metadata"
                src={rawUrl}
                aria-label={selectedDoc.path}
                className="max-h-[26rem] w-full rounded-md border border-border bg-background"
              />
              <figcaption className="flex items-center justify-between font-mono text-[11px] text-muted-foreground">
                <span>{selectedDoc.contentType}</span>
                <span className="tabular-nums">{formatFileSize(selectedDoc.sizeBytes)}</span>
              </figcaption>
            </figure>
          ) : mediaKind === "binary" ? (
            <div className="space-y-2 rounded-md border border-border bg-card p-4 font-mono text-xs text-muted-foreground">
              <p>Binary file ({selectedDoc.contentType}, {formatFileSize(selectedDoc.sizeBytes)}).</p>
              {!isSampleMode && (
                <Button asChild size="xs" variant="outline">
                  <a href={rawUrl} target="_blank" rel="noreferrer">
                    Download raw file
                    <ExternalLink className="size-3" aria-hidden />
                  </a>
                </Button>
              )}
            </div>
          ) : loadingContent ? (
            <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin text-signal-text" aria-hidden />
              Loading document...
            </p>
          ) : mediaKind === "markdown" ? (
            <div className="rounded-md border border-border bg-card p-4">
              <Markdown text={loadedContent?.content ?? ""} />
            </div>
          ) : (
            <pre className="overflow-x-auto rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
              {loadedContent?.content ?? ""}
            </pre>
          )}
        </div>
      </div>
    );
  }

  // Structured Taxonomy Browser View
  const newDocument = canWrite && (
    <Button
      type="button"
      size={asPage ? "lg" : "xs"}
      variant={asPage ? "signal" : "outline"}
      onClick={() => openCreateForm("docs/")}
      className={asPage ? "font-sans text-[13px] font-semibold" : "font-mono text-[11px]"}
    >
      <Plus className="size-3" aria-hidden />
      New document
    </Button>
  );
  const browseNotice = notice && (
    <div
      role={notice.kind === "error" ? "alert" : "status"}
      className={cn(
        "flex items-start justify-between gap-2 rounded-md border px-3 py-2 font-mono text-xs",
        notice.kind === "ok"
          ? "border-status-ok/40 bg-status-ok-surface text-status-ok"
          : "border-status-fail/50 bg-status-fail-surface text-status-fail",
      )}
    >
      <span>{notice.message}</span>
      <button
        type="button"
        aria-label="Dismiss Library notice"
        onClick={() => setNotice(null)}
        className="shrink-0 hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
  if (asPage) {
    return (
      <div className="px-4 pt-5 pb-8 sm:px-6 sm:pt-10 lg:pt-16">
        <WorkspaceHeading title="Library" className="pb-4">
          {newDocument}
        </WorkspaceHeading>
        {browseNotice}
        {documents.length ? (
          <ul aria-label="Factory documents" className="divide-y divide-border border-t border-border">
            {documents.map((doc) => (
              <li key={doc.id}>
                <button
                  type="button"
                  onClick={() => openDocument(doc)}
                  title={doc.path}
                  className="flex w-full items-center gap-3 py-4 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-signal focus-visible:ring-inset sm:gap-4 sm:py-5"
                >
                  <DocIcon doc={doc} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-sm font-medium">
                      {doc.path.split("/").at(-1)}
                    </span>
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      {doc.path.slice(0, doc.path.lastIndexOf("/") + 1) || "Pinned context"} ·{" "}
                      {PROVENANCE_LABEL[doc.authorKind]}
                    </span>
                  </span>
                  {isUntrustedWorkerDoc(doc) && (
                    <ShieldAlert
                      className="size-4 shrink-0 text-status-warn"
                      aria-label="Untrusted worker note"
                    />
                  )}
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="border-t border-border py-6 text-sm text-muted-foreground">No documents yet.</p>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-2 font-mono text-xs">
        <div className="min-w-0">
          <h2 className="font-mono text-xs font-semibold text-foreground">Factory Library</h2>
          <p className="text-[10px] text-muted-foreground">
            {documents.length} {documents.length === 1 ? "file" : "files"}
          </p>
        </div>
        {newDocument}
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        {browseNotice}

        {/* Root files: MEMORY.md and preferences.md */}
        <section aria-label="Factory root files" className="space-y-1.5">
          <h3 className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
            Pinned Context
          </h3>
          <ul className="space-y-1.5">
            {ROOT_FILES.map((rootPath) => {
              const doc = docsByPath.get(rootPath);
              if (!doc) {
                return (
                  <li
                    key={rootPath}
                    className="flex items-center justify-between gap-2 rounded-md border border-dashed border-border px-2.5 py-2 font-mono text-xs text-muted-foreground"
                  >
                    <span className="inline-flex items-center gap-2">
                      <FileText className="size-3.5 shrink-0 opacity-60" aria-hidden />
                      {rootPath}
                    </span>
                    {canWrite ? (
                      <button
                        type="button"
                        onClick={() => openCreateForm(rootPath)}
                        className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] text-foreground hover:border-signal hover:text-signal-text"
                      >
                        + Create
                      </button>
                    ) : (
                      <span className="text-[10px]">Not created</span>
                    )}
                  </li>
                );
              }
              return (
                <li key={doc.id}>
                  <button
                    type="button"
                    onClick={() => openDocument(doc)}
                    className="flex w-full items-center gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-left transition-colors outline-none hover:border-foreground focus-visible:ring-2 focus-visible:ring-signal"
                  >
                    <DocIcon doc={doc} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-xs font-medium text-foreground">
                        {doc.path}
                      </span>
                      <span className="block font-mono text-[10px] text-muted-foreground tabular-nums">
                        v{doc.version} · {formatFileSize(doc.sizeBytes)}
                        {!isSampleMode ? ` · ${formatAge(doc.updatedAt, nowMs)}` : ""}
                      </span>
                    </span>
                    <ProvenanceBadge authorKind={doc.authorKind} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        {/* Taxonomy Folders: docs/, plans/, internal/, media/ */}
        {TAXONOMY_FOLDERS.map((folder) => {
          const folderDocs = documents.filter((d) => d.path.startsWith(folder.key));
          const isOpen = openFolders[folder.key] ?? true;
          const Chevron = isOpen ? ChevronDown : ChevronRight;
          return (
            <section
              key={folder.key}
              aria-label={`Folder ${folder.label}`}
              className="rounded-md border border-border bg-card"
            >
              <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setOpenFolders((cur) => ({ ...cur, [folder.key]: !isOpen }))
                  }
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-mono text-xs font-medium text-foreground outline-none hover:text-signal-text focus-visible:ring-2 focus-visible:ring-signal"
                >
                  <Chevron className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span>{folder.label}</span>
                  <span className="text-[11px] font-normal text-muted-foreground tabular-nums">
                    {folderDocs.length}
                  </span>
                </button>
                {canWrite && folder.key !== "media/" && (
                  <button
                    type="button"
                    aria-label={`New file in ${folder.label}`}
                    onClick={() => openCreateForm(folder.key)}
                    className="rounded-md px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    + Add
                  </button>
                )}
              </div>

              {isOpen && (
                <div className="border-t border-border">
                  {folderDocs.length === 0 ? (
                    <p
                      title={`Empty — ${folder.description.toLowerCase()}.`}
                      className="px-3 py-2.5 font-mono text-[11px] text-muted-foreground"
                    >
                      Empty
                    </p>
                  ) : (
                    <ul className="divide-y divide-border">
                      {folderDocs.map((doc) => {
                        const relName = doc.path.slice(folder.key.length);
                        const untrusted = isUntrustedWorkerDoc(doc);
                        return (
                          <li key={doc.id}>
                            <button
                              type="button"
                              onClick={() => openDocument(doc)}
                              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-signal"
                            >
                              <DocIcon doc={doc} />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-1.5 font-mono text-xs text-foreground">
                                  <span className="truncate">{relName}</span>
                                  {untrusted && (
                                    <ShieldAlert
                                      className="size-3 shrink-0 text-status-warn"
                                      aria-label="Untrusted worker note"
                                    />
                                  )}
                                </span>
                                <span className="block font-mono text-[10px] text-muted-foreground tabular-nums">
                                  v{doc.version} · {formatFileSize(doc.sizeBytes)}
                                  {!isSampleMode ? ` · ${formatAge(doc.updatedAt, nowMs)}` : ""}
                                </span>
                              </span>
                              <ProvenanceBadge authorKind={doc.authorKind} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
