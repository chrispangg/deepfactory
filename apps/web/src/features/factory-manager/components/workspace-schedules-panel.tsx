"use client";

import {
  CalendarClock,
  ExternalLink,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api-client";
import { chatRoute } from "@/lib/control-plane-routes";
import { getSampleFactorySchedules } from "@/lib/sample-data";
import { cn } from "@/lib/utils";
import type {
  CreateFactoryScheduleRequest,
  FactoryScheduleKind,
  FactoryScheduleRecord,
  RunRepoSpec,
  UpdateFactoryScheduleRequest,
} from "@/types/api";

const SELECT_CLASS =
  "h-8 w-full rounded-md border border-border bg-background px-1.5 font-mono text-[11px] text-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

function formatUtc(iso: string | null | undefined): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function parseRepoInput(raw: string): RunRepoSpec | null {
  const text = raw.trim();
  if (!text) return null;
  const pair = text.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/);
  if (pair) return { codeForge: "github", owner: pair[1]!, name: pair[2]! };
  if (/^https?:\/\//.test(text) || text.startsWith("file://") || text.startsWith("/") || text.startsWith(".")) {
    return { cloneUrl: text };
  }
  return { codeForge: "github", owner: "invalid", name: "invalid" };
}

function repoToInput(repo: RunRepoSpec | undefined): string {
  if (!repo) return "";
  if (repo.owner && repo.name) return `${repo.owner}/${repo.name}`;
  return repo.cloneUrl ?? "";
}

function numericOrUndefined(raw: string): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const value = Number(text.replaceAll(",", ""));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface ScheduleFormValues {
  name: string;
  description: string;
  cron: string;
  kind: FactoryScheduleKind;
  prompt: string;
  title: string;
  repo: string;
  worker: string;
  harness: string;
  model: string;
  reasoningLevel: string;
  runner: string;
  startStage: string;
  maxRunTokens: string;
  maxRunCostUsd: string;
  maxTaskTokens: string;
  maxTaskCostUsd: string;
}

function emptyForm(defaultRepo: string): ScheduleFormValues {
  return {
    name: "",
    description: "",
    cron: "0 2 * * *",
    kind: "agent",
    prompt: "",
    title: "",
    repo: defaultRepo,
    worker: "",
    harness: "",
    model: "",
    reasoningLevel: "",
    runner: "",
    startStage: "",
    maxRunTokens: "",
    maxRunCostUsd: "",
    maxTaskTokens: "",
    maxTaskCostUsd: "",
  };
}

function formFromSchedule(schedule: FactoryScheduleRecord): ScheduleFormValues {
  const launch = schedule.launch;
  const budget = launch.budget as Record<string, unknown> | undefined;
  return {
    name: schedule.name,
    description: schedule.description ?? "",
    cron: schedule.cron,
    kind: schedule.kind,
    prompt: launch.prompt,
    title: launch.title ?? "",
    repo: repoToInput(launch.repo),
    worker: launch.worker ?? "",
    harness: launch.harness ?? "",
    model: launch.model ?? "",
    reasoningLevel: launch.reasoningLevel ?? "",
    runner: launch.runner ?? "",
    startStage: launch.startStage ?? "",
    maxRunTokens: typeof budget?.maxRunTokens === "number" ? String(budget.maxRunTokens) : "",
    maxRunCostUsd: typeof budget?.maxRunCostUsd === "number" ? String(budget.maxRunCostUsd) : "",
    maxTaskTokens: typeof budget?.maxTaskTokens === "number" ? String(budget.maxTaskTokens) : "",
    maxTaskCostUsd: typeof budget?.maxTaskCostUsd === "number" ? String(budget.maxTaskCostUsd) : "",
  };
}

