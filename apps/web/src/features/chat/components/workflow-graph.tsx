"use client";

import { useMemo } from "react";
import { PlanGraph } from "@/components/plan-graph";
import type { PlanGraphLinkStyle } from "@/lib/plan-graph-layout";
import type { WorkflowTranscriptSelection } from "../utils/workflow-transcript";
import {
  buildWorkflowGraphModel,
  type WorkflowGraphNodeModel,
} from "../utils/workflow-graph";
import type { WorkflowJobView } from "../utils/workflow-jobs";

const STATUS_LABELS: Record<string, string> = {
  pending: "Planned",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  idle: "Idle",
};

const LEGEND: Array<{ style: PlanGraphLinkStyle; label: string }> = [
  { style: "planned", label: "Planned" },
  { style: "used", label: "Used" },
  { style: "loop", label: "Loop" },
  { style: "revise", label: "Revise" },
];

/** One job's plan DAG (or live fallback) in the shared PlanGraph renderer. */
export function WorkflowDag({
  job,
  selection,
  onSelect,
}: {
  job: WorkflowJobView;
  selection?: WorkflowTranscriptSelection;
  onSelect?: (selection: WorkflowTranscriptSelection) => void;
}) {
  const model = useMemo(() => buildWorkflowGraphModel(job), [job]);
  const selectedJob = selection && selection.kind !== "root" && selection.jobId === job.id;
  const selectedStepId = selectedJob && selection.kind === "step" ? selection.stepId : null;
  const selectedNodeId = selectedJob && selection.kind === "node" ? selection.nodeId : null;
  const isRootSelected = selection?.kind === "root";

  const nodes = useMemo(
    () =>
      model.nodes.map((node) => {
        const isNodeSelected =
          node.isRoot
            ? isRootSelected
            : selectedNodeId === node.id ||
              Boolean(selectedStepId && node.stepIds.includes(selectedStepId));
        const statusLabel = STATUS_LABELS[node.status] ?? node.status;
        const workerLabel = node.sublabel ?? "";
        const sublabel = [workerLabel, statusLabel].filter(Boolean).join(" · ");
        const onClick =
          onSelect === undefined
            ? undefined
            : node.isRoot
              ? () => onSelect({ kind: "root" })
              : () => onSelect({ kind: "node", jobId: job.id, nodeId: node.id });
        return {
          id: node.id,
          label: node.label,
          sublabel,
          ...(node.note ? { note: node.note } : {}),
          ...(node.phase ? { phase: node.phase } : {}),
          ...(node.kind ? { kind: node.kind } : {}),
          status: node.status,
          selected: isNodeSelected,
          ...(onClick ? { onClick } : {}),
          ariaLabel: [
            node.label,
            workerLabel,
            statusLabel,
            node.stepIds.length > 1 ? `${node.stepIds.length} runs` : undefined,
          ]
            .filter(Boolean)
            .join(", "),
          testId: `workflow-graph-node-${node.id}`,
        };
      }),
    [model.nodes, job.id, selectedNodeId, selectedStepId, isRootSelected, onSelect],
  );

  const edges = useMemo(
    () =>
      model.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        kind: edge.kind,
        style: edge.style,
        ...(edge.label ? { label: edge.label } : {}),
      })),
    [model.edges],
  );

  const phases = useMemo(
    () => model.phases.map((phase) => ({ id: phase.id, title: phase.title })),
    [model.phases],
  );

  if (model.nodes.length === 0 || (!job.graph && job.steps.length === 0)) return null;

  return (
    <section aria-label={`Plan graph, plan revision ${job.planRevision}`} className="space-y-1.5">
      <h4 className="font-mono text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
        Plan graph
      </h4>
      <div className="h-56 min-w-0 overflow-hidden rounded-md border border-border bg-background sm:h-64 lg:h-72">
        <PlanGraph
          ariaLabel={`Workflow plan graph, plan revision ${job.planRevision}`}
          nodes={nodes}
          edges={edges}
          phases={phases}
          selectedId={
            model.nodes.find((node: WorkflowGraphNodeModel) => {
              if (node.isRoot) return isRootSelected;
              return (
                selectedNodeId === node.id ||
                Boolean(selectedStepId && node.stepIds.includes(selectedStepId))
              );
            })?.id ?? null
          }
          legend={LEGEND}
        />
      </div>
    </section>
  );
}
