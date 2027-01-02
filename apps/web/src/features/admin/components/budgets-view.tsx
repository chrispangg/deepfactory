"use client";

import { Lock, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, api } from "@/lib/api-client";
import { SAMPLE_BUDGETS } from "@/lib/sample-data";
import type { BudgetField, BudgetSettingsResponse, BudgetSettingsUpdateRequest } from "@/types/api";

const sections = [
  [
    "agentRun",
    "Agent Run defaults",
    "Each Agent Run has its own limit, including each stage of a Blueprint.",
  ],
  [
    "blueprintRun",
    "Blueprint Run defaults",
    "Stages, child runs and previous attempts count toward the same total. Retrying keeps the usage so far.",
  ],
  [
    "repos",
    "Repo factory ceilings",
    "Hard limits for a repository’s own factory. Daily spend covers all its tasks and resets at midnight UTC.",
  ],
] as const;

const sources = {
  deployment: "Deployment · locked",
  saved: "Saved",
  default: "Inherited",
  unset: "No default",
};

function format(value: number | null, unit: BudgetField["unit"]) {
  if (value === null) return "Disabled";
  return unit === "tokens"
    ? value.toLocaleString("en-US") + " tokens"
    : "$" + value.toLocaleString("en-US", { maximumSignificantDigits: 17 });
}

export function BudgetsView({ isAdmin, isSampleMode }: { isAdmin: boolean; isSampleMode: boolean }) {
  const [data, setData] = useState<BudgetSettingsResponse>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!isAdmin || isSampleMode) return;
    let active = true;
    setError("");
    api.getBudgetSettings().then(
      (saved) => {
        if (active) setData(saved);
      },
      (err) => {
        if (active) setError(err.message || "Could not load budget settings.");
      },
    );
    return () => {
      active = false;
    };
  }, [isAdmin, isSampleMode, reload]);

  const settings = isSampleMode ? SAMPLE_BUDGETS : data;
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl p-4 sm:px-8 sm:py-6 xl:mx-0 xl:px-10">
        <h1 className="text-[22px] font-semibold tracking-tight sm:text-[26px]">
          {isAdmin ? "Budgets & Limits" : "Admin access required"}
        </h1>
        {!isAdmin ? (
          <p>Only instance administrators can manage server budgets.</p>
        ) : error ? (
          <div role="alert">
            {error} <Button onClick={() => setReload(reload + 1)}>Try again</Button>
          </div>
        ) : settings ? (
          <BudgetForm key={isSampleMode ? "sample" : "live"} initial={settings} readOnly={isSampleMode} />
        ) : (
          <p role="status">Loading budgets…</p>
        )}
      </div>
    </div>
  );
}

