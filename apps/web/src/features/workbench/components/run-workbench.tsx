"use client";

import {
  ArrowLeft,
  Check,
  CircleDot,
  CircleX,
  GitBranch,
  Loader2,
  Send,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  isScenarioKey,
  SCENARIO_KEYS,
  SCENARIOS,
  type RunScenario,
  type ScenarioKey,
} from "../utils/workbench-model";
import { ActivityStream, type ActivityView } from "./activity-stream";
import { AdvancedDetails } from "./advanced-details";
import { ReviewPane } from "./review-pane";
import { WorkbenchTimeline } from "./workbench-timeline";

const SCENARIO_LABELS: Record<ScenarioKey, string> = {
  running: "Running",
  gate: "Waiting on gate",
  done: "Done",
  failed: "Failed",
};

function StatusBadge({ scenario }: { scenario: RunScenario }) {
  const tone = scenario.statusTone;
  const iconClass = "size-3.5 shrink-0";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium",
        tone === "working" && "border-border bg-secondary text-foreground",
        tone === "signal" && "border-signal bg-signal-surface text-signal-text",
        tone === "ok" && "border-status-ok/40 bg-status-ok-surface text-status-ok",
        tone === "fail" && "border-status-fail/40 bg-status-fail-surface text-status-fail",
      )}
    >
      {tone === "working" && (
        <Loader2 className={cn(iconClass, "motion-safe:animate-spin")} aria-hidden />
      )}
      {tone === "signal" && <CircleDot className={iconClass} aria-hidden />}
      {tone === "ok" && <Check className={iconClass} aria-hidden />}
      {tone === "fail" && <CircleX className={iconClass} aria-hidden />}
      {scenario.stateLabel}
    </span>
  );
}

function FollowUpComposer({ scenario }: { scenario: RunScenario }) {
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string | null>(null);

  if (scenario.gate) {
    return (
      <p className="rounded-md border border-dashed border-border px-4 py-3 font-mono text-[11px] leading-5 text-muted-foreground">
        Waiting on your approval. Approve or request changes in the action area; follow-ups stay
        disabled while a gate is open.
      </p>
    );
  }

  const isRunning = scenario.key === "running";
  const isFailed = scenario.key === "failed";
  const label = isRunning ? "Follow-up" : "Continue run";
  const placeholder = isRunning
    ? "Send a follow-up — it waits for this step to finish"
    : isFailed
      ? "Or send a note to the agent"
      : "Send a follow-up on this branch";
  const hint = isRunning
    ? "Queues behind the current turn."
    : isFailed
      ? "Continues from the saved changes."
      : "Starts a new turn from the saved snapshot.";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    setSent(trimmed);
    setText("");
  };

  return (
    <form onSubmit={submit} className="rounded-md border border-border bg-card p-3">
      <label
        htmlFor="workbench-composer"
        className="font-mono text-[10px] tracking-wide text-muted-foreground uppercase"
      >
        {label}
      </label>
      <textarea
        id="workbench-composer"
        rows={2}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={placeholder}
        className="mt-1.5 w-full resize-y rounded-md border border-border bg-background px-3 py-2 font-sans text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:ring-2 focus-visible:ring-signal/40 focus-visible:outline-none"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="outline" disabled={text.trim().length === 0}>
          <Send />
          Send follow-up
        </Button>
        <span className="font-mono text-[10px] text-muted-foreground">{hint}</span>
      </div>
      {sent && (
        <p role="status" className="mt-2 font-mono text-[11px] leading-5 text-status-ok">
          Queued: “{sent}” — {isRunning ? "sends when this step finishes." : "prototype preview only."}
        </p>
      )}
    </form>
  );
}

