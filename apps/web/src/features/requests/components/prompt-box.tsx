"use client";

import { ChevronDown, FolderGit2, GitBranch, Loader2, SlidersHorizontal } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  describeAgentPlan,
  describeStagePlans,
  getAgentModel,
  getAgentName,
  isPracticeAgent,
  planAgent,
} from "@/lib/agents";
import { browserStorage } from "@/lib/browser-storage";
import { getStageLabel, getStageNames, hasApprovals } from "@/lib/stages";
import { cn } from "@/lib/utils";
import type {
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryInfo,
  ProviderDefaults,
} from "@/types/api";
import { useRepoFactory } from "../hooks/use-repo-factory";
import {
  buildBlueprintPayload,
  buildRepoSpec,
  buildStartPayload,
  countChangedOptions,
  isBlocked,
  NO_REPO,
  OTHER_REPO,
  parseRunOptions,
  type RunOptions,
  type StartBlueprintPayload,
  type StartRunPayload,
} from "../utils/run-options";
import { RepoFactoryNote } from "./repo-factory-note";

const STORAGE_KEY = "deepfactory:run-options";
const FIELD_CLASS =
  "h-[var(--df-control-h-lg)] w-full rounded-control border border-border bg-background px-2.5 font-mono text-meta text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:outline-none disabled:opacity-50 [&>option]:bg-popover [&>option]:text-popover-foreground";