function BudgetForm({ initial, readOnly }: { initial: BudgetSettingsResponse; readOnly: boolean }) {
  const [data, setData] = useState(initial);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [feedback, setFeedback] = useState<{ error?: boolean; message: string }>();
  const patch: BudgetSettingsUpdateRequest = { expectedVersion: data.version };
  const errors: Record<string, string> = {};
  let dirty = false;
  let hasSaved = false;
  for (const [section] of sections) {
    for (const field of data.sections[section]) {
      if (field.saved !== null) hasSaved = true;
      const id = section + "." + field.key;
      const raw = draft[id]?.trim();
      if (field.locked || raw === undefined) continue;
      const value = raw === "" ? null : Number(raw);
      if (value === field.saved) continue;
      dirty = true;
      if (
        value !== null &&
        (!/^(?:\d+|\d*\.\d+)$/.test(raw) ||
          !Number.isFinite(value) ||
          value <= 0 ||
          (field.unit === "tokens" && !Number.isSafeInteger(value)))
      ) {
        errors[id] =
          field.unit === "tokens"
            ? "Enter a positive whole number of tokens."
            : "Enter a positive USD amount.";
      }
      (patch[section] ??= {})[field.key] = value;
    }
  }

  function edit(id: string, value: string) {
    setDraft({ ...draft, [id]: value });
    setFeedback(undefined);
    setConfirm(false);
  }

  async function submit(action: "save" | "reset" | "reload") {
    if (readOnly || busy) return;
    setBusy(true);
    try {
      const saved =
        action === "reload"
          ? await api.getBudgetSettings()
          : action === "reset"
            ? await api.resetBudgetSettings(data.version)
            : await api.saveBudgetSettings(patch);
      setData(saved);
      setDraft({});
      setConflict(false);
      setFeedback({
        message:
          action === "reload"
            ? "Latest settings loaded."
            : action === "reset"
              ? "Saved limits reset."
              : "Changes saved.",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setConflict(true);
      else
        setFeedback({
          error: true,
          message: err instanceof Error ? err.message : "Could not update budgets.",
        });
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  const canSave = !busy && !readOnly && dirty && !conflict && !confirm && !Object.keys(errors).length;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void submit("save");
      }}
    >
      <p className="mt-1 text-sm text-muted-foreground">
        Requests can override defaults within hard limits. Cached input counts once alongside uncached input
        and output, so a run can reach its token limit even when its cost is low.
      </p>
      {readOnly && <p className="mt-2 text-sm">Sample settings are read-only.</p>}
      {sections.map(([section, title, description]) => (
        <fieldset key={section} className="mt-5 min-w-0" disabled={busy || readOnly}>
          <legend className="font-semibold">{title}</legend>
          <p className="mb-2 text-[13px] text-muted-foreground">{description}</p>
          <div className="divide-y rounded-md border bg-card">
            {data.sections[section].map((field) => {
              const id = section + "." + field.key;
              const value = draft[id] ?? String(field.saved ?? "");
              const fallback = format(field.defaultValue, field.unit);
              return (
                <div key={id} className="grid items-center gap-2 px-3 py-2 sm:grid-cols-[1fr_15rem]">
                  <div>
                    <label className="text-sm font-medium" htmlFor={id}>
                      {field.label}
                    </label>
                    <p
                      id={id + "-info"}
                      className="flex flex-wrap items-center gap-x-2 text-xs break-all text-muted-foreground"
                    >
                      <span className="font-mono text-foreground">{format(field.effective, field.unit)}</span>
                      {field.locked && <Lock className="size-3" aria-hidden />}
                      {sources[field.source]}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      id={id}
                      inputMode={field.unit === "tokens" ? "numeric" : "decimal"}
                      className="font-mono"
                      disabled={field.locked}
                      value={field.locked ? String(field.effective) : value}
                      placeholder={
                        field.defaultValue !== null
                          ? fallback
                          : field.unit === "tokens"
                            ? "Enter tokens"
                            : "Enter USD"
                      }
                      aria-invalid={!!errors[id]}
                      aria-describedby={id + (errors[id] ? "-error" : "-info")}
                      onChange={(event) => edit(id, event.target.value)}
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={field.locked || !value}
                      aria-label={"Reset " + field.label}
                      title={"Reset to " + fallback}
                      onClick={() => edit(id, "")}
                    >
                      <RotateCcw aria-hidden />
                    </Button>
                  </div>
                  {errors[id] && (
                    <p id={id + "-error"} role="alert" className="text-xs text-status-fail sm:col-span-2">
                      {errors[id]}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
      <p className="my-3 text-xs break-words text-muted-foreground">
        Clear a field and save to restore its inherited value. Changes apply to subsequent runs and retries.
        {data.updatedAt && (
          <>
            {" "}
            Last updated by {data.updatedBy} on {new Date(data.updatedAt).toLocaleString()}.
          </>
        )}
      </p>
      {!readOnly && (
        <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t bg-background py-3">
          {feedback && (
            <span
              role={feedback.error ? "alert" : "status"}
              className={
                feedback.error ? "mr-auto text-sm text-status-fail" : "mr-auto text-sm text-status-ok"
              }
            >
              {feedback.message}
            </span>
          )}
          {conflict ? (
            <>
              <span role="alert" className="mr-auto text-sm">
                Settings changed elsewhere. Your edits are unsaved.
              </span>
              <Button type="button" disabled={busy} onClick={() => void submit("reload")}>
                Discard edits and reload
              </Button>
            </>
          ) : confirm ? (
            <>
              <span className="mr-auto text-sm">
                Remove all saved values and discard edits? Deployment limits stay in place.
              </span>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void submit("reset")}
              >
                Confirm reset
              </Button>
            </>
          ) : (
            <>
              {dirty && <span className="mr-auto text-xs text-muted-foreground">Unsaved changes</span>}
              <Button
                type="button"
                variant="outline"
                disabled={busy || !hasSaved}
                onClick={() => {
                  setConfirm(true);
                  setFeedback(undefined);
                }}
              >
                Reset all
              </Button>
              <Button type="submit" disabled={!canSave}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
            </>
          )}
        </div>
      )}
    </form>
  );
}
