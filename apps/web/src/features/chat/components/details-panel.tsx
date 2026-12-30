import { Check, Copy, Loader2 } from "lucide-react";
import Link from "next/link";
import { type FormEvent, type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  describeOwnAgent,
  getAgentModel,
  getAgentName,
  isPracticeAgent,
  summarizeAgents,
} from "@/lib/agents";
import { chatRoute } from "@/lib/control-plane-routes";
import { formatDuration } from "@/lib/format-duration";
import { isMergeStage, stageLabel, withMergeNames } from "@/lib/stages";
import { useLiveClock } from "@/lib/use-live-clock";
import type {
  InlineSubagentRecord,
  RunDetailResponse,
  RunRecord,
  RunStatus,
} from "@/types/api";
import type { ChatActions } from "../hooks/use-chat-actions";
import type { ChatSource } from "../utils/chat-source";

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Waiting to start",
  running: "Working",
  paused_on_gate: "Waiting for approval",
  succeeded: "Finished",
  failed: "Failed",
  cancelling: "Stopping",
  cancelled: "Stopped",
};

const MESSAGE_LABELS: Record<string, string> = {
  queued: "Waiting",
  running: "Working",
  completed: "Finished",
  failed: "Failed",
  cancelled: "Not finished",
};

const LINK_CLASS = "text-signal-text underline-offset-4 hover:underline";

function formatTime(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

function stepName(run: RunRecord): string | undefined {
  return isMergeStage(run.stageName) ? stageLabel(run.stageName!) : run.stageName;
}

function repoLabel(run: RunRecord): string | undefined {
  const repo = run.repoSpec;
  return repo?.owner && repo.name ? `${repo.owner}/${repo.name}` : repo?.cloneUrl;
}

function formatCost(costUsd: number): string {
  return `$${costUsd.toFixed(costUsd < 0.01 ? 4 : 2)}`;
}

function ofLimit(used: number, limit: number | undefined, format: (value: number) => string) {
  if (limit) return `${format(used)} of ${format(limit)}`;
  return used > 0 && format(used);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2.5 border-t border-border px-4 py-4">
      <h3 className="font-mono text-xs font-semibold text-foreground uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  if (!children) return null;
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-3 py-1">
      <dt className="font-mono text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </div>
  );
}

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };
  return (
    <span className="flex items-start gap-1.5">
      <span className="min-w-0 font-mono text-xs leading-5 break-all">{id}</span>
      <Button
        size="icon-xs"
        variant="ghost"
        className="text-muted-foreground"
        aria-label={copied ? "Run ID copied" : "Copy run ID"}
        onClick={() => void copy()}
      >
        {copied ? <Check className="text-status-ok" /> : <Copy />}
      </Button>
    </span>
  );
}