function Field({
  label,
  children,
}: {
  label: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block font-mono text-meta text-muted-foreground">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

const MODE_LABELS: Record<RunOptions["mode"], string> = {
  agent: "One agent",
  blueprint: "Blueprint",
};

function ModeSwitch({
  mode,
  onChange,
}: {
  mode: RunOptions["mode"];
  onChange: (mode: RunOptions["mode"]) => void;
}) {
  const name = useId();
  return (
    <fieldset className="mr-1 flex h-[var(--df-control-h)] rounded-control border border-border bg-background p-0.5 font-mono">
      <legend className="sr-only">Who does the work</legend>
      {(["agent", "blueprint"] as const).map((value) => (
        <label
          key={value}
          className={cn(
            "flex cursor-pointer items-center rounded-control px-2.5 text-meta transition-colors has-focus-visible:ring-2 has-focus-visible:ring-signal",
            mode === value
              ? "bg-primary font-medium text-primary-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <input
            type="radio"
            name={name}
            checked={mode === value}
            onChange={() => onChange(value)}
            className="sr-only"
          />
          {MODE_LABELS[value]}
        </label>
      ))}
    </fieldset>
  );
}

const MAX_NAMED_STAGES = 6;

function describeBlueprint(graph: BlueprintGraphPayload): string {
  const stages = getStageNames(graph).map((name) => getStageLabel(graph, name));
  const route =
    stages.length > MAX_NAMED_STAGES
      ? `up to ${stages.length} stages`
      : new Intl.ListFormat("en-GB").format(stages);
  const pause = hasApprovals(graph) ? ", and may stop for your approval" : "";
  return `Goes through ${route}. Slower and costs more than one agent${pause}.`;
}

export function PromptBox({
  factory: serverFactory,
  blueprintGraph: serverGraph,
  runtime,
  providerDefaults,
  renderGraph,
  onStart,
  onStartBlueprint,
}: {
  factory: FactoryInfo;
  blueprintGraph: BlueprintGraphPayload;
  runtime: ControlPlaneRuntimeInfo | undefined;
  /** The admin's stored run defaults, when the server has any (`/api/health` → `providers.defaults`). */
  providerDefaults?: ProviderDefaults | null;
  renderGraph: (graph: BlueprintGraphPayload) => ReactNode;
  onStart: (payload: StartRunPayload) => Promise<void>;
  onStartBlueprint: (payload: StartBlueprintPayload) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState(process.env.NEXT_PUBLIC_DEMO_REQUEST ?? "");
  // The practice agent does no work, so it goes last.
  const agentTypes = [...(runtime?.harnesses ?? [])].sort(
    (a, b) => Number(isPracticeAgent(a)) - Number(isPracticeAgent(b)),
  );
  const [savedOptions, setOptions] = useState<RunOptions>(() =>
    parseRunOptions(browserStorage.get(STORAGE_KEY), serverFactory, agentTypes),
  );
  const { state: own, chooseServer, checkAgain } = useRepoFactory(
    runtime?.repoFactories
      ? (buildRepoSpec(savedOptions, serverFactory, { isChecking: false, usesServer: false }) ?? null)
      : null,
  );
  const { factory, blueprintGraph } =
    own?.check?.kind === "ok"
      ? own.check
      : { factory: serverFactory, blueprintGraph: serverGraph };
  const hasBlueprint = getStageNames(blueprintGraph).length > 0;
  const options: RunOptions = {
    ...savedOptions,
    ...(hasBlueprint ? {} : { mode: "agent" }),
    // The chosen repo's factory may not have what was picked from another one.
    ...(Object.hasOwn(factory.workers, savedOptions.worker) ? {} : { worker: "" }),
    ...(Object.hasOwn(factory.runners, savedOptions.runner) ? {} : { runner: "" }),
  };
  const isBlueprint = options.mode === "blueprint";
  const [showOptions, setShowOptions] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const optionsId = useId();

  const set = <K extends keyof RunOptions>(key: K, value: RunOptions[K]) =>
    setOptions((current) => ({ ...current, [key]: value }));
  const setMode = (mode: RunOptions["mode"]) => {
    set("mode", mode);
    // Kept straight away, while the other choices are kept once a run starts with them.
    const kept = parseRunOptions(browserStorage.get(STORAGE_KEY), serverFactory, agentTypes);
    browserStorage.set(STORAGE_KEY, JSON.stringify({ ...kept, mode }));
  };
  const hasRepo = options.repo !== NO_REPO;
  const hasOptions = !isBlueprint || hasRepo;
  const changedCount = countChangedOptions(options, own);
  const canStart = Boolean(prompt.trim()) && !starting && !(own && isBlocked(own));
  const { worker, harness, model } = options;
  const planned = planAgent({ factory, runtime, worker, harness, model, providerDefaults });
  const defaultAgent = planAgent({ factory, runtime, worker, providerDefaults });
  const defaultModel = getAgentModel(
    planAgent({ factory, runtime, worker, harness, providerDefaults }) ?? { harnessType: "" },
  );
  const stagePlans = blueprintGraph.nodes
    .filter(({ kind }) => kind === "leaf")
    .map((node) => ({
      label: getStageLabel(blueprintGraph, node.id),
      agent: planAgent({ factory, runtime, worker: node.worker, providerDefaults }),
    }));
  const agentNote = isBlueprint ? describeStagePlans(stagePlans) : describeAgentPlan(planned);
  const serverNote = [isBlueprint && describeBlueprint(serverGraph), agentNote].filter(Boolean).join(" ");
  const offReason = hasRepo && runtime?.repoFactoriesOffReason;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canStart) return;
    setStarting(true);
    setError(null);
    try {
      if (isBlueprint) await onStartBlueprint(buildBlueprintPayload(prompt, options, serverFactory, own));
      else await onStart(buildStartPayload(prompt, options, serverFactory, own));
      browserStorage.set(STORAGE_KEY, JSON.stringify(savedOptions));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label="New run"
      className="df-panel transition-colors focus-within:border-foreground"
    >
      <textarea
        aria-label="What needs doing?"
        placeholder="What needs doing?"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
        className="block field-sizing-content max-h-80 min-h-16 w-full resize-none bg-transparent px-4 pt-3.5 font-sans text-body-lg leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
      />

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2 px-3 pt-1 pb-3 font-mono">
        <div className="relative flex min-w-0 items-center text-foreground">
          <FolderGit2 className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-signal-text" />
          <select
            aria-label="Repository"
            value={options.repo}
            onChange={(e) => {
              set("repo", e.target.value);
              set("baseBranch", "");
            }}
            className="h-[var(--df-control-h)] field-sizing-content max-w-52 cursor-pointer appearance-none truncate rounded-control border border-border bg-background pr-7 pl-7 text-meta text-foreground hover:border-foreground focus-visible:border-signal focus-visible:outline-none [&>option]:bg-popover [&>option]:text-popover-foreground"
          >
            <option value={NO_REPO}>No repository</option>
            {serverFactory.repositories.map((r) => (
              <option key={`${r.owner}/${r.name}`} value={`${r.owner}/${r.name}`}>
                {r.owner}/{r.name}
              </option>
            ))}
            <option value={OTHER_REPO}>Other repository</option>
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-muted-foreground" />
        </div>
        {own && (
          <div className="relative flex min-w-0 items-center text-foreground">
            <GitBranch className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
            <input
              aria-label="Start from branch"
              value={options.baseBranch}
              onChange={(e) => set("baseBranch", e.target.value)}
              placeholder={own.check && "commit" in own.check ? own.check.branch : "Default branch"}
              spellCheck={false}
              autoCapitalize="none"
              className="h-[var(--df-control-h)] field-sizing-content max-w-52 min-w-20 rounded-control border border-border bg-background pr-2 pl-7 text-meta text-foreground placeholder:text-muted-foreground hover:border-foreground focus-visible:border-signal focus-visible:outline-none"
            />
          </div>
        )}
        {hasBlueprint && <ModeSwitch mode={options.mode} onChange={setMode} />}

        <label
          title={hasRepo ? undefined : "Choose a repository first"}
          className={cn(
            "flex h-[var(--df-control-h)] items-center gap-2 rounded-control px-2 text-meta",
            hasRepo ? "cursor-pointer text-foreground/85 hover:text-foreground" : "text-muted-foreground",
          )}
        >
          <input
            type="checkbox"
            checked={hasRepo && options.openPr}
            disabled={!hasRepo}
            onChange={(e) => set("openPr", e.target.checked)}
            className="h-3.5 w-3.5 accent-signal"
          />
          {options.prReady ? "Open a PR" : "Open a draft PR"}
        </label>

        {hasOptions && (
          <button
            type="button"
            aria-expanded={showOptions}
            aria-controls={optionsId}
            onClick={() => setShowOptions((shown) => !shown)}
            className="flex h-[var(--df-control-h)] items-center gap-1.5 rounded-control px-2 text-meta text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-signal focus-visible:outline-none"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Options
            {changedCount > 0 && (
              <span className="text-signal-text tabular-nums">
                {changedCount}
                <span className="sr-only"> changed</span>
              </span>
            )}
          </button>
        )}

        <Button
          type="submit"
          variant={prompt.trim() ? "default" : "outline"}
          disabled={!canStart}
          title="Start run (Ctrl or ⌘ + Enter)"
          className="ml-auto"
        >
          {starting && <Loader2 className="animate-spin" />}
          {starting ? "Starting" : "Start run"}
        </Button>
      </div>

      {own ? (
        <RepoFactoryNote
          state={own}
          isBlueprint={isBlueprint}
          agentNote={agentNote}
          serverNote={serverNote}
          onChooseServer={chooseServer}
          onCheckAgain={checkAgain}
          renderGraph={renderGraph}
        />
      ) : (
        <p className="border-t border-border px-4 py-2.5 font-mono text-meta break-words text-muted-foreground">
          {offReason && `This run uses the server's factory. ${offReason} `}
          {serverNote}
        </p>
      )}

      {options.repo === OTHER_REPO && (
        <div className="border-t border-border px-4 py-3">
          <Field label="GitHub repository or clone URL">
            {(id) => (
              <input
                id={id}
                required
                value={options.otherRepo}
                onChange={(e) => {
                  set("otherRepo", e.target.value);
                  set("baseBranch", "");
                }}
                placeholder="owner/name"
                className={FIELD_CLASS}
              />
            )}
          </Field>
        </div>
      )}

      <div
        id={optionsId}
        hidden={!showOptions || !hasOptions}
        className="border-t border-border px-4 pt-3.5 pb-4"
      >
        <div className="grid gap-3.5 sm:grid-cols-2">
          {!isBlueprint && (
            <>
              <Field label="Agent">
                {(id) => (
                  <select
                    id={id}
                    value={options.harness}
                    onChange={(e) => set("harness", e.target.value)}
                    className={FIELD_CLASS}
                  >
                    <option value="">
                      Default{defaultAgent && ` (${getAgentName(defaultAgent.harnessType)})`}
                    </option>
                    {agentTypes.map((type) => (
                      <option key={type} value={type}>
                        {getAgentName(type)}
                        {isPracticeAgent(type) && " (dry run)"}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="Model">
                {(id) => (
                  <input
                    id={id}
                    value={options.model}
                    onChange={(e) => set("model", e.target.value)}
                    placeholder={defaultModel ? `Default (${defaultModel})` : "Default"}
                    className={FIELD_CLASS}
                  />
                )}
              </Field>
              <Field label="Worker">
                {(id) => (
                  <select
                    id={id}
                    value={options.worker}
                    onChange={(e) => set("worker", e.target.value)}
                    className={FIELD_CLASS}
                  >
                    <option value="">Default ({factory.foreman})</option>
                    {Object.keys(factory.workers).map((w) => (
                      <option key={w} value={w}>
                        {w}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label="Runner">
                {(id) => (
                  <select
                    id={id}
                    value={options.runner}
                    onChange={(e) => set("runner", e.target.value)}
                    className={FIELD_CLASS}
                  >
                    <option value="">Default</option>
                    {Object.keys(factory.runners).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </>
          )}
          {hasRepo && !own && (
            <Field label="Start from branch">
              {(id) => (
                <input
                  id={id}
                  value={options.branch}
                  onChange={(e) => set("branch", e.target.value)}
                  placeholder="main"
                  className={FIELD_CLASS}
                />
              )}
            </Field>
          )}
          {hasRepo && (
            <Field label="Open the PR as">
              {(id) => (
                <select
                  id={id}
                  value={options.prReady ? "ready" : "draft"}
                  disabled={!options.openPr}
                  onChange={(e) => set("prReady", e.target.value === "ready")}
                  className={FIELD_CLASS}
                >
                  <option value="draft">Draft</option>
                  <option value="ready">Ready for review</option>
                </select>
              )}
            </Field>
          )}
        </div>
      </div>

      {error && (
        <p
          role="alert"
          className="border-t border-status-fail/40 bg-status-fail-surface px-4 py-3 font-mono text-meta whitespace-pre-line text-status-fail"
        >
          {error}
        </p>
      )}
    </form>
  );
}
