import { ArrowLeft, FileCode2, MessageSquareText } from "lucide-react";
import { Fragment } from "react";
import { StageIcon } from "@/components/stage-track";
import { Button } from "@/components/ui/button";
import { describeAgent, planAgent } from "@/lib/agents";
import {
  describeStep,
  getStageLabel,
  type StageState,
  type StageStep,
} from "@/lib/stages";
import type {
  BlueprintGraphNode,
  BlueprintGraphPayload,
  ControlPlaneRuntimeInfo,
  FactoryInfo,
  RunRecord,
} from "@/types/api";

const listFormat = new Intl.ListFormat("en-GB");

const STEP_STATE_LABELS: Record<StageState, string> = {
  done: "Finished",
  working: "Working",
  approval: "Waiting for approval",
  stalled: "Stopped responding",
  failed: "Failed",
  stopping: "Stopping",
  queued: "Waiting to start",
  stopped: "Stopped",
  skipped: "Skipped",
  todo: "Still to come",
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="font-mono text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        {title}
      </h4>
      {children}
    </section>
  );
}

interface RunStageInspectorProps {
  stage: BlueprintGraphNode | null;
  graph: BlueprintGraphPayload;
  factory: FactoryInfo | null;
  runtime?: ControlPlaneRuntimeInfo;
  step?: StageStep;
  stageRuns: RunRecord[];
  canShowInChat: boolean;
  onShowInChat?: () => void;
  onViewInFiles?: (filePath: string) => void;
  availableFilePaths: ReadonlySet<string>;
  onBack?: () => void;
}

