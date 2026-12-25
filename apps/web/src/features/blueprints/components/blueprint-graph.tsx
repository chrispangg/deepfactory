"use client";

import {
  Background,
  Controls,
  type Node,
  type NodeProps,
  ReactFlow,
  type ReactFlowInstance,
  ViewportPortal,
} from "@xyflow/react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState } from "react";
import { StageIcon } from "@/components/stage-track";
import { getAgentModel, getAgentName, summarizeAgents } from "@/lib/agents";
import {
  describeGroupState,
  describeStep,
  getAllSteps,
  getCurrentSteps,
  type StageState,
  type StageStep,
} from "@/lib/stages";
import { cn } from "@/lib/utils";
import type { BlueprintGraphPayload, RunRecord } from "@/types/api";
import {
  GROUP_HEADER,
  type GraphLayout,
  layoutBlueprint,
  type PlacedLink,
  type PlacedStage,
  toPath,
} from "../utils/graph-layout";

const EDGE_PADDING = 24;
/** Smaller than this, names are hard to read, so show part of the graph instead. */
const MIN_FIT_ZOOM = 0.8;

const DARK_LINKS = {
  used: { color: "#4ade80", dash: undefined },
  next: { color: "#454545", dash: undefined },
  sentBack: { color: "#ff4b2b", dash: undefined },
  sendBack: { color: "#757575", dash: "3 4" },
} as const;

const LIGHT_LINKS = {
  used: { color: "#15803d", dash: undefined },
  next: { color: "#a3a3a3", dash: undefined },
  sentBack: { color: "#c93014", dash: undefined },
  sendBack: { color: "#737373", dash: "3 4" },
} as const;

type LinkStyle = keyof typeof DARK_LINKS;

function getLinkStyle({ isSendBack, isUsed }: PlacedLink): LinkStyle {
  if (isSendBack) return isUsed ? "sentBack" : "sendBack";
  return isUsed ? "used" : "next";
}

const CURRENT_BORDERS: Partial<Record<StageState, string>> = {
  failed: "border-status-fail",
  stalled: "border-status-warn",
  approval: "border-signal",
  working: "border-foreground",
  stopping: "border-muted-foreground",
  queued: "border-muted-foreground",
  stopped: "border-muted-foreground",
};

interface StageNodeData extends Record<string, unknown> {
  stage: PlacedStage;
  /** Missing when no task is shown. */
  step?: StageStep;
  /** Such as "2nd time, Codex". */
  note: string;
  /** Missing where choosing a stage goes somewhere else. */
  isSelected?: boolean;
  onSelect?: () => void;
}

/** What sets a stage apart: how it went, and its agent or model when the others differ. */
function getNotes(steps: StageStep[], runs: RunRecord[]): Map<string, string> {
  const differsBy = summarizeAgents(runs)?.differsBy;
  const runById = new Map(runs.map((run) => [run.id, run]));
  return new Map(
    steps.flatMap((step) => {
      if (step.children) return [];
      const latest = step.runId ? runById.get(step.runId) : undefined;
      const run = latest?.inputs?.hasNoAgent ? undefined : latest;
      const note = [
        describeStep(step) || (step.visits > 1 ? `ran ${step.visits} times` : ""),
        run && differsBy === "agent" ? getAgentName(run.harnessType) : "",
        run && differsBy === "model" ? (getAgentModel(run) ?? "Model not known") : "",
      ]
        .filter(Boolean)
        .join(", ");
      return note ? [[step.name, note] as const] : [];
    }),
  );
}

