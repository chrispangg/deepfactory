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
import { CircleAlert, CircleCheck, CircleDashed, CircleX, Loader2 } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  layoutPlanGraph,
  planGraphPath,
  type PlanGraphEdgeSpec,
  type PlanGraphLayout,
  type PlanGraphLinkStyle,
  type PlanGraphNodeSpec,
  type PlanGraphPhaseSpec,
  type PlacedPlanGroup,
  type PlacedPlanNode,
} from "@/lib/plan-graph-layout";
import { cn } from "@/lib/utils";

const EDGE_PADDING = 20;
const MIN_FIT_ZOOM = 0.25;

const DARK_LINKS: Record<PlanGraphLinkStyle, { color: string; dash?: string }> = {
  planned: { color: "#525252", dash: "4 4" },
  used: { color: "#4ade80", dash: undefined },
  loop: { color: "#fbbf24", dash: "5 4" },
  revise: { color: "#ff4b2b", dash: "5 4" },
};

const LIGHT_LINKS: Record<PlanGraphLinkStyle, { color: string; dash?: string }> = {
  planned: { color: "#a3a3a3", dash: "4 4" },
  used: { color: "#15803d", dash: undefined },
  loop: { color: "#b45309", dash: "5 4" },
  revise: { color: "#c93014", dash: "5 4" },
};

const STATUS_BORDERS: Record<string, string> = {
  approval: "border-status-warn",
  running: "border-foreground",
  succeeded: "border-status-ok/60",
  failed: "border-status-fail",
  cancelled: "border-muted-foreground",
  pending: "border-border",
  idle: "border-border",
};

function StatusIcon({ status }: { status?: string }) {
  const className = "size-3.5 shrink-0";
  switch (status) {
    case "approval":
      return <CircleAlert className={cn(className, "text-status-warn")} aria-hidden />;
    case "succeeded":
      return <CircleCheck className={cn(className, "text-status-ok")} aria-hidden />;
    case "failed":
      return <CircleX className={cn(className, "text-status-fail")} aria-hidden />;
    case "running":
      return <Loader2 className={cn(className, "text-signal-text motion-safe:animate-spin")} aria-hidden />;
    case "cancelled":
      return <CircleX className={cn(className, "text-muted-foreground")} aria-hidden />;
    default:
      return <CircleDashed className={cn(className, "text-muted-foreground")} aria-hidden />;
  }
}

interface PlanFlowData extends Record<string, unknown> {
  node?: PlacedPlanNode;
  group?: PlacedPlanGroup;
}

function PlanNode({ data }: NodeProps<Node<PlanFlowData>>) {
  const node = data.node!;
  const hasButton = Boolean(node.onClick);
  const isDim = node.status === "pending" || node.status === "idle" || node.status === "cancelled";
  const title = [node.label, node.sublabel, node.note].filter(Boolean).join(" · ");
  const content = (
    <>
      <StatusIcon status={node.status} />
      <span className="min-w-0 flex-1 text-left">
        <span className={cn("block truncate text-xs font-medium", isDim && "text-muted-foreground")}>
          {node.label}
        </span>
        {(node.sublabel || node.note) && (
          <span className="block truncate font-mono text-[10px] leading-4 text-muted-foreground">
            {[node.sublabel, node.note].filter(Boolean).join(" · ")}
          </span>
        )}
      </span>
      {node.kind && node.kind !== "agent" && node.kind !== "root" && (
        <span className="shrink-0 rounded border border-border px-1 font-mono text-[9px] leading-4 text-muted-foreground uppercase">
          {node.kind}
        </span>
      )}
    </>
  );
  const className = cn(
    "flex size-full min-w-0 items-center gap-2 rounded-md border bg-card px-2.5 font-mono",
    hasButton && "cursor-pointer text-left outline-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-signal",
    STATUS_BORDERS[node.status ?? "idle"] ?? "border-border",
    node.kind === "root" && "bg-muted/40",
    node.status === "running" && "bg-secondary",
    node.selected && "ring-2 ring-signal",
  );
  if (hasButton) {
    return (
      <div
        data-testid={node.testId}
        data-status={node.status ?? "idle"}
        data-node-id={node.id}
        className="size-full"
      >
        <button
          type="button"
          title={title}
          aria-label={node.ariaLabel ?? title}
          aria-pressed={Boolean(node.selected)}
          onClick={node.onClick}
          className={cn(className, "nopan pointer-events-auto")}
        >
          {content}
        </button>
      </div>
    );
  }
  return (
    <div
      data-testid={node.testId}
      data-status={node.status ?? "idle"}
      data-node-id={node.id}
      title={title}
      className={className}
    >
      {content}
    </div>
  );
}

function PlanGroupNode({ data }: NodeProps<Node<PlanFlowData>>) {
  const group = data.group!;
  return (
    <div
      aria-hidden
      className="size-full rounded-md border border-border bg-muted/40"
      style={{ pointerEvents: "none" }}
    >
      {group.title && (
        <div className="truncate px-2.5 pt-2 font-mono text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
          {group.title}
        </div>
      )}
    </div>
  );
}

const nodeTypes = { plan: PlanNode, planGroup: PlanGroupNode };