function scheduleRequestBody(values: ScheduleFormValues, isUpdate: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: values.name.trim(),
    cron: values.cron.trim(),
    kind: values.kind,
    prompt: values.prompt.trim(),
  };
  const clearable = (value: string): string | null => (value.trim() ? value.trim() : null);
  const description = values.description.trim();
  if (description) body.description = description;
  else if (isUpdate) body.description = null;
  const title = clearable(values.title);
  if (title !== null) body.title = title;
  else if (isUpdate) body.title = null;
  const repo = parseRepoInput(values.repo);
  if (repo) body.repo = repo;
  else if (isUpdate) body.repo = null;
  if (values.kind === "agent") {
    for (const [key, field] of [
      ["worker", "worker"],
      ["harness", "harness"],
      ["model", "model"],
      ["reasoningLevel", "reasoningLevel"],
      ["runner", "runner"],
    ] as const) {
      const value = clearable(values[key as keyof ScheduleFormValues] as string);
      if (value !== null) body[field] = value;
      else if (isUpdate) body[field] = null;
    }
    if (isUpdate) {
      body.startStage = null;
      body.budget =
        numericOrUndefined(values.maxRunTokens) !== undefined ||
        numericOrUndefined(values.maxRunCostUsd) !== undefined
          ? {
              ...(numericOrUndefined(values.maxRunTokens) !== undefined
                ? { maxRunTokens: numericOrUndefined(values.maxRunTokens) }
                : {}),
              ...(numericOrUndefined(values.maxRunCostUsd) !== undefined
                ? { maxRunCostUsd: numericOrUndefined(values.maxRunCostUsd) }
                : {}),
            }
          : null;
    } else {
      const budget = {
        ...(numericOrUndefined(values.maxRunTokens) !== undefined
          ? { maxRunTokens: numericOrUndefined(values.maxRunTokens) }
          : {}),
        ...(numericOrUndefined(values.maxRunCostUsd) !== undefined
          ? { maxRunCostUsd: numericOrUndefined(values.maxRunCostUsd) }
          : {}),
      };
      if (Object.keys(budget).length > 0) body.budget = budget;
    }
  } else {
    const stage = clearable(values.startStage);
    if (stage !== null) body.startStage = stage;
    else if (isUpdate) body.startStage = null;
    if (isUpdate) {
      for (const field of ["worker", "harness", "model", "reasoningLevel", "runner"]) {
        body[field] = null;
      }
      body.budget =
        numericOrUndefined(values.maxTaskTokens) !== undefined ||
        numericOrUndefined(values.maxTaskCostUsd) !== undefined
          ? {
              ...(numericOrUndefined(values.maxTaskTokens) !== undefined
                ? { maxTaskTokens: numericOrUndefined(values.maxTaskTokens) }
                : {}),
              ...(numericOrUndefined(values.maxTaskCostUsd) !== undefined
                ? { maxTaskCostUsd: numericOrUndefined(values.maxTaskCostUsd) }
                : {}),
            }
          : null;
    } else {
      const budget = {
        ...(numericOrUndefined(values.maxTaskTokens) !== undefined
          ? { maxTaskTokens: numericOrUndefined(values.maxTaskTokens) }
          : {}),
        ...(numericOrUndefined(values.maxTaskCostUsd) !== undefined
          ? { maxTaskCostUsd: numericOrUndefined(values.maxTaskCostUsd) }
          : {}),
      };
      if (Object.keys(budget).length > 0) body.budget = budget;
    }
  }
  return body;
}