export function RunWorkbench() {
  const searchParams = useSearchParams();
  const initial = searchParams.get("state");
  const [scenarioKey, setScenarioKey] = useState<ScenarioKey>(() =>
    isScenarioKey(initial) ? initial : "gate",
  );
  const [activityView, setActivityView] = useState<ActivityView>("activity");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [stopped, setStopped] = useState(false);
  const scenario = SCENARIOS[scenarioKey];

  const selectScenario = (key: ScenarioKey) => {
    setScenarioKey(key);
    setStopped(false);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm leading-relaxed text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-secondary/60 px-3 py-2 sm:px-4">
        <Badge variant="outline" className="border-signal/50 bg-background text-signal-text">
          Prototype · mock data
        </Badge>
        <span className="font-mono text-[11px] text-muted-foreground">T3 · Run workbench</span>
        <div
          className="ml-auto flex flex-wrap items-center gap-1"
          role="group"
          aria-label="Prototype state"
        >
          <span className="mr-1 hidden font-mono text-[10px] text-muted-foreground sm:inline">
            State:
          </span>
          {SCENARIO_KEYS.map((key) => (
            <Button
              key={key}
              size="xs"
              variant={scenarioKey === key ? "signal" : "outline"}
              aria-pressed={scenarioKey === key}
              onClick={() => selectScenario(key)}
            >
              {SCENARIO_LABELS[key]}
            </Button>
          ))}
        </div>
      </div>

      <header className="shrink-0 border-b border-border bg-background px-3 py-3 sm:px-4">
        <div className="mx-auto max-w-[82rem] space-y-3">
          <div className="flex flex-wrap items-start gap-x-2 gap-y-2">
            <Button
              asChild
              size="icon"
              variant="ghost"
              className="shrink-0 text-muted-foreground"
            >
              <Link href="/" aria-label="All runs" title="All runs">
                <ArrowLeft />
              </Link>
            </Button>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="min-w-0 truncate text-base font-semibold text-foreground">
                  {scenario.title}
                </h1>
                <StatusBadge scenario={scenario} />
              </div>
              <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                <span>{scenario.repo}</span>
                <span className="inline-flex items-center gap-1">
                  <GitBranch className="size-3 shrink-0" aria-hidden />
                  {scenario.branch}
                </span>
                <span>
                  {scenario.agent} · {scenario.model}
                </span>
                <span>{scenario.elapsed}</span>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                aria-pressed={advancedOpen}
                aria-expanded={advancedOpen}
                className={cn(advancedOpen && "border-foreground bg-muted")}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                <SlidersHorizontal />
                Advanced
              </Button>
              {(scenario.key === "running" || scenario.key === "gate") &&
                (stopped ? (
                  <span
                    role="status"
                    className="inline-flex h-7 items-center gap-1.5 rounded-md border border-status-warn/40 bg-status-warn-surface px-2.5 font-mono text-xs text-status-warn"
                  >
                    <CircleDot className="size-3.5" aria-hidden />
                    Stopping…
                  </span>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => setStopped(true)}>
                    <Square />
                    {scenario.key === "gate" ? "Stop task" : "Stop run"}
                  </Button>
                ))}
            </div>
          </div>
          <WorkbenchTimeline steps={scenario.timeline} />
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[82rem] space-y-4 px-3 py-4 sm:px-4">
          {stopped && (
            <div
              role="status"
              className="rounded-md border border-status-warn/40 bg-status-warn-surface px-4 py-2 font-mono text-xs text-status-warn"
            >
              Stop requested.{" "}
              {scenario.key === "gate"
                ? "The task stops and this gate can no longer be answered."
                : "The agent finishes its current command and then stops."}
            </div>
          )}
          {advancedOpen && <AdvancedDetails scenario={scenario} />}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(22rem,0.9fr)]">
            <div className="min-w-0 space-y-4">
              <ActivityStream
                scenario={scenario}
                view={activityView}
                onViewChange={setActivityView}
              />
              <FollowUpComposer key={scenario.key} scenario={scenario} />
            </div>
            <div className="min-w-0">
              <ReviewPane
                key={scenario.key}
                scenario={scenario}
                onAskAgent={() => document.getElementById("workbench-composer")?.focus()}
              />
            </div>
          </div>
          <p className="pb-2 font-mono text-[10px] leading-4 text-muted-foreground">
            Interactive prototype with mock data. Approve, revise, stop, retry, follow-up, file
            diffs and advanced details work locally; no server calls are made.
          </p>
        </div>
      </div>
    </div>
  );
}
