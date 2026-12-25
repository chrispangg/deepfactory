"use client";

import {
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  KeyRound,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { Fragment, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { describeAgent, getAgentName, planAgent } from "@/lib/agents";
import { getStageLabel } from "@/lib/stages";
import type {
  BlueprintGraphNode,
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  EventRecord,
  FactoryInfo,
  TaskDetailResponse,
} from "@/types/api";

interface StageInspectorProps {
  stage: BlueprintGraphNode | null;
  graph: BlueprintGraphPayload;
  /** Null when the task uses its repo's own factory, which the page doesn't have. */
  factory: FactoryInfo | null;
  runtime: ControlPlaneRuntimeInfo | undefined;
  taskDetail: TaskDetailResponse | null;
  onRespondGate: (gateId: string, answer: string, note?: string) => Promise<void>;
  onInspectRun?: (runId: string) => void;
  submittingGateId: string | null;
}

function renderEventLine(ev: EventRecord): { tag: string; tone: string; body: string } {
  const e = ev.event;
  switch (e.kind) {
    case "session_init":
      return {
        tag: "session",
        tone: "text-sky-300",
        body: `${getAgentName(String(e.harnessType ?? ""))} session=${String(e.sessionId ?? "")}`,
      };
    case "tool_use":
      return {
        tag: "tool",
        tone: "text-violet-300",
        body: `${String(e.name ?? "")} ${JSON.stringify(e.input ?? {})}`,
      };
    case "tool_result":
      return {
        tag: e.isError ? "tool:err" : "tool:ok",
        tone: e.isError ? "text-rose-300" : "text-emerald-300",
        body: String(e.output ?? ""),
      };
    case "assistant_text":
      return {
        tag: "assistant",
        tone: "text-zinc-100",
        body: String(e.text ?? ""),
      };
    case "usage": {
      const u = (e.usage ?? {}) as { inputTokens?: number; outputTokens?: number };
      return {
        tag: "usage",
        tone: "text-zinc-400",
        body: `in=${u.inputTokens ?? 0} out=${u.outputTokens ?? 0}`,
      };
    }
    case "gate_opened":
      return {
        tag: "gate:open",
        tone: "text-amber-300",
        body: `${String(e.gateName ?? "")} — ${String(e.prompt ?? "")}`,
      };
    case "gate_answered":
      return {
        tag: "gate:ans",
        tone: "text-emerald-300",
        body: `${String(e.gateName ?? "")} -> ${String(e.answer ?? "")}${e.note ? ` (${String(e.note)})` : ""}`,
      };
    case "stage_transition":
      return {
        tag: "transition",
        tone: "text-cyan-300",
        body: `${String(e.fromStage ?? "start")} -> ${String(e.toStage ?? "")}${e.reason ? ` (${String(e.reason)})` : ""}`,
      };
    case "run_completed":
      return {
        tag: `done:${String(e.status ?? "")}`,
        tone: e.status === "succeeded" ? "text-emerald-400" : "text-rose-400",
        body: String(e.summary ?? ""),
      };
    default:
      return {
        tag: e.kind,
        tone: "text-zinc-400",
        body: JSON.stringify(e),
      };
  }
}

export function StageInspector({
  stage,
  graph,
  factory,
  runtime,
  taskDetail,
  onRespondGate,
  onInspectRun,
  submittingGateId,
}: StageInspectorProps) {
  const [note, setNote] = useState("");

  if (!stage) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-sm text-zinc-400">
        <Terminal className="mb-3 h-8 w-8 text-zinc-600" />
        <p className="font-medium text-zinc-200">Select a Blueprint stage</p>
        <p className="mt-1 max-w-[240px] text-xs text-zinc-500">
          Select a stage to see its worker bindings, runs, human gates, and live
          transcripts.
        </p>
      </div>
    );
  }

  // A group also links to its own first stage, which the graph shows inside it.
  const childNames = new Set(
    graph.nodes.filter((node) => node.scopePath.includes(stage.id)).map((node) => node.id),
  );
  const nextStages = graph.edges.filter(
    ({ source, target }) => source === stage.id && !childNames.has(target),
  );
  const worker = stage.worker ? factory?.workers[stage.worker] : undefined;
  const stageRuns = (taskDetail?.runs ?? []).filter((r) => r.stageName === stage.id);
  const stageEvents = (taskDetail?.events ?? []).filter((ev) => ev.stageName === stage.id);
  const openGate = (taskDetail?.gates ?? []).find(
    (g) => g.stageName === stage.id && g.status === "open",
  );
  const isSubmitting = openGate ? submittingGateId === openGate.id : false;

  const nextAgent = factory && worker && planAgent({ factory, runtime, worker: worker.name });

  return (
    <ScrollArea className="h-full">
      <div className="space-y-4 p-4">
        {/* Header */}
        <div>
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-mono text-base font-semibold text-zinc-100">{stage.displayName ?? stage.label}</h2>
            <Badge variant="outline" className="font-mono text-[10px] uppercase">
              {stage.kind}
            </Badge>
          </div>
          {worker && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
              <span className="inline-flex items-center gap-1 rounded bg-zinc-900 px-2 py-0.5 font-mono text-zinc-200 border border-zinc-800">
                <Cpu className="h-3 w-3 text-zinc-400" />
                {worker.name}
              </span>
              {nextAgent && <span className="text-[11px]">New runs use {describeAgent(nextAgent)}</span>}
            </div>
          )}
        </div>

        {/* Inline Gate Action Card when paused on this stage */}
        {openGate && (
          <div className="rounded-xl border border-amber-500/50 bg-amber-950/30 p-3.5 space-y-3">
            <div className="flex items-center gap-2 text-amber-300">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span className="font-mono text-xs font-semibold uppercase tracking-wide">
                Human Gate Open: {openGate.gateName}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-amber-100/90">{openGate.prompt}</p>
            <p className="font-mono text-[11px] text-amber-300/80">
              Expected: {openGate.expectedOutputs}
            </p>
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Optional review feedback or revision note..."
              className="min-h-[68px] bg-zinc-950/80 text-xs"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={isSubmitting}
                className="bg-emerald-600 text-white hover:bg-emerald-500"
                onClick={async () => {
                  await onRespondGate(openGate.id, "approved", note);
                  setNote("");
                }}
              >
                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                Approve &amp; Resume
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={isSubmitting}
                className="border-amber-500/40 text-amber-200 hover:bg-amber-500/15"
                onClick={async () => {
                  await onRespondGate(openGate.id, "revise", note);
                  setNote("");
                }}
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                Request Revision
              </Button>
            </div>
          </div>
        )}

        {/* Stage Spec & Worker Metadata */}
        {stage.prompt && (
          <div className="space-y-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Stage Instructions
            </h3>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs leading-relaxed text-zinc-300 whitespace-pre-wrap">
              {stage.prompt}
            </div>
          </div>
        )}

        {stage.gates.length > 0 && (
          <div className="space-y-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Approvals
            </h3>
            {stage.gates.map((gate) => (
              <p key={gate.name} className="text-xs leading-relaxed text-zinc-300">
                <span className="font-mono text-zinc-200">{gate.name}</span>
                {gate.when ? `: ${gate.when}` : ": every time"}
              </p>
            ))}
          </div>
        )}

        {nextStages.length > 0 && (
          <div className="space-y-1.5">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Next
            </h3>
            <dl className="space-y-1.5 text-xs leading-relaxed">
              {nextStages.map((edge) => (
                <Fragment key={edge.id}>
                  <dt className="text-zinc-200">
                    {edge.target === "__end__" ? "Finish" : getStageLabel(graph, edge.target)}
                  </dt>
                  {edge.when && <dd className="text-zinc-400">{edge.when}</dd>}
                </Fragment>
              ))}
            </dl>
          </div>
        )}

        {worker && (
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5">
              <div className="flex items-center gap-1 text-zinc-400">
                <Sparkles className="h-3 w-3" /> Skills
              </div>
              <div className="mt-1 font-mono text-zinc-200">
                {worker.skills.length > 0 ? worker.skills.map((s) => s.name).join(", ") : "none"}
              </div>
            </div>
            <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2.5">
              <div className="flex items-center gap-1 text-zinc-400">
                <KeyRound className="h-3 w-3" /> Secrets / MCP
              </div>
              <div className="mt-1 font-mono text-zinc-200">
                {worker.secrets.join(", ") || "none"}
                {Object.keys(worker.mcpServers).length > 0
                  ? ` · mcp:${Object.keys(worker.mcpServers).join(",")}`
                  : ""}
              </div>
            </div>
          </div>
        )}

        <Separator className="bg-zinc-800" />

        {/* Stage Runs */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Stage Runs ({stageRuns.length})
            </h3>
          </div>
          {stageRuns.length === 0 ? (
            <p className="rounded-lg border border-dashed border-zinc-800 p-3 text-xs text-zinc-500">
              {taskDetail
                ? "This stage has not executed yet on the selected task."
                : "Select or launch a task to inspect live stage runs."}
            </p>
          ) : (
            <div className="space-y-2">
              {stageRuns.map((run) => (
                <div
                  key={run.id}
                  className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-medium text-zinc-200">{run.id}</span>
                    <div className="flex items-center gap-1.5">
                      {Boolean(run.inputs?.resumed) && (
                        <Badge variant="outline" className="text-[10px] font-mono border-sky-500/40 text-sky-300">
                          --resume
                        </Badge>
                      )}
                      <Badge
                        variant="secondary"
                        className={`text-[10px] font-mono ${
                          run.status === "succeeded"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : run.status === "paused_on_gate"
                              ? "bg-amber-500/15 text-amber-300"
                              : run.status === "failed"
                                ? "bg-rose-500/15 text-rose-300"
                                : "bg-sky-500/15 text-sky-300"
                        }`}
                      >
                        {run.status}
                      </Badge>
                      {onInspectRun && (
                        <button
                          type="button"
                          onClick={() => onInspectRun(run.id)}
                          className="inline-flex items-center gap-0.5 rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300 hover:border-zinc-600 hover:text-white"
                          title="Open run detail"
                        >
                          detail
                          <ArrowUpRight className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-zinc-400">
                    <span>{describeAgent(run)}</span>
                    {run.harnessSessionId && <span>session={run.harnessSessionId}</span>}
                    {run.usage && (
                      <span>
                        tokens={run.usage.inputTokens}in/{run.usage.outputTokens}out
                      </span>
                    )}
                  </div>
                  {typeof run.outputs?.summary === "string" && run.outputs.summary && (
                    <p className="rounded bg-zinc-950/80 px-2 py-1.5 font-mono text-[11px] text-zinc-300">
                      {run.outputs.summary}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Normalized Transcript */}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Wrench className="h-3.5 w-3.5 text-zinc-400" />
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
              Normalized Transcript ({stageEvents.length})
            </h3>
          </div>
          {stageEvents.length === 0 ? (
            <p className="text-xs text-zinc-500">No events recorded for this stage yet.</p>
          ) : (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] space-y-1.5">
              {stageEvents.map((ev) => {
                const line = renderEventLine(ev);
                return (
                  <div key={ev.seq} className="leading-relaxed break-words">
                    <span className="text-zinc-600 mr-1.5">#{ev.seq}</span>
                    <span className={`${line.tone} mr-1.5 font-semibold`}>[{line.tag}]</span>
                    <span className="text-zinc-300">{line.body}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </ScrollArea>
  );
}