export function RunStageInspector({
  stage,
  graph,
  factory,
  runtime,
  step,
  stageRuns,
  canShowInChat,
  onShowInChat,
  onViewInFiles,
  availableFilePaths,
  onBack,
}: RunStageInspectorProps) {
  if (!stage) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center font-mono text-xs text-muted-foreground">
        Select a stage to read its instructions, worker, and next steps.
      </div>
    );
  }

  const childNames = new Set(
    graph.nodes.filter((node) => node.scopePath.includes(stage.id)).map((node) => node.id),
  );
  const nextEdges = graph.edges.filter(
    ({ source, target }) => source === stage.id && !childNames.has(target),
  );
  const canSendBackToHere = new Set(
    graph.edges.filter(({ target }) => target === stage.id).map(({ source }) => source),
  );

  const workerName = stage.worker ?? graph.rootWorker;
  const worker = workerName ? factory?.workers[workerName] : undefined;
  const latestRun = stageRuns.at(-1);
  const plannedAgent =
    factory && workerName ? planAgent({ factory, runtime, worker: workerName }) : undefined;
  const agentDescription = latestRun && !latestRun.inputs?.hasNoAgent
    ? describeAgent(latestRun)
    : plannedAgent
      ? describeAgent(plannedAgent)
      : undefined;

  const promptFileTarget =
    stage.promptFile && availableFilePaths.has(stage.promptFile) ? stage.promptFile : undefined;
  const defaultFileTarget =
    promptFileTarget ?? (availableFilePaths.has("factory.yaml") ? "factory.yaml" : undefined);

  const stepDetail = step
    ? describeStep(step) ||
      (step.visits > 1 ? `ran ${step.visits} times` : STEP_STATE_LABELS[step.state])
    : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <div className="space-y-5 text-[13px] leading-relaxed">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" aria-hidden />
              All stages
            </button>
          )}

          {/* Breadcrumb + title + current state */}
          <div className="space-y-1.5">
            {stage.scopePath.length > 0 && (
              <p className="font-mono text-xs text-muted-foreground">
                {stage.scopePath.map((scopeId) => getStageLabel(graph, scopeId)).join(" › ")}
              </p>
            )}
            <h3 className="font-display text-2xl leading-none tracking-wide text-foreground">
              {getStageLabel(graph, stage.id)}
            </h3>
            {step && (
              <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-foreground">
                <StageIcon state={step.state} />
                <span>{stepDetail}</span>
                {step.sentBackBy && (
                  <span className="text-muted-foreground">
                    · Sent back by {getStageLabel(graph, step.sentBackBy)}
                  </span>
                )}
              </div>
            )}
          </div>

          {stage.merges && (
            <Section title="What it does">
              <p className="text-foreground">
                Combines the work of{" "}
                {listFormat.format(stage.merges.map((name) => getStageLabel(graph, name)))}, which run
                at the same time. An agent only works on it when their changes conflict.
              </p>
            </Section>
          )}

          {/* Instructions */}
          {(stage.prompt || stage.promptFile) && (
            <Section title="Instructions">
              {stage.prompt && (
                <p className="rounded-[2px] border border-border bg-muted p-3 font-sans whitespace-pre-wrap break-words text-foreground">
                  {stage.prompt}
                </p>
              )}
              {stage.promptFile && (
                <p className="font-mono text-xs text-muted-foreground">
                  From{" "}
                  {promptFileTarget && onViewInFiles ? (
                    <button
                      type="button"
                      onClick={() => onViewInFiles(promptFileTarget)}
                      className="font-mono text-signal-text underline-offset-4 hover:underline"
                    >
                      {stage.promptFile}
                    </button>
                  ) : (
                    <span className="font-mono text-foreground">{stage.promptFile}</span>
                  )}
                </p>
              )}
            </Section>
          )}

          {stage.inputs && (
            <Section title="Inputs">
              <p className="break-words text-foreground">{stage.inputs}</p>
            </Section>
          )}

          {stage.outputs && (
            <Section title="Outputs">
              <p className="break-words text-foreground">{stage.outputs}</p>
            </Section>
          )}

          {/* Approvals */}
          {stage.gates.length > 0 && (
            <Section title="Approvals">
              <ul className="space-y-2">
                {stage.gates.map((gate) => (
                  <li
                    key={gate.name}
                    className="rounded-[2px] border border-border bg-card p-2.5"
                  >
                    <p className="font-mono text-xs text-foreground">
                      {gate.name}
                      <span className="font-sans text-muted-foreground">
                        {gate.when ? ` — ${gate.when}` : " — every time"}
                      </span>
                    </p>
                    {gate.prompt && (
                      <p className="mt-1 font-sans text-xs text-muted-foreground">{gate.prompt}</p>
                    )}
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {/* Worker */}
          {workerName && (
            <Section title="Worker">
              <p className="text-foreground">
                <span className="font-mono">{workerName}</span>
                {agentDescription && (
                  <span className="text-muted-foreground"> · {agentDescription}</span>
                )}
              </p>
              {worker?.runner && (
                <p className="font-mono text-xs text-muted-foreground">
                  Runner: <span>{worker.runner}</span>
                  {worker.skills.length > 0 &&
                    ` · Skills: ${worker.skills.map((s) => s.name).join(", ")}`}
                </p>
              )}
            </Section>
          )}

          {/* Next transitions */}
          {nextEdges.length > 0 && (
            <Section title="Next">
              <dl className="space-y-2">
                {nextEdges.map((edge) => {
                  const targetLabel =
                    edge.target === "__end__" ? "Finish" : getStageLabel(graph, edge.target);
                  const loopsBack =
                    edge.target !== stage.id && canSendBackToHere.has(edge.target);
                  return (
                    <Fragment key={edge.id}>
                      <dt className="font-mono text-xs text-foreground">
                        {targetLabel}
                        {loopsBack && (
                          <span className="text-muted-foreground">, which can send it back here</span>
                        )}
                      </dt>
                      {edge.when && <dd className="text-xs text-muted-foreground">{edge.when}</dd>}
                    </Fragment>
                  );
                })}
              </dl>
            </Section>
          )}
        </div>
      </div>

      {/* Footer actions (strictly read-only) */}
      {(canShowInChat || (defaultFileTarget && onViewInFiles)) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          {canShowInChat && onShowInChat && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-xs"
              onClick={onShowInChat}
            >
              <MessageSquareText className="size-3.5" aria-hidden />
              Show in chat
            </Button>
          )}
          {defaultFileTarget && onViewInFiles && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onViewInFiles(defaultFileTarget)}
            >
              <FileCode2 className="size-3.5" aria-hidden />
              View in files
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