function StageNode({ data }: NodeProps<Node<StageNodeData>>) {
  const { stage, step, note, isSelected, onSelect } = data;
  const title = note ? `${stage.label}: ${note}` : stage.label;
  const groupState = step && describeGroupState(step);
  const border = step && CURRENT_BORDERS[step.state];
  const isDim = step?.state === "todo" || step?.state === "skipped";
  const content = (
    <>
      {step && <StageIcon state={step.state} />}
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate", stage.isGroup && "font-semibold")}>{stage.label}</span>
        {note && <span className="block truncate text-[11px] text-muted-foreground">{note}</span>}
      </span>
      {groupState && <span className="sr-only">{groupState}</span>}
      {step?.state === "done" && <span className="sr-only">done</span>}
      {step?.state === "todo" && <span className="sr-only">still to come</span>}
    </>
  );
  const rowClass = cn(
    "flex w-full items-center gap-2 px-3 text-left font-mono text-xs",
    isDim ? "text-muted-foreground" : "text-foreground",
  );
  const rowStyle = { height: stage.isGroup ? GROUP_HEADER - 2 : stage.height - 2 };
  return (
    <div
      aria-current={border && (!stage.isGroup || groupState) ? "step" : undefined}
      className={cn(
        "size-full rounded-[2px] border",
        stage.isGroup ? "bg-muted/50" : "bg-card",
        step?.state === "approval" && "bg-signal-surface",
        border ?? "border-border",
        isSelected && "ring-2 ring-signal",
      )}
    >
      {onSelect ? (
        <button
          type="button"
          title={title}
          aria-pressed={isSelected}
          onClick={onSelect}
          style={rowStyle}
          className={cn(
            rowClass,
            "nopan pointer-events-auto cursor-pointer rounded-[2px] outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-signal",
          )}
        >
          {content}
        </button>
      ) : (
        <div title={title} style={rowStyle} className={rowClass}>
          {content}
        </div>
      )}
    </div>
  );
}

const nodeTypes = { stage: StageNode };

function Links({
  layout,
  palette,
}: {
  layout: GraphLayout;
  palette: typeof DARK_LINKS | typeof LIGHT_LINKS;
}) {
  // Lines a run has followed go on top of the ones it hasn't.
  const links = [...layout.links].sort((a, b) => Number(a.isUsed) - Number(b.isUsed));
  return (
    <ViewportPortal>
      <svg
        aria-hidden
        width={layout.width}
        height={layout.height}
        className="pointer-events-none absolute top-0 left-0 overflow-visible"
      >
        <defs>
          {Object.entries(palette).map(([style, { color }]) => (
            <marker
              key={style}
              id={`blueprint-${style}`}
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="7"
              markerHeight="7"
              markerUnits="userSpaceOnUse"
              orient="auto"
            >
              <path d="M0 0.5L8 4L0 7.5z" fill={color} />
            </marker>
          ))}
        </defs>
        {links.map((link) => {
          const style = getLinkStyle(link);
          return (
            <path
              key={link.id}
              data-link={link.id}
              data-style={style}
              d={toPath(link.points)}
              fill="none"
              stroke={palette[style].color}
              strokeWidth={1.5}
              strokeDasharray={palette[style].dash}
              markerEnd={`url(#blueprint-${style})`}
            />
          );
        })}
      </svg>
    </ViewportPortal>
  );
}

function LegendLine({
  style,
  palette,
  children,
}: {
  style: LinkStyle;
  palette: typeof DARK_LINKS | typeof LIGHT_LINKS;
  children: string;
}) {
  const { color, dash } = palette[style];
  return (
    <span className="flex items-center gap-1.5 font-mono">
      <svg aria-hidden width="20" height="2">
        <line x2="20" y1="1" y2="1" stroke={color} strokeWidth="2" strokeDasharray={dash} />
      </svg>
      {children}
    </span>
  );
}

/** Shows everything when it stays readable, or else the part around `focus` at full size. */
function getViewport(
  layout: GraphLayout,
  pane: { width: number; height: number },
  focus: PlacedStage | undefined,
) {
  const room = { width: pane.width - EDGE_PADDING * 2, height: pane.height - EDGE_PADDING * 2 };
  const fit = Math.min(1, room.width / layout.width, room.height / layout.height);
  const zoom = fit >= MIN_FIT_ZOOM ? fit : 1;
  const place = (size: number, available: number, center: number) => {
    const spare = available - size * zoom;
    if (spare >= EDGE_PADDING * 2) return spare / 2;
    return Math.min(EDGE_PADDING, Math.max(spare - EDGE_PADDING, available / 2 - center * zoom));
  };
  const center = focus
    ? { x: focus.x + focus.width / 2, y: focus.y + focus.height / 2 }
    : { x: 0, y: 0 };
  return {
    zoom,
    x: place(layout.width, pane.width, center.x),
    // A short graph starts at the top, where the reading starts.
    y: Math.min(EDGE_PADDING, place(layout.height, pane.height, center.y)),
  };
}

