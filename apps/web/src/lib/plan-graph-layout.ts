/**
 * Layered, phase-column graph layout shared by Control Plane plan graphs. Nodes in the same
 * phase/rank are stacked in parallel lanes; edges route in the gaps and loop around the side/bottom.
 * Display-only: coordinates and paths never affect runtime behavior.
 */

export type PlanGraphStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled" | "idle" | "approval";
export type PlanGraphLinkStyle = "planned" | "used" | "loop" | "revise";
export type PlanGraphEdgeKind = "next" | "branch" | "loop" | "revise";

export interface PlanGraphNodeSpec {
  id: string;
  label: string;
  sublabel?: string;
  note?: string;
  phase?: string;
  kind?: string;
  status?: PlanGraphStatus;
  selected?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  testId?: string;
  width?: number;
  height?: number;
}

export interface PlanGraphEdgeSpec {
  id: string;
  source: string;
  target: string;
  kind?: PlanGraphEdgeKind;
  style?: PlanGraphLinkStyle;
  label?: string;
}

export interface PlanGraphPhaseSpec {
  id: string;
  title: string;
}

export interface Point {
  x: number;
  y: number;
}

export interface PlacedPlanNode {
  id: string;
  label: string;
  sublabel?: string;
  note?: string;
  phase?: string;
  kind?: string;
  status?: PlanGraphStatus;
  selected?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  testId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedPlanGroup {
  id: string;
  title?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedPlanLink {
  id: string;
  source: string;
  target: string;
  kind: PlanGraphEdgeKind;
  style: PlanGraphLinkStyle;
  label?: string;
  points: Point[];
}

export interface PlanGraphLayout {
  width: number;
  height: number;
  nodes: PlacedPlanNode[];
  groups: PlacedPlanGroup[];
  links: PlacedPlanLink[];
}

const DEFAULT_NODE_WIDTH = 224;
const DEFAULT_NODE_HEIGHT = 52;
const GROUP_HEADER = 30;
const GROUP_PADDING = 10;
const GAP_DOWN = 12;
const GAP_ACROSS = 44;
const LANE = 8;

interface Column {
  id: string;
  title?: string;
  nodeIds: string[];
}

/** Longest path ranks ignoring loop/revise edges and safely tolerating cycles. */
function computeRanks(nodes: PlanGraphNodeSpec[], edges: PlanGraphEdgeSpec[]): Map<string, number> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const incoming = new Map<string, PlanGraphEdgeSpec[]>();
  for (const edge of edges) {
    if (edge.kind === "loop" || edge.kind === "revise") continue;
    if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge]);
  }
  const visit = (id: string): number => {
    const known = rank.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let value = 0;
    for (const edge of incoming.get(id) ?? []) {
      value = Math.max(value, visit(edge.source) + 1);
    }
    visiting.delete(id);
    rank.set(id, value);
    return value;
  };
  for (const node of nodes) visit(node.id);
  return rank;
}