function ScheduleForm({
  initial,
  defaultRepo,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  initial?: FactoryScheduleRecord;
  defaultRepo: string;
  submitLabel: string;
  busy: boolean;
  onSubmit: (values: ScheduleFormValues) => Promise<void>;
  onCancel: () => void;
}) {
  const [values, setValues] = useState<ScheduleFormValues>(() =>
    initial ? formFromSchedule(initial) : emptyForm(defaultRepo),
  );
  const idPrefix = useId();
  const set = (key: keyof ScheduleFormValues, value: string) =>
    setValues((current) => ({ ...current, [key]: value }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!values.name.trim() || !values.cron.trim() || !values.prompt.trim()) return;
    await onSubmit(values);
  };
  const isAgent = values.kind === "agent";
  return (
    <form
      onSubmit={submit}
      className="space-y-2.5 rounded-md border-2 border-border-strong bg-card p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] font-semibold tracking-wider text-foreground uppercase">
          {initial ? `Edit ${initial.name}` : "New cron schedule"}
        </span>
        <button
          type="button"
          aria-label="Cancel schedule form"
          onClick={onCancel}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-name`} className="block font-mono text-[11px] text-muted-foreground">
            Name
          </label>
          <Input
            id={`${idPrefix}-name`}
            autoFocus
            required
            value={values.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder="nightly-audit"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-cron`} className="block font-mono text-[11px] text-muted-foreground">
            Cron (5-field UTC)
          </label>
          <Input
            id={`${idPrefix}-cron`}
            required
            value={values.cron}
            onChange={(e) => set("cron", e.target.value)}
            placeholder="0 2 * * *"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
      </div>
      <p className="font-mono text-[10px] text-muted-foreground">
        minute hour day-of-month month day-of-week (UTC), e.g. <code>0 2 * * *</code> daily at 02:00 UTC.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-kind`} className="block font-mono text-[11px] text-muted-foreground">
            Run kind
          </label>
          <select
            id={`${idPrefix}-kind`}
            value={values.kind}
            onChange={(e) => set("kind", e.target.value)}
            disabled={busy}
            className={SELECT_CLASS}
          >
            <option value="agent">Agent Run</option>
            <option value="blueprint">Blueprint Run</option>
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-repo`} className="block font-mono text-[11px] text-muted-foreground">
            Repository (owner/name)
          </label>
          <Input
            id={`${idPrefix}-repo`}
            value={values.repo}
            onChange={(e) => set("repo", e.target.value)}
            placeholder="optional if factory has one repo"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
      </div>
      <div className="space-y-1">
        <label htmlFor={`${idPrefix}-description`} className="block font-mono text-[11px] text-muted-foreground">
          Description (optional)
        </label>
        <Input
          id={`${idPrefix}-description`}
          value={values.description}
          onChange={(e) => set("description", e.target.value)}
          placeholder="What this job does"
          disabled={busy}
          className="h-8 font-sans text-xs"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${idPrefix}-prompt`} className="block font-mono text-[11px] text-muted-foreground">
          Prompt (required)
        </label>
        <Textarea
          id={`${idPrefix}-prompt`}
          required
          rows={3}
          value={values.prompt}
          onChange={(e) => set("prompt", e.target.value)}
          placeholder="What the scheduled run should do"
          disabled={busy}
          className="font-sans text-xs"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={`${idPrefix}-title`} className="block font-mono text-[11px] text-muted-foreground">
          Run title (optional)
        </label>
        <Input
          id={`${idPrefix}-title`}
          value={values.title}
          onChange={(e) => set("title", e.target.value)}
          placeholder="Short title for the started Run"
          disabled={busy}
          className="h-8 font-sans text-xs"
        />
      </div>
      {isAgent ? (
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <label htmlFor={`${idPrefix}-worker`} className="block font-mono text-[11px] text-muted-foreground">
              Worker
            </label>
            <Input
              id={`${idPrefix}-worker`}
              value={values.worker}
              onChange={(e) => set("worker", e.target.value)}
              placeholder="e.g. implementer"
              disabled={busy}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${idPrefix}-model`} className="block font-mono text-[11px] text-muted-foreground">
              Model
            </label>
            <Input
              id={`${idPrefix}-model`}
              value={values.model}
              onChange={(e) => set("model", e.target.value)}
              placeholder="optional model override"
              disabled={busy}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${idPrefix}-harness`} className="block font-mono text-[11px] text-muted-foreground">
              Harness
            </label>
            <Input
              id={`${idPrefix}-harness`}
              value={values.harness}
              onChange={(e) => set("harness", e.target.value)}
              placeholder="optional"
              disabled={busy}
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${idPrefix}-runner`} className="block font-mono text-[11px] text-muted-foreground">
              Runner
            </label>
            <Input
              id={`${idPrefix}-runner`}
              value={values.runner}
              onChange={(e) => set("runner", e.target.value)}
              placeholder="optional"
              disabled={busy}
              className="h-8 font-mono text-xs"
            />
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-stage`} className="block font-mono text-[11px] text-muted-foreground">
            Start stage (optional)
          </label>
          <Input
            id={`${idPrefix}-stage`}
            value={values.startStage}
            onChange={(e) => set("startStage", e.target.value)}
            placeholder="defaults to the blueprint start stage"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-max-tokens`} className="block font-mono text-[11px] text-muted-foreground">
            {isAgent ? "Max Run tokens" : "Max Task tokens"}
          </label>
          <Input
            id={`${idPrefix}-max-tokens`}
            inputMode="numeric"
            value={isAgent ? values.maxRunTokens : values.maxTaskTokens}
            onChange={(e) => set(isAgent ? "maxRunTokens" : "maxTaskTokens", e.target.value)}
            placeholder="optional"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}-max-cost`} className="block font-mono text-[11px] text-muted-foreground">
            {isAgent ? "Max Run cost USD" : "Max Task cost USD"}
          </label>
          <Input
            id={`${idPrefix}-max-cost`}
            inputMode="decimal"
            value={isAgent ? values.maxRunCostUsd : values.maxTaskCostUsd}
            onChange={(e) => set(isAgent ? "maxRunCostUsd" : "maxTaskCostUsd", e.target.value)}
            placeholder="optional"
            disabled={busy}
            className="h-8 font-mono text-xs"
          />
        </div>
      </div>
      <div className="flex items-center gap-2 pt-1">
        <Button
          type="submit"
          size="xs"
          disabled={!values.name.trim() || !values.cron.trim() || !values.prompt.trim() || busy}
          className="font-mono text-xs"
        >
          {busy ? "Saving..." : submitLabel}
        </Button>
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function WorkspaceSchedulesPanel({
  factoryId,
  isSampleMode,
  canWrite,
  repos,
}: {
  factoryId: string;
  isSampleMode: boolean;
  canWrite: boolean;
  repos?: RunRepoSpec[];
}) {
  const [schedules, setSchedules] = useState<FactoryScheduleRecord[]>(() =>
    isSampleMode ? getSampleFactorySchedules(factoryId) : [],
  );
  const [loading, setLoading] = useState(!isSampleMode);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const defaultRepo = repos && repos.length === 1 ? repoToInput(repos[0]) : "";

  const load = useCallback(async () => {
    if (isSampleMode) {
      setSchedules(getSampleFactorySchedules(factoryId));
      setLoading(false);
      return;
    }
    try {
      const { schedules: next } = await api.listFactorySchedules(factoryId);
      setSchedules(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [factoryId, isSampleMode]);

  useEffect(() => {
    setSchedules(isSampleMode ? getSampleFactorySchedules(factoryId) : []);
    setCreating(false);
    setEditingId(null);
    setError(null);
    setNotice(null);
    setLoading(!isSampleMode);
    void load();
  }, [factoryId, isSampleMode, load]);

  const replaceSchedule = (updated: FactoryScheduleRecord) =>
    setSchedules((current) =>
      current.some((item) => item.id === updated.id)
        ? current.map((item) => (item.id === updated.id ? updated : item))
        : [updated, ...current],
    );

  const handleCreate = async (values: ScheduleFormValues) => {
    if (isSampleMode) return;
    setBusyId("new");
    setError(null);
    setNotice(null);
    try {
      const { schedule } = await api.createFactorySchedule(
        factoryId,
        scheduleRequestBody(values, false) as unknown as CreateFactoryScheduleRequest,
      );
      replaceSchedule(schedule);
      setCreating(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdate = async (schedule: FactoryScheduleRecord, values: ScheduleFormValues) => {
    if (isSampleMode) return;
    setBusyId(schedule.id);
    setError(null);
    setNotice(null);
    try {
      const { schedule: updated } = await api.updateFactorySchedule(
        factoryId,
        schedule.id,
        scheduleRequestBody(values, true) as unknown as UpdateFactoryScheduleRequest,
      );
      replaceSchedule(updated);
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = async (schedule: FactoryScheduleRecord) => {
    if (isSampleMode) return;
    setBusyId(schedule.id);
    setError(null);
    setNotice(null);
    try {
      const { schedule: updated } = await api.updateFactorySchedule(factoryId, schedule.id, {
        enabled: !schedule.enabled,
      });
      replaceSchedule(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (schedule: FactoryScheduleRecord) => {
    if (isSampleMode) return;
    if (!window.confirm(`Delete schedule "${schedule.name}"? Past runs remain.`)) return;
    setBusyId(schedule.id);
    setError(null);
    setNotice(null);
    try {
      await api.deleteFactorySchedule(factoryId, schedule.id);
      setSchedules((current) => current.filter((item) => item.id !== schedule.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRun = async (schedule: FactoryScheduleRecord) => {
    if (isSampleMode) return;
    setBusyId(schedule.id);
    setError(null);
    setNotice(null);
    try {
      const result = await api.runFactorySchedule(factoryId, schedule.id);
      replaceSchedule(result.schedule);
      setNotice(
        `Started ${result.kind} run ${result.run.id} from "${schedule.name}".`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const writable = canWrite && !isSampleMode;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <CalendarClock className="size-3.5" aria-hidden />
          <span>
            Schedules ({schedules.length}) · UTC cron · starts Agent or Blueprint Runs
          </span>
        </div>
        {writable && !creating && !editingId && (
          <Button
            type="button"
            size="xs"
            onClick={() => {
              setCreating(true);
              setNotice(null);
            }}
            className="font-mono text-[11px]"
          >
            <Plus className="size-3" aria-hidden />
            New schedule
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {isSampleMode && (
          <div className="rounded-md border border-border bg-muted/40 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
            Sample mode: schedules are read-only.
          </div>
        )}
        {!canWrite && !isSampleMode && (
          <div className="rounded-md border border-border bg-muted/40 px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
            Read-only: creating or changing schedules requires the manageRuns capability (Factory owner or manager).
          </div>
        )}
        {error && (
          <div className="rounded-md border border-signal/50 bg-signal-surface px-2.5 py-2 text-xs text-signal-text">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-md border border-status-ok/45 bg-status-ok-surface px-2.5 py-2 font-mono text-[11px] text-status-ok">
            {notice}
          </div>
        )}
        {creating && (
          <ScheduleForm
            defaultRepo={defaultRepo}
            submitLabel="Create schedule"
            busy={busyId === "new"}
            onSubmit={handleCreate}
            onCancel={() => setCreating(false)}
          />
        )}
        {loading ? (
          <div className="px-1 py-4 font-mono text-[11px] text-muted-foreground">Loading schedules…</div>
        ) : schedules.length === 0 && !creating ? (
          <div className="rounded-md border border-dashed border-border px-3 py-6 text-center font-mono text-[11px] text-muted-foreground">
            No cron schedules yet.
            {writable ? " Create one to start an Agent Run or Blueprint Run on a recurring UTC cron." : ""}
          </div>
        ) : (
          <ul className="space-y-2">
            {schedules.map((schedule) => {
              const isBusy = busyId === schedule.id;
              const isEditing = editingId === schedule.id;
              return (
                <li
                  key={schedule.id}
                  className={cn(
                    "rounded-md border border-border bg-card p-2.5",
                    !schedule.enabled && "opacity-70",
                  )}
                >
                  {isEditing ? (
                    <ScheduleForm
                      initial={schedule}
                      defaultRepo={defaultRepo}
                      submitLabel="Save schedule"
                      busy={isBusy}
                      onSubmit={(values) => handleUpdate(schedule, values)}
                      onCancel={() => setEditingId(null)}
                    />
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-mono text-xs font-semibold text-foreground">
                              {schedule.name}
                            </span>
                            <span
                              className={cn(
                                "rounded border px-1 py-0.5 font-mono text-[10px]",
                                schedule.enabled
                                  ? "border-status-ok/45 bg-status-ok-surface text-status-ok"
                                  : "border-border bg-muted text-muted-foreground",
                              )}
                            >
                              {schedule.enabled ? "enabled" : "paused"}
                            </span>
                            <span className="rounded border border-border bg-secondary px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {schedule.kind === "agent" ? "Agent Run" : "Blueprint Run"}
                            </span>
                          </div>
                          {schedule.description && (
                            <p className="mt-1 text-xs text-muted-foreground">{schedule.description}</p>
                          )}
                          <p className="mt-1 font-mono text-[11px] text-foreground">
                            <code>{schedule.cron}</code>
                            <span className="text-muted-foreground"> · next {formatUtc(schedule.nextRunAt)}</span>
                          </p>
                          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                            {schedule.launch.prompt}
                          </p>
                          <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                            {schedule.lastRunAt ? (
                              <>
                                last run {formatUtc(schedule.lastRunAt)}
                                {schedule.lastRunId && (
                                  <>
                                    {" · "}
                                    <Link
                                      href={chatRoute(schedule.lastRunId)}
                                      className="inline-flex items-center gap-0.5 text-foreground underline underline-offset-2"
                                    >
                                      {schedule.lastRunId}
                                      <ExternalLink className="size-2.5" aria-hidden />
                                    </Link>
                                  </>
                                )}
                              </>
                            ) : (
                              "never run"
                            )}
                          </p>
                          {schedule.lastError && (
                            <p className="mt-1 rounded border border-signal/40 bg-signal-surface px-1.5 py-1 font-mono text-[10px] text-signal-text">
                              {schedule.lastError}
                            </p>
                          )}
                        </div>
                      </div>
                      {writable && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => void handleRun(schedule)}
                            className="font-mono text-[10px]"
                          >
                            <Play className="size-3" aria-hidden />
                            Run now
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => void handleToggle(schedule)}
                            className="font-mono text-[10px]"
                          >
                            {schedule.enabled ? (
                              <Pause className="size-3" aria-hidden />
                            ) : (
                              <Play className="size-3" aria-hidden />
                            )}
                            {schedule.enabled ? "Pause" : "Resume"}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => {
                              setEditingId(schedule.id);
                              setCreating(false);
                              setNotice(null);
                            }}
                            className="font-mono text-[10px]"
                          >
                            <Pencil className="size-3" aria-hidden />
                            Edit
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => void handleDelete(schedule)}
                            className="ml-auto font-mono text-[10px] text-muted-foreground hover:text-status-fail"
                          >
                            <Trash2 className="size-3" aria-hidden />
                            Delete
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