/** A Blueprint's stages, groups and send-backs, and how far one task has got. */
export function BlueprintGraph({
  graph,
  steps,
  visits,
  selectedStage,
  canSelect = () => true,
  onSelect,
}: {
  graph: BlueprintGraphPayload;
  /** Where the task is. Leave out to show only the Blueprint. */
  steps?: StageStep[];
  /** What the task ran, oldest first. */
  visits?: RunRecord[];
  selectedStage?: string | null;
  canSelect?: (stage: PlacedStage) => boolean;
  onSelect: (stageName: string) => void;
}) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const isLight = mounted && resolvedTheme === "light";
  const palette = isLight ? LIGHT_LINKS : DARK_LINKS;

  const paneRef = useRef<HTMLDivElement>(null);
  const stepByName = useMemo(
    () => new Map(getAllSteps(steps ?? []).map((step) => [step.name, step])),
    [steps],
  );
  const notes = useMemo(
    () => getNotes([...stepByName.values()], visits ?? []),
    [stepByName, visits],
  );
  const layout = useMemo(
    () => layoutBlueprint({ graph, visits, notedStages: new Set(notes.keys()) }),
    [graph, visits, notes],
  );

  const nodes = layout.stages.map(
    (stage): Node<StageNodeData> => ({
      id: stage.id,
      type: "stage",
      position: { x: stage.x, y: stage.y },
      width: stage.width,
      height: stage.height,
      zIndex: stage.isGroup ? 0 : 1,
      data: {
        stage,
        step: stepByName.get(stage.id),
        note: notes.get(stage.id) ?? "",
        isSelected: selectedStage === undefined ? undefined : selectedStage === stage.id,
        onSelect: canSelect(stage) ? () => onSelect(stage.id) : undefined,
      },
    }),
  );

  const showCurrent = (flow: ReactFlowInstance<Node<StageNodeData>>) => {
    const pane = paneRef.current?.getBoundingClientRect();
    if (!pane) return;
    const current = getCurrentSteps(steps ?? [])[0]?.name ?? selectedStage ?? undefined;
    const focus = layout.stages.find((stage) => stage.id === current);
    void flow.setViewport(getViewport(layout, pane, focus));
  };

  const styles = new Set(layout.links.map(getLinkStyle));
  return (
    <div
      ref={paneRef}
      role="group"
      aria-label="Blueprint graph"
      className="relative size-full bg-background"
    >
      <ReactFlow
        nodes={nodes}
        edges={[]}
        nodeTypes={nodeTypes}
        onInit={showCurrent}
        minZoom={0.2}
        maxZoom={1.5}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        elementsSelectable={false}
        panOnScroll
        proOptions={{ hideAttribution: true }}
        colorMode={isLight ? "light" : "dark"}
      >
        <Background color={isLight ? "#d4d4d4" : "#262626"} gap={22} size={1} />
        <Controls
          showInteractive={false}
          fitViewOptions={{ padding: 0.05, maxZoom: 1 }}
          className="!rounded-[2px] !border !border-border !bg-card !text-foreground !shadow-none [&>button]:!border-border [&>button]:!bg-card [&>button]:!text-foreground [&>button:hover]:!bg-muted"
        />
        <Links layout={layout} palette={palette} />
      </ReactFlow>
      {(styles.has("sentBack") || styles.has("sendBack")) && (
        <div className="pointer-events-none absolute right-3 bottom-3 flex items-center gap-4 rounded-[2px] border border-border bg-card/95 px-3 py-1.5 text-xs text-muted-foreground">
          {styles.has("sentBack") && (
            <LegendLine style="sentBack" palette={palette}>
              Was sent back
            </LegendLine>
          )}
          {styles.has("sendBack") && (
            <LegendLine style="sendBack" palette={palette}>
              Can be sent back
            </LegendLine>
          )}
        </div>
      )}
    </div>
  );
}
