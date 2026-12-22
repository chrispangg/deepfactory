"use client";

import {
  Background,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  CheckCircle2,
  Circle,
  Cpu,
  Flag,
  Layers,
  Loader2,
  Play,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import type {
  BlueprintGraphEdge,
  BlueprintGraphNode,
  BlueprintGraphPayload,
  TaskDetailResponse,
} from "@/types/api";

type StageRuntimeState = "idle" | "running" | "waiting_on_gate" | "succeeded" | "failed";

interface StageNodeData extends Record<string, unknown> {
  graphNode: BlueprintGraphNode;
  state: StageRuntimeState;
  runCount: number;
  selected: boolean;
  openGateName?: string;
}

function summarizeEdgeCondition(edge: BlueprintGraphEdge): string | undefined {
  if (!edge.when) return undefined;
  const lower = edge.when.toLowerCase();
  if (lower.includes("revise")) return "revise";
  if (lower.includes("approved")) return "approved";
  if (edge.source === edge.target) return "loop";
  if (lower.includes("spec")) return "needs spec";
  if (lower.includes("clear") || lower.includes("small")) return "direct";
  if (lower.includes("no code") || lower.includes("clarification")) return "handoff";
  return edge.when.length > 18 ? `${edge.when.slice(0, 16)}…` : edge.when;
}

function StageNode({ data }: NodeProps<Node<StageNodeData>>) {
  const { graphNode, state, runCount, selected, openGateName } = data;

  if (graphNode.kind === "start" || graphNode.kind === "end") {
    const isStart = graphNode.kind === "start";
    return (
      <div
        className={`flex items-center justify-center gap-2 rounded-full border px-5 py-1.5 text-xs font-medium tracking-wide uppercase shadow-sm ${
          isStart
            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
            : "border-zinc-700 bg-zinc-900/90 text-zinc-300"
        }`}
      >
        {!isStart && (
          <Handle type="target" position={Position.Top} className="!h-2 !w-2 !bg-zinc-500" />
        )}
        {isStart ? <Play className="h-3.5 w-3.5" /> : <Flag className="h-3.5 w-3.5" />}
        <span>{graphNode.label}</span>
        {isStart && (
          <Handle type="source" position={Position.Bottom} className="!h-2 !w-2 !bg-emerald-400" />
        )}
      </div>
    );
  }

  const borderByState: Record<StageRuntimeState, string> = {
    idle: "border-zinc-800 bg-zinc-950/95 hover:border-zinc-600",
    running:
      "border-sky-400/80 bg-sky-950/40 shadow-[0_0_24px_-4px_rgba(56,189,248,0.45)]",
    waiting_on_gate:
      "border-amber-400/90 bg-amber-950/35 shadow-[0_0_26px_-4px_rgba(251,191,36,0.45)]",
    succeeded: "border-emerald-500/60 bg-emerald-950/25 hover:border-emerald-400/80",
    failed: "border-rose-500/80 bg-rose-950/35",
  };

  const StatusIcon = () => {
    switch (state) {
      case "running":
        return <Loader2 className="h-4 w-4 animate-spin text-sky-400" />;
      case "waiting_on_gate":
        return <ShieldAlert className="h-4 w-4 animate-pulse text-amber-400" />;
      case "succeeded":
        return <CheckCircle2 className="h-4 w-4 text-emerald-400" />;
      case "failed":
        return <XCircle className="h-4 w-4 text-rose-400" />;
      default:
        return <Circle className="h-3.5 w-3.5 text-zinc-600" />;
    }
  };

  return (
    <div
      className={`w-[268px] cursor-pointer rounded-xl border px-3.5 py-3 transition-all ${borderByState[state]} ${
        selected ? "ring-2 ring-white/80 ring-offset-2 ring-offset-zinc-950" : ""
      }`}
    >
      <Handle
        type="target"
        position={Position.Top}
        className="!h-2.5 !w-2.5 !border-zinc-900 !bg-zinc-400"
      />
      <Handle
        id="side-in"
        type="target"
        position={Position.Right}
        style={{ top: "30%" }}
        className="!h-1.5 !w-1.5 !border-0 !bg-transparent !opacity-0"
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusIcon />
          <span className="truncate font-mono text-sm font-semibold text-zinc-100">
            {graphNode.label}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {graphNode.worker && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              <Cpu className="h-2.5 w-2.5 shrink-0 text-zinc-400" />
              {graphNode.worker}
            </span>
          )}
          {runCount > 0 && (
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px]">
              {runCount}x
            </Badge>
          )}
        </div>
      </div>

      {graphNode.kind === "scope" && (
        <div className="mt-2">
          <span className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 font-mono text-[10px] text-indigo-300">
            <Layers className="h-3 w-3" />
            nested scope
          </span>
        </div>
      )}

      {graphNode.gates.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 border-t border-zinc-800/80 pt-2">
          {graphNode.gates.map((g) => {
            const isOpen = openGateName === g.name;
            return (
              <span
                key={g.name}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                  isOpen
                    ? "border-amber-400/70 bg-amber-400/15 font-semibold text-amber-200"
                    : "border-amber-500/25 bg-amber-500/5 text-amber-300/80"
                }`}
              >
                <ShieldAlert className="h-3 w-3" />
                {isOpen ? `GATE OPEN: ${g.name}` : g.name}
              </span>
            );
          })}
        </div>
      )}

      <Handle
        type="source"
        position={Position.Bottom}
        className="!h-2.5 !w-2.5 !border-zinc-900 !bg-zinc-400"
      />
      <Handle
        id="side-out"
        type="source"
        position={Position.Right}
        style={{ top: "70%" }}
        className="!h-1.5 !w-1.5 !border-0 !bg-transparent !opacity-0"
      />
    </div>
  );
}

function SelfLoopEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  label,
  style,
  markerEnd,
}: EdgeProps) {
  const loopOffset = 58;
  const path = `M ${sourceX} ${sourceY} C ${sourceX + loopOffset} ${sourceY + 14}, ${targetX + loopOffset} ${targetY - 14}, ${targetX} ${targetY}`;
  const labelX = Math.max(sourceX, targetX) + loopOffset + 4;
  const labelY = (sourceY + targetY) / 2;

  return (
    <>
      <path
        id={id}
        d={path}
        fill="none"
        className="react-flow__edge-path"
        style={style}
        markerEnd={markerEnd}
      />
      {label && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: "absolute",
              transform: `translate(0%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: "none",
            }}
            className="rounded-md border border-amber-500/35 bg-zinc-950/95 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 shadow-sm"
          >
            {String(label)}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { stage: StageNode };
const edgeTypes = { selfLoop: SelfLoopEdge };

function computeVerticalLayout(
  graph: BlueprintGraphPayload,
): { positions: Map<string, { x: number; y: number }>; ranks: Map<string, number> } {
  const rank = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    if (e.source === e.target) continue;
    adj.get(e.source)?.push(e.target);
  }

  rank.set("__start__", 0);
  const queue = ["__start__"];
  let guard = 0;
  while (queue.length > 0 && guard++ < 500) {
    const cur = queue.shift()!;
    const curRank = rank.get(cur) ?? 0;
    for (const next of adj.get(cur) ?? []) {
      if (next === "__end__") continue;
      const existing = rank.get(next);
      if (existing === undefined || curRank + 1 > existing) {
        rank.set(next, curRank + 1);
        queue.push(next);
      }
    }
  }

  const maxNonEndRank = Math.max(1, ...Array.from(rank.values()));
  for (const n of graph.nodes) {
    if (n.id === "__end__") {
      rank.set(n.id, maxNonEndRank + 1);
    } else if (!rank.has(n.id)) {
      rank.set(n.id, 1);
    }
  }

  const rows = new Map<number, string[]>();
  for (const n of graph.nodes) {
    const r = rank.get(n.id) ?? 0;
    const list = rows.get(r) ?? [];
    list.push(n.id);
    rows.set(r, list);
  }

  const positions = new Map<string, { x: number; y: number }>();
  for (const [row, ids] of rows.entries()) {
    const y = row === 0 ? 24 : 96 + (row - 1) * 136;
    const totalWidth = (ids.length - 1) * 280;
    ids.forEach((id, idx) => {
      const baseX = id === "__start__" || id === "__end__" ? 88 : 0;
      const x = baseX + idx * 300 - totalWidth / 2;
      positions.set(id, { x, y });
    });
  }
  return { positions, ranks: rank };
}

interface BlueprintCanvasProps {
  graph: BlueprintGraphPayload;
  taskDetail: TaskDetailResponse | null;
  selectedStageId: string | null;
  onSelectStage: (stageId: string) => void;
}

export function BlueprintCanvas({
  graph,
  taskDetail,
  selectedStageId,
  onSelectStage,
}: BlueprintCanvasProps) {
  const { nodes, edges } = useMemo(() => {
    const { positions, ranks } = computeVerticalLayout(graph);
    const runs = taskDetail?.runs ?? [];
    const openGates = (taskDetail?.gates ?? []).filter((g) => g.status === "open");
    const activeStage =
      taskDetail?.task.scopeStack[taskDetail.task.scopeStack.length - 1]?.currentStage;

    const flowNodes: Node<StageNodeData>[] = graph.nodes.map((gNode) => {
      const stageRuns = runs.filter((r) => r.stageName === gNode.id);
      const openGate = openGates.find((g) => g.stageName === gNode.id);

      let state: StageRuntimeState = "idle";
      if (openGate) {
        state = "waiting_on_gate";
      } else if (stageRuns.some((r) => r.status === "running")) {
        state = "running";
      } else if (stageRuns.some((r) => r.status === "failed")) {
        state = "failed";
      } else if (stageRuns.some((r) => r.status === "succeeded")) {
        state = "succeeded";
      } else if (taskDetail?.task.status === "running" && activeStage === gNode.id) {
        state = "running";
      }

      const isTerminal = gNode.kind === "start" || gNode.kind === "end";
      return {
        id: gNode.id,
        type: "stage",
        position: positions.get(gNode.id) ?? { x: 0, y: 0 },
        initialWidth: isTerminal ? 104 : 268,
        initialHeight: isTerminal ? 34 : gNode.gates.length > 0 ? 92 : 54,
        data: {
          graphNode: gNode,
          state,
          runCount: stageRuns.length,
          selected: selectedStageId === gNode.id,
          openGateName: openGate?.gateName,
        },
      };
    });

    const traversed = new Set<string>();
    for (const ev of taskDetail?.events ?? []) {
      if (ev.event.kind === "stage_transition") {
        const from = String(ev.event.fromStage ?? "__start__");
        const to = ev.event.toStage === "end" ? "__end__" : String(ev.event.toStage ?? "");
        traversed.add(`${from}->${to}`);
      }
    }

    const flowEdges: Edge[] = graph.edges.map((e) => {
      const isSelfLoop = e.source === e.target;
      const rankDiff = (ranks.get(e.target) ?? 0) - (ranks.get(e.source) ?? 0);
      const isSkipEdge = !isSelfLoop && rankDiff > 1;
      const isTraversed = traversed.has(`${e.source}->${e.target}`);
      const shortLabel = isSkipEdge ? undefined : summarizeEdgeCondition(e);

      return {
        id: e.id,
        source: e.source,
        target: e.target,
        ...(isSelfLoop || isSkipEdge ? { sourceHandle: "side-out", targetHandle: "side-in" } : {}),
        type: isSelfLoop ? "selfLoop" : isSkipEdge ? "smoothstep" : "straight",
        animated:
          isTraversed ||
          (taskDetail?.task.status === "waiting_on_gate" && e.source === activeStage),
        label: shortLabel,
        labelStyle: {
          fill: isTraversed ? "#a7f3d0" : isSelfLoop ? "#fcd34d" : "#a1a1aa",
          fontSize: 10,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        },
        labelBgStyle: {
          fill: "#09090b",
          fillOpacity: 0.92,
        },
        labelBgPadding: [6, 2],
        labelBgBorderRadius: 6,
        style: {
          stroke: isTraversed
            ? "#34d399"
            : isSelfLoop
              ? "#f59e0b"
              : isSkipEdge
                ? "#3f3f46"
                : "#52525b",
          strokeWidth: isTraversed ? 2.2 : isSkipEdge ? 1.2 : 1.6,
          strokeDasharray: e.conditional && !isTraversed ? "4 4" : undefined,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isTraversed ? "#34d399" : isSelfLoop ? "#f59e0b" : "#52525b",
        },
      };
    });

    return { nodes: flowNodes, edges: flowEdges };
  }, [graph, taskDetail, selectedStageId]);

  return (
    <div className="relative h-full w-full bg-zinc-950">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.2, minZoom: 0.58, maxZoom: 1.0 }}
        onNodeClick={(_event, node) => {
          if (node.id !== "__start__" && node.id !== "__end__") {
            onSelectStage(node.id);
          }
        }}
        proOptions={{ hideAttribution: true }}
        colorMode="dark"
      >
        <Background color="#27272a" gap={22} size={1} />
        <Controls
          showInteractive={false}
          className="!border-zinc-800 !bg-zinc-900 !text-zinc-200 [&>button]:!border-zinc-800 [&>button]:!bg-zinc-900 [&>button:hover]:!bg-zinc-800"
        />
      </ReactFlow>

      <div className="pointer-events-none absolute right-3 bottom-3 flex items-center gap-3 rounded-lg border border-zinc-800/90 bg-zinc-950/85 px-3 py-1.5 text-[11px] text-zinc-400 backdrop-blur">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
          Completed
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-amber-400" />
          Human Gate
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-sky-400" />
          Active
        </span>
      </div>
    </div>
  );
}