function buildColumns(
  nodes: PlanGraphNodeSpec[],
  edges: PlanGraphEdgeSpec[],
  phases: PlanGraphPhaseSpec[] | undefined,
): Column[] {
  const ranks = computeRanks(nodes, edges);
  const declared: PlanGraphPhaseSpec[] = [];
  const seen = new Set<string>();
  for (const phase of phases ?? []) {
    if (phase.id && !seen.has(phase.id)) {
      seen.add(phase.id);
      declared.push(phase);
    }
  }
  for (const node of nodes) {
    if (node.phase && !seen.has(node.phase)) {
      seen.add(node.phase);
      declared.push({ id: node.phase, title: node.phase });
    }
  }
  const useRanks = declared.length === 0;
  if (useRanks) {
    const maxRank = Math.max(0, ...[...ranks.values()]);
    const columns: Column[] = [];
    for (let index = 0; index <= maxRank; index += 1) {
      columns.push({ id: `rank-${index}`, nodeIds: [] });
    }
    for (const node of nodes) {
      columns[ranks.get(node.id) ?? 0]!.nodeIds.push(node.id);
    }
    return columns.filter((column) => column.nodeIds.length > 0);
  }
  const columns: Column[] = declared.map((phase) => ({
    id: phase.id,
    title: phase.title,
    nodeIds: [],
  }));
  const unphasedByRank = new Map<number, string[]>();
  for (const node of nodes) {
    const column = node.phase ? columns.find((entry) => entry.id === node.phase) : undefined;
    if (column) {
      column.nodeIds.push(node.id);
      continue;
    }
    const rank = ranks.get(node.id) ?? 0;
    unphasedByRank.set(rank, [...(unphasedByRank.get(rank) ?? []), node.id]);
  }
  // Unphased nodes (such as the synthetic Default root or appended live steps) lead the graph.
  const unphasedColumns: Column[] = [...unphasedByRank.keys()]
    .sort((a, b) => a - b)
    .map((rank) => ({ id: `rank-${rank}`, nodeIds: unphasedByRank.get(rank)! }));
  return [...unphasedColumns, ...columns.filter((column) => column.nodeIds.length > 0 || column.title !== undefined)];
}