function Links({
  layout,
  palette,
}: {
  layout: PlanGraphLayout;
  palette: typeof DARK_LINKS | typeof LIGHT_LINKS;
}) {
  const links = [...layout.links].sort(
    (a, b) => Number(a.style !== "planned") - Number(b.style !== "planned"),
  );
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
              id={`plan-graph-${style}`}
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
          const style = link.style;
          const points = link.points;
          const middle = points[Math.min(points.length - 1, Math.floor(points.length / 2))] ?? points[0];
          return (
            <g key={link.id} data-link={link.id} data-style={style}>
              <path
                d={planGraphPath(points)}
                fill="none"
                stroke={palette[style].color}
                strokeWidth={1.5}
                strokeDasharray={palette[style].dash}
                markerEnd={`url(#plan-graph-${style})`}
              />
              {link.label && middle && (
                <text
                  x={middle.x}
                  y={middle.y - 5}
                  textAnchor="middle"
                  fontSize={9}
                  fontFamily="var(--font-ibm-plex-mono, monospace)"
                  fill={palette[style].color}
                >
                  {link.label}
                </text>
              )}
            </g>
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
  style: PlanGraphLinkStyle;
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

function getViewport(
  layout: PlanGraphLayout,
  pane: { width: number; height: number },
  focus: PlacedPlanNode | undefined,
) {
  const room = { width: pane.width - EDGE_PADDING * 2, height: pane.height - EDGE_PADDING * 2 };
  const fit = Math.min(1, room.width / Math.max(1, layout.width), room.height / Math.max(1, layout.height));
  const zoom = fit >= MIN_FIT_ZOOM ? fit : 0.85;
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
    y: place(layout.height, pane.height, center.y),
  };
}

export interface PlanGraphLegendEntry {
  style: PlanGraphLinkStyle;
  label: string;
}

/** Shared React Flow plan graph: phase columns, parallel lanes, status nodes and styled links. */
export function PlanGraph({
  ariaLabel,
  nodes,
  edges,
  phases,
  selectedId,
  focusId,
  legend,
  className,
}: {
  ariaLabel: string;
  nodes: PlanGraphNodeSpec[];
  edges: PlanGraphEdgeSpec[];
  phases?: PlanGraphPhaseSpec[];
  selectedId?: string | null;
  focusId?: string | null;
  legend?: PlanGraphLegendEntry[];
  className?: string;
}) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const isLight = mounted && resolvedTheme === "light";
  const palette = isLight ? LIGHT_LINKS : DARK_LINKS;
  const paneRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(
    () => layoutPlanGraph({ nodes, edges, phases }),
    [nodes, edges, phases],
  );
  const flowNodes = useMemo(() => {
    const groups: Node<PlanFlowData>[] = layout.groups.map((group) => ({
      id: group.id,
      type: "planGroup",
      position: { x: group.x, y: group.y },
      width: group.width,
      height: group.height,
      zIndex: 0,
      draggable: false,
      selectable: false,
      data: { group },
    }));
    const regular: Node<PlanFlowData>[] = layout.nodes.map((node) => ({
      id: node.id,
      type: "plan",
      position: { x: node.x, y: node.y },
      width: node.width,
      height: node.height,
      zIndex: 1,
      draggable: false,
      selectable: false,
      data: { node: { ...node, selected: selectedId === node.id } },
    }));
    return [...groups, ...regular];
  }, [layout, selectedId]);

  const showFocus = (flow: ReactFlowInstance<Node<PlanFlowData>>) => {
    const pane = paneRef.current?.getBoundingClientRect();
    if (!pane) return;
    const focus =
      layout.nodes.find((node) => node.id === (focusId ?? selectedId)) ??
      layout.nodes.find((node) => node.status === "running") ??
      layout.nodes[0];
    void flow.setViewport(getViewport(layout, pane, focus));
  };

  const styles = new Set(layout.links.map((link) => link.style));
  const visibleLegend = (legend ?? []).filter(
    (entry) => styles.has(entry.style) || entry.style === "planned",
  );

  return (
    <div
      ref={paneRef}
      role="group"
      aria-label={ariaLabel}
      className={cn("relative size-full min-w-0 bg-background", className)}
    >
      <ReactFlow
        nodes={flowNodes}
        edges={[]}
        nodeTypes={nodeTypes}
        onInit={showFocus}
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
          className="!rounded-md !border !border-border !bg-card !text-foreground !shadow-none [&>button]:!border-border [&>button]:!bg-card [&>button]:!text-foreground [&>button:hover]:!bg-muted"
        />
        <Links layout={layout} palette={palette} />
      </ReactFlow>
      {visibleLegend.length > 0 && (
        <div className="pointer-events-none absolute right-2 bottom-2 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-3 gap-y-0.5 rounded-md border border-border bg-card/95 px-2.5 py-1 text-[10px] text-muted-foreground sm:right-3 sm:bottom-3 sm:px-3 sm:py-1.5 sm:text-xs">
          {visibleLegend.map((entry) => (
            <LegendLine key={entry.style} style={entry.style} palette={palette}>
              {entry.label}
            </LegendLine>
          ))}
        </div>
      )}
    </div>
  );
}
