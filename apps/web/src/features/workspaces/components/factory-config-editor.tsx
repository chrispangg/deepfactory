"use client";

import { CheckCircle2, FileCode2, Loader2, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type {
  FactoryConfigInfo,
  FactoryResolutionInfo,
  FactorySummaryInfo,
  SpecDiagnostic,
} from "@/types/api";

export interface FactoryConfigValidationOutcome {
  ok: boolean;
  saved?: boolean;
  diagnostics: SpecDiagnostic[];
  summary?: FactorySummaryInfo;
  error?: string;
  config?: FactoryConfigInfo | null;
  effectiveFactory?: FactoryResolutionInfo;
  allowTeamFactoryOverride?: boolean;
}

export interface FactoryConfigEditorProps {
  title: string;
  description: string;
  testId: string;
  config: FactoryConfigInfo | null;
  effectiveFactory?: FactoryResolutionInfo | null;
  canEdit: boolean;
  disabled?: boolean;
  disabledReason?: string;
  isSampleMode: boolean;
  onNotice: (message: string) => void;
  onValidate: (files: Record<string, string>) => Promise<FactoryConfigValidationOutcome>;
  onSave: (files: Record<string, string>) => Promise<FactoryConfigValidationOutcome>;
  onClear?: () => Promise<FactoryConfigValidationOutcome>;
  onLoadInstanceDefault?: () => Promise<Record<string, string> | null>;
}

function formatDiagnostics(diagnostics: SpecDiagnostic[]): string[] {
  return diagnostics.map(
    (diagnostic) =>
      `${diagnostic.severity.toUpperCase()}${diagnostic.file ? ` ${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}` : ""}` : ""}: ${diagnostic.message}`,
  );
}

export function FactoryConfigEditor({
  title,
  description,
  testId,
  config,
  effectiveFactory,
  canEdit,
  disabled = false,
  disabledReason,
  isSampleMode,
  onNotice,
  onValidate,
  onSave,
  onClear,
  onLoadInstanceDefault,
}: FactoryConfigEditorProps) {
  const editable = canEdit && !disabled && !isSampleMode;
  const [files, setFiles] = useState<Record<string, string>>(config?.files ?? {});
  const [selectedPath, setSelectedPath] = useState<string>(
    config?.files["factory.yaml"] !== undefined ? "factory.yaml" : (Object.keys(config?.files ?? {})[0] ?? ""),
  );
  const [newPath, setNewPath] = useState("");
  const [busy, setBusy] = useState<"validate" | "save" | "clear" | "load" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<SpecDiagnostic[]>([]);
  const [preview, setPreview] = useState<FactorySummaryInfo | undefined>(
    config
      ? {
          name: config.factoryName,
          schemaVersion: "0.2.0",
          workers: [],
          stages: [],
          scorers: [],
        }
      : undefined,
  );
  const pathId = useId();
  const contentId = useId();

  useEffect(() => {
    setFiles(config?.files ?? {});
    setSelectedPath(
      config?.files["factory.yaml"] !== undefined
        ? "factory.yaml"
        : (Object.keys(config?.files ?? {})[0] ?? ""),
    );
  }, [config?.factoryName, config?.snapshotId, config?.updatedAt]);

  const filePaths = useMemo(() => Object.keys(files).sort(), [files]);
  const activePath = selectedPath && Object.hasOwn(files, selectedPath) ? selectedPath : filePaths[0] ?? "";
  const activeContent = activePath ? (files[activePath] ?? "") : "";

  const addFile = () => {
    const trimmed = newPath.trim();
    if (!trimmed || !editable) return;
    if (Object.hasOwn(files, trimmed)) {
      setSelectedPath(trimmed);
      setNewPath("");
      return;
    }
    setFiles((current) => ({
      ...current,
      [trimmed]: trimmed === "factory.yaml" ? 'schemaVersion: "0.2.0"\nname: custom-factory\n' : "",
    }));
    setSelectedPath(trimmed);
    setNewPath("");
  };

  const removeFile = (path: string) => {
    if (!editable) return;
    setFiles((current) => {
      const next = { ...current };
      delete next[path];
      return next;
    });
    if (selectedPath === path) setSelectedPath(filePaths.find((item) => item !== path) ?? "");
  };

  const runAction = async (kind: "validate" | "save" | "clear" | "load") => {
    setBusy(kind);
    setError(null);
    setStatusMessage(null);
    try {
      if (kind === "load") {
        const loaded = await onLoadInstanceDefault?.();
        if (loaded && Object.keys(loaded).length > 0) {
          setFiles(loaded);
          setSelectedPath(loaded["factory.yaml"] !== undefined ? "factory.yaml" : Object.keys(loaded).sort()[0] ?? "");
          setStatusMessage("Loaded instance factory files into the draft.");
        } else {
          setError("Could not load the instance factory files.");
        }
        return;
      }
      if (kind === "clear") {
        const result = await onClear?.();
        if (!result) return;
        setDiagnostics(result.diagnostics ?? []);
        if (!result.ok) {
          setError(result.error ?? "Could not clear the factory configuration.");
          return;
        }
        setFiles({});
        setSelectedPath("");
        setPreview(undefined);
        setStatusMessage("Cleared configuration; this scope now falls back to the next factory in precedence.");
        onNotice(`${title} cleared.`);
        return;
      }
      const result = kind === "validate" ? await onValidate(files) : await onSave(files);
      setDiagnostics(result.diagnostics ?? []);
      if (!result.ok) {
        setError(
          result.error ??
            "Factory configuration failed Open Factory Spec v0.2.0 validation. Fix the diagnostics below.",
        );
        return;
      }
      if (result.summary) setPreview(result.summary);
      if (kind === "save") {
        setStatusMessage(
          result.config?.snapshotId
            ? `Saved and pinned snapshot ${result.config.snapshotId.slice(0, 18)}…`
            : "Saved factory configuration.",
        );
        onNotice(`${title} saved.`);
      } else {
        setStatusMessage("Validation passed against the Open Factory Spec v0.2.0 compiler.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Factory configuration request failed.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-label={title}
      data-testid={testId}
      className="space-y-3 rounded-md border border-border bg-card p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 font-mono text-xs font-semibold text-foreground">
            <FileCode2 className="size-3.5 text-muted-foreground" aria-hidden />
            {title}
          </h3>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
        <Badge variant="outline" className="font-mono text-[10px]">
          {config ? `Configured · ${config.factoryName}` : "Not configured"}
        </Badge>
      </div>

      {effectiveFactory && (
        <div
          data-testid={`${testId}-effective`}
          className="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
        >
          <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
            Effective factory
          </p>
          <p className="mt-0.5 font-mono text-xs text-foreground">
            {effectiveFactory.factoryName} · source: {effectiveFactory.source}
          </p>
          <p className="mt-0.5 leading-relaxed">{effectiveFactory.reason}</p>
        </div>
      )}

      {config && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-muted-foreground">
          <span>snapshot: {config.snapshotId}</span>
          <span>updated: {new Date(config.updatedAt).toLocaleString()}</span>
        </div>
      )}

      {disabled && disabledReason && (
        <p
          role="note"
          data-testid={`${testId}-disabled-reason`}
          className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{disabledReason}</span>
        </p>
      )}

      {!disabled && !canEdit && (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          Read-only: organization owners/admins edit the organization default factory; team
          admins edit the team override when the organization allows it.
        </p>
      )}

      {isSampleMode && (
        <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          This preview is read-only. Run a live server to validate, save and pin factory
          snapshots.
        </p>
      )}

      <div
        className={cn(
          "grid gap-3 md:grid-cols-[minmax(0,200px)_minmax(0,1fr)]",
          disabled && "opacity-60",
        )}
      >
        <div className="space-y-2">
          <p className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
            Files ({filePaths.length})
          </p>
          <div className="space-y-1">
            {filePaths.map((path) => (
              <div key={path} className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedPath(path)}
                  aria-current={activePath === path ? "true" : undefined}
                  className={cn(
                    "min-w-0 flex-1 truncate rounded-md px-2 py-1 text-left font-mono text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-signal",
                    activePath === path
                      ? "bg-secondary text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {path}
                </button>
                {editable && (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Remove ${path}`}
                    onClick={() => removeFile(path)}
                  >
                    <Trash2 className="size-3" aria-hidden />
                  </Button>
                )}
              </div>
            ))}
            {filePaths.length === 0 && (
              <p className="font-mono text-[11px] text-muted-foreground">No factory files yet.</p>
            )}
          </div>
          <div className="flex gap-1.5">
            <label htmlFor={pathId} className="sr-only">
              New file path
            </label>
            <Input
              id={pathId}
              value={newPath}
              onChange={(event) => setNewPath(event.target.value)}
              placeholder="workers/lead/worker.md"
              disabled={!editable}
              className="h-8 font-mono text-[11px]"
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addFile();
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="Add file"
              disabled={!editable || !newPath.trim()}
              onClick={addFile}
            >
              <Plus className="size-3.5" aria-hidden />
            </Button>
          </div>
          {onLoadInstanceDefault && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!editable || busy !== null}
              onClick={() => void runAction("load")}
              className="w-full font-mono text-[11px]"
            >
              Load instance default files
            </Button>
          )}
        </div>

        <div className="min-w-0 space-y-2">
          {activePath ? (
            <>
              <label htmlFor={contentId} className="block font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                {activePath}
              </label>
              <Textarea
                id={contentId}
                aria-label={`Contents of ${activePath}`}
                value={activeContent}
                onChange={(event) =>
                  setFiles((current) => ({ ...current, [activePath]: event.target.value }))
                }
                disabled={!editable}
                rows={12}
                spellCheck={false}
                className="min-h-56 font-mono text-[11px] leading-relaxed"
              />
            </>
          ) : (
            <div className="rounded-md border border-dashed border-border p-4 font-mono text-[11px] text-muted-foreground">
              Add <code>factory.yaml</code> to define this factory, or load the instance default
              files as a starting point.
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!editable || busy !== null || filePaths.length === 0}
              onClick={() => void runAction("validate")}
              className="font-mono text-[11px]"
            >
              {busy === "validate" && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
              Validate
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!editable || busy !== null || filePaths.length === 0}
              onClick={() => void runAction("save")}
              className="font-mono text-[11px]"
            >
              {busy === "save" && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
              Save &amp; snapshot
            </Button>
            {editable && onClear && config && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void runAction("clear")}
                className="font-mono text-[11px]"
              >
                {busy === "clear" && <Loader2 className="mr-1 size-3 animate-spin" aria-hidden />}
                Clear
              </Button>
            )}
          </div>
        </div>
      </div>

      {statusMessage && (
        <p role="status" className="flex items-center gap-1.5 font-mono text-[11px] text-status-ok">
          <CheckCircle2 className="size-3.5" aria-hidden />
          {statusMessage}
        </p>
      )}
      {error && (
        <div role="alert" className="space-y-1 rounded-md border border-status-fail/40 bg-status-fail-surface px-3 py-2 text-xs text-status-fail">
          <p>{error}</p>
          {diagnostics.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 font-mono text-[11px]">
              {formatDiagnostics(diagnostics).map((line, index) => (
                <li key={`${line}-${index}`}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!error && diagnostics.length > 0 && (
        <ul className="list-disc space-y-0.5 rounded-md border border-border bg-muted/20 px-6 py-2 font-mono text-[11px] text-muted-foreground">
          {formatDiagnostics(diagnostics).map((line, index) => (
            <li key={`${line}-${index}`}>{line}</li>
          ))}
        </ul>
      )}
      {preview && (
        <div
          data-testid={`${testId}-preview`}
          className="rounded-md border border-border bg-muted/20 px-3 py-2 font-mono text-[11px] text-muted-foreground"
        >
          <p className="font-semibold text-foreground">Preview: {preview.name}</p>
          {preview.workers.length > 0 && <p>Workers: {preview.workers.join(", ")}</p>}
          {preview.stages.length > 0 && <p>Stages: {preview.stages.join(", ")}</p>}
          {preview.scorers.length > 0 && <p>Scorers: {preview.scorers.join(", ")}</p>}
        </div>
      )}
    </section>
  );
}