function Json({ label, value }: { label: string; value: unknown }) {
  return (
    <pre
      tabIndex={0}
      aria-label={label}
      className="max-h-96 overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-xs leading-5 text-foreground"
    >
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

/** IDs, settings, tokens, scores, sub-agents and raw events for one step of a chat. */
export function DetailsPanel({
  source,
  runId,
  onSelectRun,
  onOpenFactory,
  canWrite,
  isSampleMode,
  actions,
}: {
  source: ChatSource;
  runId: string | undefined;
  onSelectRun: (runId: string) => void;
  onOpenFactory?: () => void;
  canWrite: boolean;
  isSampleMode: boolean;
  actions: Pick<ChatActions, "score" | "interrupt" | "startSubAgent">;
}) {
  const [busy, setBusy] = useState<"score" | "interrupt" | "subAgent" | null>(null);
  const [subAgentPrompt, setSubAgentPrompt] = useState("");

  const runs = source.kind === "task" ? withMergeNames(source.detail.runs) : [source.detail.run];
  const run = runs.find((r) => r.id === runId) ?? runs.at(-1);
  const isLive = run?.status === "running" || run?.status === "cancelling";
  const nowMs = useLiveClock(isLive && !isSampleMode);

  if (!run) return <p className="p-4 font-mono text-xs text-muted-foreground">No steps have started yet.</p>;

  const step: Partial<RunDetailResponse> | undefined =
    source.kind === "task" ? source.steps.get(run.id) : source.detail;
  const messages = step?.messages ?? [];
  const scores = step?.scores ?? [];
  const missingScores = step?.missingScores ?? [];
  const children = step?.children ?? [];
  const childAgents = summarizeAgents(children);
  const subagents =
    step?.subagents ??
    (Array.isArray(run.outputs?.inlineSubagents)
      ? (run.outputs.inlineSubagents as InlineSubagentRecord[])
      : []);
  const mailbox = step?.mailbox ?? [];
  const events =
    source.kind === "task"
      ? source.detail.events.filter((e) =>
          e.runId ? e.runId === run.id : e.stageName === run.stageName,
        )
      : source.events;

  const { usage, gitOutcome } = run;
  const hasNoAgent = run.inputs?.hasNoAgent === true;
  const isSettled = run.status === "succeeded" || run.status === "failed";
  const end = run.finishedAt ? Date.parse(run.finishedAt) : isLive && !isSampleMode ? nowMs : NaN;
  const duration = end - Date.parse(run.startedAt);

  const act = async (name: NonNullable<typeof busy>, action: () => Promise<unknown>) => {
    setBusy(name);
    await action();
    setBusy(null);
  };

  const handleStartSubAgent = (event: FormEvent) => {
    event.preventDefault();
    const prompt = subAgentPrompt.trim();
    if (!prompt) return;
    void act("subAgent", async () => {
      if (await actions.startSubAgent(run.id, prompt)) setSubAgentPrompt("");
    });
  };

  return (
    <div className="text-[13px] leading-5">
      <div className="space-y-3 px-4 py-4">
        {runs.length > 1 && (
          <label className="flex items-center gap-3">
            <span className="font-mono text-xs text-muted-foreground">Step</span>
            <select
              value={run.id}
              onChange={(e) => onSelectRun(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-card px-2 font-mono text-xs text-foreground focus-visible:border-signal focus-visible:outline-none"
            >
              {runs.map((r, i) => (
                <option key={r.id} value={r.id}>
                  {i + 1}. {stepName(r) ?? r.title ?? r.id} ({STATUS_LABELS[r.status]})
                </option>
              ))}
            </select>
          </label>
        )}
        <dl>
          <Row label="Status">{STATUS_LABELS[run.status]}</Row>
          <Row label="Error">
            {run.status === "failed" && (run.errorMessage || run.errorCode)}
          </Row>
          <Row label="Time">{Number.isFinite(duration) ? formatDuration(duration) : undefined}</Row>
          <Row label="Tokens">
            {usage &&
              `${usage.inputTokens.toLocaleString()} in, ${usage.outputTokens.toLocaleString()} out`}
          </Row>
          <Row label="Cost">{usage?.costUsd !== undefined && formatCost(usage.costUsd)}</Row>
          <Row label="Agent">
            {hasNoAgent ? "None. The server merged the work itself." : getAgentName(run.harnessType)}
            {!hasNoAgent &&
              isPracticeAgent(run.harnessType) &&
              ", which uses no model and changes nothing"}
          </Row>
          <Row label="Model">
            {!hasNoAgent &&
              !isPracticeAgent(run.harnessType) &&
              [
                getAgentModel(run) ?? "Not known, because the agent didn't say",
                run.reasoningLevel && `${run.reasoningLevel} reasoning`,
              ]
                .filter(Boolean)
                .join(", ")}
          </Row>
          <Row label="Worker">{run.workerName}</Row>
          <Row label="Runner">
            {[run.runnerName, run.sandboxTarget].filter(Boolean).join(", ") || "Default"}
          </Row>
          <Row label="Repository">{repoLabel(run)}</Row>
          <Row label="Factory">
            {(run.factorySource || run.factoryName || onOpenFactory) && (
              <>
                <span className="block">
                  {run.factorySource
                    ? `${run.factorySource.owner}/${run.factorySource.name}, ${run.factorySource.branch} at ${run.factorySource.commit.slice(0, 7)}`
                    : run.factoryName
                      ? `Server factory (${run.factoryName})`
                      : "Server factory"}
                </span>
                {onOpenFactory && (
                  <button
                    type="button"
                    onClick={onOpenFactory}
                    className={`mt-1 block text-left font-mono text-xs ${LINK_CLASS}`}
                  >
                    View Blueprint &amp; files
                  </button>
                )}
              </>
            )}
          </Row>
          <Row label="Branch">{gitOutcome?.branchName ?? run.repoSpec?.workingBranch}</Row>
          <Row label="Started by">
            {[run.triggerSource, run.externalRef].filter(Boolean).join(", ")}
          </Row>
          <Row label="Started">{formatTime(run.startedAt)}</Row>
          <Row label="Finished">{formatTime(run.finishedAt)}</Row>
          <Row label="Run ID">
            <CopyId key={run.id} id={run.id} />
          </Row>
          <Row label="Agent session">
            {run.harnessSessionId && <span className="font-mono text-xs">{run.harnessSessionId}</span>}
          </Row>
          <Row label="Snapshot">
            {run.workspaceSnapshotKey && (
              <span className="font-mono text-xs break-all">{run.workspaceSnapshotKey}</span>
            )}
          </Row>
          <Row label="Lease owner">
            {run.leaseOwner && <span className="font-mono text-xs">{run.leaseOwner}</span>}
          </Row>
          <Row label="Parent run">
            {run.parentRunId && (
              <Link href={chatRoute(run.parentRunId)} className={`font-mono text-xs ${LINK_CLASS}`}>
                {run.parentRunId}
              </Link>
            )}
          </Row>
          <Row label="Blueprint">
            {run.taskId &&
              (onOpenFactory ? (
                <button
                  type="button"
                  onClick={onOpenFactory}
                  className={`text-left font-mono text-xs ${LINK_CLASS}`}
                >
                  {stepName(run) ?? run.taskId}
                </button>
              ) : (
                <Link href={chatRoute(run.taskId)} className={`font-mono text-xs ${LINK_CLASS}`}>
                  {stepName(run) ?? run.taskId}
                </Link>
              ))}
          </Row>
        </dl>
        {canWrite && (isSettled || run.status === "running") && (
          <div className="flex flex-wrap gap-2">
            {isSettled && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => void act("score", () => actions.score(run.id))}
              >
                {busy === "score" && <Loader2 className="animate-spin" />}
                Score this run
              </Button>
            )}
            {run.status === "running" && (
              <Button
                variant="outline"
                size="sm"
                title="Ends what the agent is doing now, then moves on to the next message"
                disabled={busy !== null}
                onClick={() => void act("interrupt", () => actions.interrupt(run.id))}
              >
                {busy === "interrupt" && <Loader2 className="animate-spin" />}
                Interrupt turn
              </Button>
            )}
          </div>
        )}
      </div>

      {source.kind === "task" && source.detail.usage && (
        <Section title="Whole task">
          <dl>
            <Row label="Tokens">
              {ofLimit(source.detail.usage.tokens, source.detail.limit?.maxTaskTokens, (tokens) =>
                tokens.toLocaleString(),
              )}
            </Row>
            <Row label="Cost">
              {ofLimit(source.detail.usage.costUsd, source.detail.limit?.maxTaskCostUsd, formatCost)}
            </Row>
          </dl>
        </Section>
      )}

      {scores.length + missingScores.length > 0 && (
        <Section title="Scores">
          <ul className="space-y-3">
            {scores.map((score) => (
              <li key={score.id}>
                <p className="flex justify-between gap-3 font-mono text-xs text-foreground">
                  {score.scorerName}
                  <span className={score.passed ? "text-status-ok" : "text-status-fail"}>
                    {score.passed ? "Passed" : "Failed"}, {score.score}
                  </span>
                </p>
                <p className="text-muted-foreground">{score.rationale}</p>
                <p className="font-mono text-[11px] text-muted-foreground">
                  {[score.label, score.modelUsed].filter(Boolean).join(", ")}
                </p>
              </li>
            ))}
            {missingScores.map((missing) => (
              <li key={missing.scorerName}>
                <p className="flex justify-between gap-3 font-mono text-xs text-foreground">
                  {missing.scorerName}
                  <span className="shrink-0 text-status-warn">No score</span>
                </p>
                <p className="text-muted-foreground">{missing.reason}</p>
                {missing.model && <p className="font-mono text-[11px] text-muted-foreground">{missing.model}</p>}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {messages.length > 0 && (
        <Section title="Messages">
          <ol className="space-y-3">
            {messages.map((message) => (
              <li key={message.id}>
                <p className="font-mono text-[11px] text-muted-foreground">
                  {[
                    message.author ?? message.role,
                    formatTime(message.createdAt),
                    MESSAGE_LABELS[message.status] ?? message.status,
                  ].join(", ")}
                </p>
                <p className="mt-0.5 line-clamp-6 whitespace-pre-wrap break-words text-foreground">
                  {message.content}
                </p>
                {message.snapshotKey && (
                  <p className="mt-0.5 font-mono text-[11px] break-all text-muted-foreground">
                    {message.snapshotKey}
                  </p>
                )}
              </li>
            ))}
          </ol>
        </Section>
      )}

      {subagents.length > 0 && (
        <Section title="Inline subagents (shared sandbox)">
          <p className="font-mono text-[11px] text-muted-foreground">
            Each ran inside this run&apos;s sandbox and working tree; edits were immediately in the run&apos;s workspace.
          </p>
          <ul className="space-y-3">
            {subagents.map((subagent) => {
              const transcript = events
                .map((record) => record.event)
                .filter(
                  (event) =>
                    event.kind === "subagent_event" &&
                    event.subagentId === subagent.id &&
                    event.event &&
                    typeof event.event === "object",
                )
                .map((event) => event.event as Record<string, unknown>);
              return (
                <li key={subagent.id} className="space-y-1 border-t border-border pt-2 first:border-t-0 first:pt-0">
                  <div className="flex justify-between gap-3">
                    <span className="min-w-0 font-mono text-xs text-foreground">
                      <span className="block truncate">{subagent.title || subagent.id}</span>
                      <span className="block text-[11px] text-muted-foreground">
                        {[
                          subagent.id,
                          getAgentName(subagent.harnessType),
                          subagent.model ?? undefined,
                          subagent.workerName,
                        ]
                          .filter(Boolean)
                          .join(", ")}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">
                      {STATUS_LABELS[subagent.status]}
                    </span>
                  </div>
                  {subagent.usage && (
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {subagent.usage.inputTokens.toLocaleString()} in, {subagent.usage.outputTokens.toLocaleString()} out
                      {subagent.usage.costUsd !== undefined && `, ${formatCost(subagent.usage.costUsd)}`}
                    </p>
                  )}
                  <p className="line-clamp-4 whitespace-pre-wrap break-words text-muted-foreground">
                    {subagent.prompt}
                  </p>
                  {subagent.summary && (
                    <p className="whitespace-pre-wrap break-words text-foreground">{subagent.summary}</p>
                  )}
                  {subagent.errorMessage && (
                    <p className="whitespace-pre-wrap break-words text-status-fail">
                      {subagent.errorCode ? `${subagent.errorCode}: ` : ""}
                      {subagent.errorMessage}
                    </p>
                  )}
                  {transcript.length > 0 && (
                    <details>
                      <summary className="cursor-pointer font-mono text-[11px] text-muted-foreground">
                        Transcript ({transcript.length})
                      </summary>
                      <ul className="mt-1.5 space-y-1.5">
                        {transcript.map((entry, index) => {
                          const kind = typeof entry.kind === "string" ? entry.kind : "event";
                          const text =
                            kind === "assistant_text"
                              ? String(entry.text ?? "")
                              : kind === "tool_use"
                                ? `${String(entry.name ?? "tool")} ${JSON.stringify(entry.input ?? {})}`
                                : kind === "tool_result"
                                  ? String(entry.output ?? "").slice(0, 400)
                                  : kind === "error"
                                    ? `${String(entry.code ?? "error")}: ${String(entry.message ?? "")}`
                                    : JSON.stringify(entry).slice(0, 400);
                          return (
                            <li key={`${subagent.id}-${index}`} className="font-mono text-[11px] break-words text-muted-foreground">
                              <span className="text-foreground">{kind}</span> {text}
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {(children.length > 0 || canWrite) && (
        <Section title="Sub-agents">
          {children.length > 0 && (
            <p className="font-mono text-[11px] text-muted-foreground">
              Each child runs in a separate sandbox and its changes are applied with apply_child_changes.
            </p>
          )}
          {children.length > 0 && (
            <>
              {childAgents?.differsBy !== "agent" && (
                <p className="font-mono text-xs text-muted-foreground">{childAgents?.label}</p>
              )}
              <ul className="space-y-2">
                {children.map((child) => {
                  const agent = describeOwnAgent(child, childAgents);
                  return (
                    <li key={child.id} className="flex justify-between gap-3">
                      <span className="min-w-0">
                        <Link href={chatRoute(child.id)} className={`block truncate ${LINK_CLASS}`}>
                          {child.title || child.id}
                        </Link>
                        {agent && <span className="block font-mono text-[11px] text-muted-foreground">{agent}</span>}
                      </span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {STATUS_LABELS[child.status]}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {canWrite && (
            <form onSubmit={handleStartSubAgent} className="flex gap-2">
              <input
                aria-label="Task for a new sub-agent"
                placeholder="Give a sub-agent a task"
                value={subAgentPrompt}
                onChange={(e) => setSubAgentPrompt(e.target.value)}
                className="h-8 min-w-0 flex-1 rounded-md border border-border bg-transparent px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-signal focus-visible:outline-none"
              />
              <Button
                type="submit"
                variant="outline"
                disabled={!subAgentPrompt.trim() || busy !== null}
              >
                {busy === "subAgent" && <Loader2 className="animate-spin" />}
                Start
              </Button>
            </form>
          )}
        </Section>
      )}

      {mailbox.length > 0 && (
        <Section title="Messages between agents">
          <ul className="space-y-3">
            {mailbox.map((mail) => (
              <li key={mail.id}>
                <p className="font-mono text-[11px] break-all text-muted-foreground">
                  {mail.kind} from {mail.fromRunId} to {mail.toRunId}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">{mail.body}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {run.repoSpec && (
        <Section title="Repository settings">
          <Json label="Repository settings" value={run.repoSpec} />
        </Section>
      )}

      <section className="border-t border-border px-4 py-4">
        <details>
          <summary className="cursor-pointer font-mono text-xs font-semibold text-foreground uppercase">
            Raw events ({events.length})
          </summary>
          <div className="mt-2.5">
            <Json label="Raw events" value={events} />
          </div>
        </details>
      </section>
    </div>
  );
}