/** Lays out a graph as left-to-right phase/rank columns with parallel lanes stacked inside each. */
export function layoutPlanGraph(input: {
  nodes: PlanGraphNodeSpec[];
  edges: PlanGraphEdgeSpec[];
  phases?: PlanGraphPhaseSpec[];
}): PlanGraphLayout {
  const { nodes, edges, phases } = input;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const columns = buildColumns(nodes, edges, phases);
  const columnOf = new Map<string, number>();
  const rowOf = new Map<string, number>();
  const placed = new Map<string, PlacedPlanNode>();
  const groups: PlacedPlanGroup[] = [];
  let x = 0;
  let maxHeight = 0;

  columns.forEach((column, columnIndex) => {
    const specs = column.nodeIds
      .map((id) => byId.get(id))
      .filter((node): node is PlanGraphNodeSpec => node !== undefined);
    if (specs.length === 0) return;
    const nodeWidth = Math.max(DEFAULT_NODE_WIDTH, ...specs.map((node) => node.width ?? 0));
    const hasHeader = Boolean(column.title);
    const nodesHeight =
      specs.reduce((total, node) => total + (node.height ?? DEFAULT_NODE_HEIGHT), 0) +
      (specs.length - 1) * GAP_DOWN;
    const width = nodeWidth + GROUP_PADDING * 2;
    const height = (hasHeader ? GROUP_HEADER : 0) + nodesHeight + GROUP_PADDING * 2;
    groups.push({
      id: `group:${column.id}`,
      ...(column.title ? { title: column.title } : {}),
      x,
      y: 0,
      width,
      height,
    });
    let y = (hasHeader ? GROUP_HEADER : 0) + GROUP_PADDING;
    specs.forEach((node, rowIndex) => {
      const nodeHeight = node.height ?? DEFAULT_NODE_HEIGHT;
      placed.set(node.id, {
        ...node,
        phase: node.phase ?? column.id,
        x: x + GROUP_PADDING,
        y,
        width: nodeWidth,
        height: nodeHeight,
      });
      columnOf.set(node.id, columnIndex);
      rowOf.set(node.id, rowIndex);
      y += nodeHeight + GAP_DOWN;
    });
    maxHeight = Math.max(maxHeight, height);
    x += width + GAP_ACROSS;
  });

  const baseWidth = Math.max(0, x - GAP_ACROSS);
  const links: PlacedPlanLink[] = [];
  let backLane = 0;
  let sideLane = 0;
  let crossLane = 0;
  for (const edge of edges) {
    const source = placed.get(edge.source);
    const target = placed.get(edge.target);
    if (!source || !target) continue;
    const sourceColumn = columnOf.get(edge.source)!;
    const targetColumn = columnOf.get(edge.target)!;
    const kind = edge.kind ?? "next";
    const style: PlanGraphLinkStyle =
      edge.style ?? (kind === "loop" ? "loop" : kind === "revise" ? "revise" : "planned");
    const sx = source.x + source.width;
    const sy = source.y + source.height / 2;
    const tx = target.x;
    const ty = target.y + target.height / 2;
    let points: Point[];
    if (targetColumn > sourceColumn) {
      const lane = crossLane++ % 4;
      const midX = (sx + tx) / 2 + (lane - 1.5) * LANE;
      points = [
        { x: sx, y: sy },
        { x: midX, y: sy },
        { x: midX, y: ty },
        { x: tx, y: ty },
      ];
    } else if (targetColumn === sourceColumn) {
      const sourceRow = rowOf.get(edge.source)!;
      const targetRow = rowOf.get(edge.target)!;
      if (kind === "loop" || kind === "revise" || targetRow <= sourceRow) {
        const lane = sideLane++ % 4;
        const group = groups[sourceColumn];
        const sideX = (group ? group.x + group.width : sx) + 18 + lane * LANE;
        const s = { x: sx, y: sy };
        const t = { x: target.x + target.width, y: ty };
        points = [
          s,
          { x: sideX, y: s.y },
          { x: sideX, y: t.y },
          t,
        ];
      } else {
        const fromY = source.y + source.height;
        const toY = target.y;
        const offset = (targetRow % 2 === 0 ? 1 : -1) * 10;
        points = [
          { x: source.x + source.width / 2, y: fromY },
          { x: source.x + source.width / 2 + offset, y: (fromY + toY) / 2 },
          { x: target.x + target.width / 2 + offset, y: (fromY + toY) / 2 },
          { x: target.x + target.width / 2, y: toY },
        ];
      }
    } else {
      const lane = backLane++ % 4;
      const bottomY = maxHeight + 22 + lane * (LANE + 2);
      points = [
        { x: source.x + source.width / 2, y: source.y + source.height },
        { x: source.x + source.width / 2, y: bottomY },
        { x: target.x + target.width / 2, y: bottomY },
        { x: target.x + target.width / 2, y: target.y + target.height },
      ];
    }
    links.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      kind,
      style,
      ...(edge.label ? { label: edge.label } : {}),
      points,
    });
  }

  const placedNodes = nodes
    .map((node) => placed.get(node.id))
    .filter((node): node is PlacedPlanNode => node !== undefined);
  const maxX = Math.max(
    baseWidth,
    ...groups.map((group) => group.x + group.width),
    ...links.flatMap((link) => link.points.map((point) => point.x)),
  );
  const maxY = Math.max(
    maxHeight,
    ...groups.map((group) => group.y + group.height),
    ...links.flatMap((link) => link.points.map((point) => point.y)),
  );
  return {
    width: Math.ceil(maxX + 12),
    height: Math.ceil(maxY + 12),
    nodes: placedNodes,
    groups,
    links,
  };
}

/** An SVG path through the points, with rounded corners. */
export function planGraphPath(points: Point[], radius = 6): string {
  const corners = points.filter(
    (point, index) => index === 0 || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y,
  );
  if (corners.length === 0) return "";
  const toward = (from: Point, to: Point, distance: number): Point => {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const ratio = length === 0 ? 0 : Math.min(distance, length / 2) / length;
    return { x: from.x + (to.x - from.x) * ratio, y: from.y + (to.y - from.y) * ratio };
  };
  return corners
    .map((point, index) => {
      if (index === 0) return `M${point.x} ${point.y}`;
      const next = corners[index + 1];
      if (!next) return `L${point.x} ${point.y}`;
      const start = toward(point, corners[index - 1]!, radius);
      const end = toward(point, next, radius);
      return `L${start.x} ${start.y}Q${point.x} ${point.y} ${end.x} ${end.y}`;
    })
    .join("");
}
