import { getSendBacks, stageLabel } from "@/lib/stages";
import type { BlueprintGraphEdge, BlueprintGraphNode, BlueprintGraphPayload } from "@/types/api";

export interface PlacedStage {
  id: string;
  label: string;
  isGroup: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedLink {
  id: string;
  /** Corners of the line, from the stage it leaves to the one it reaches. */
  points: Point[];
  isSendBack: boolean;
  /** A run has gone this way. */
  isUsed: boolean;
}

export interface GraphLayout {
  width: number;
  height: number;
  /** Groups come before the stages inside them. */
  stages: PlacedStage[];
  links: PlacedLink[];
}

export interface Point {
  x: number;
  y: number;
}

/** A run of a stage, in the order a task made them. */
export interface StageVisit {
  stageName?: string;
  scopePath: string[];
  status: string;
}

const STAGE_WIDTH = 168;
const STAGE_HEIGHT = 36;
/** Room for a second line, such as "2nd time". */
const NOTED_STAGE_HEIGHT = 54;
export const GROUP_HEADER = 40;
const GROUP_PADDING = 12;
const GAP_DOWN = 22;
const GAP_ACROSS = 40;
const GAP_BESIDE = 16;
const LANE = 14;
/** Keeps a line that leaves a stage apart from one that arrives. */
const PORT_OFFSET = 6;
const SELF_LOOP_OFFSET = 14;
/** Without groups, more stages than this read better from top to bottom. */
const MAX_ACROSS = 6;

interface Link {
  source: string;
  target: string;
  isSendBack: boolean;
  isUsed: boolean;
}

interface Box {
  node: BlueprintGraphNode;
  width: number;
  height: number;
  inner?: GraphLayout;
}

function isDrawn(node: BlueprintGraphNode): boolean {
  return node.kind === "leaf" || node.kind === "scope";
}

/** The links a task has followed, from the order its stages ran. */
function getUsedLinks(edges: BlueprintGraphEdge[], visits: StageVisit[]): Set<string> {
  const used = new Set<string>();
  const stages = visits.filter((visit) => visit.stageName !== undefined);
  stages.slice(1).forEach((next, index) => {
    const previous = stages[index]!;
    // The same stage again after a failure is another try, not a send-back.
    if (previous.status === "failed" || previous.status === "cancelled") return;
    for (const { id, source, target } of edges) {
      if (source !== previous.stageName) continue;
      if (target === next.stageName || next.scopePath.includes(target)) used.add(id);
    }
  });
  return used;
}

/** Links between stages of the same group. One that leaves a group starts at the group's box. */
function getLinksByParent(graph: BlueprintGraphPayload, visits: StageVisit[]) {
  const nodes = new Map(graph.nodes.filter(isDrawn).map((node) => [node.id, node]));
  const sendBacks = getSendBacks(graph);
  const used = getUsedLinks(graph.edges, visits);
  const byParent = new Map<string | undefined, Map<string, Link>>();
  for (const edge of graph.edges) {
    const from = nodes.get(edge.source);
    const to = nodes.get(edge.target);
    if (!from || !to) continue;
    const source = [...from.scopePath, from.id][to.scopePath.length];
    // Into a group's own first stage, which its place at the top already shows.
    if (source === undefined) continue;
    const isSendBack = sendBacks.has(edge.id);
    const parent = to.scopePath.at(-1);
    const links = byParent.get(parent) ?? new Map<string, Link>();
    byParent.set(parent, links);
    const key = `${source}>${to.id}${isSendBack ? ":back" : ""}`;
    links.set(key, {
      source,
      target: to.id,
      isSendBack,
      isUsed: used.has(edge.id) || Boolean(links.get(key)?.isUsed),
    });
  }
  return byParent;
}

/** How many steps in each stage comes, by the longest way there. */
function getRanks(ids: string[], links: Link[]): Map<string, number> {
  const ranks = new Map<string, number>();
  const visit = (id: string): number => {
    const known = ranks.get(id);
    if (known !== undefined) return known;
    ranks.set(id, 0);
    const before = links.filter((link) => link.target === id && !link.isSendBack);
    const rank = Math.max(-1, ...before.map((link) => visit(link.source))) + 1;
    ranks.set(id, rank);
    return rank;
  };
  ids.forEach(visit);
  return ranks;
}

/** Gives lines that run beside each other a lane each, the shortest nearest the stages. */
function assignLanes(links: Link[], ranks: Map<string, number>) {
  const lanes: Array<Array<[start: number, end: number]>> = [];
  const laneOf = new Map<Link, number>();
  const spanOf = ({ source, target }: Link): [number, number] => {
    const ends = [ranks.get(source)!, ranks.get(target)!];
    return [Math.min(...ends), Math.max(...ends)];
  };
  const byLength = links
    .map((link) => ({ link, span: spanOf(link) }))
    .sort((a, b) => a.span[1] - a.span[0] - (b.span[1] - b.span[0]));
  for (const { link, span } of byLength) {
    let lane = lanes.findIndex((taken) =>
      taken.every(([start, end]) => span[1] < start || span[0] > end),
    );
    if (lane === -1) lane = lanes.push([]) - 1;
    lanes[lane]!.push(span);
    laneOf.set(link, lane);
  }
  return { laneOf, size: lanes.length * LANE };
}

/**
 * Places a Blueprint's stages. The top level runs from left to right and each group from top to
 * bottom, with stages that can come at the same point side by side. Send-backs don't affect where
 * a stage goes: they run along one side, and links that skip stages along the other.
 */
export function layoutBlueprint(input: {
  graph: BlueprintGraphPayload;
  /** What the task ran, oldest first. */
  visits?: StageVisit[];
  /** Stages that need room for a second line. */
  notedStages?: ReadonlySet<string>;
}): GraphLayout {
  const { graph, visits = [], notedStages } = input;
  const nodes = graph.nodes.filter(isDrawn);
  const linksByParent = getLinksByParent(graph, visits);

  const layoutLevel = (parent: string | undefined, isAcross: boolean): GraphLayout => {
    const boxes = new Map<string, Box>();
    for (const node of nodes) {
      if (node.scopePath.at(-1) !== parent) continue;
      if (node.kind === "scope") {
        const inner = layoutLevel(node.id, false);
        const width = Math.max(STAGE_WIDTH, inner.width) + GROUP_PADDING * 2;
        const height = GROUP_HEADER + inner.height + GROUP_PADDING;
        boxes.set(node.id, { node, width, height, inner });
      } else {
        const height = notedStages?.has(node.id) ? NOTED_STAGE_HEIGHT : STAGE_HEIGHT;
        boxes.set(node.id, { node, width: STAGE_WIDTH, height });
      }
    }

    const links = [...(linksByParent.get(parent)?.values() ?? [])];
    const ranks = getRanks([...boxes.keys()], links);
    const isNext = ({ source, target }: Link) => ranks.get(target)! - ranks.get(source)! === 1;
    const sendBacks = assignLanes(
      links.filter((link) => link.isSendBack),
      ranks,
    );
    const skips = assignLanes(
      links.filter((link) => !link.isSendBack && !isNext(link)),
      ranks,
    );

    const rows: Box[][] = [];
    for (const box of boxes.values()) (rows[ranks.get(box.node.id)!] ??= []).push(box);
    // "Along" follows the work, and "beside" is at right angles to it.
    const along = (box: Box) => (isAcross ? box.width : box.height);
    const beside = (box: Box) => (isAcross ? box.height : box.width);
    const rowSize = (row: Box[]) =>
      row.reduce((total, box) => total + beside(box), (row.length - 1) * GAP_BESIDE);
    const widest = Math.max(0, ...rows.map(rowSize));

    const places = new Map<string, { along: number; beside: number; box: Box }>();
    let nextAlong = 0;
    for (const row of rows) {
      let nextBeside = skips.size + (isAcross ? 0 : (widest - rowSize(row)) / 2);
      for (const box of row) {
        places.set(box.node.id, { along: nextAlong, beside: nextBeside, box });
        nextBeside += beside(box) + GAP_BESIDE;
      }
      nextAlong += Math.max(...row.map(along)) + (isAcross ? GAP_ACROSS : GAP_DOWN);
    }
    const length = Math.max(0, nextAlong - (isAcross ? GAP_ACROSS : GAP_DOWN));
    const toPoint = (a: number, b: number): Point => (isAcross ? { x: a, y: b } : { x: b, y: a });

    const route = (link: Link): Point[] => {
      const from = places.get(link.source)!;
      const to = places.get(link.target)!;
      const lane = sendBacks.laneOf.get(link) ?? skips.laneOf.get(link);
      if (lane === undefined) {
        const middle = (place: typeof from) =>
          place.beside + (isAcross ? STAGE_HEIGHT / 2 : beside(place.box) / 2);
        const start = from.along + along(from.box);
        const turn = to.along - (isAcross ? GAP_ACROSS : GAP_DOWN) / 2;
        return [
          toPoint(start, middle(from)),
          toPoint(turn, middle(from)),
          toPoint(turn, middle(to)),
          toPoint(to.along, middle(to)),
        ];
      }
      const port = (place: typeof from, shift: number) => {
        const { box } = place;
        const middle = !isAcross && box.inner ? GROUP_HEADER / 2 : along(box) / 2;
        return place.along + middle + shift;
      };
      const edge = (place: typeof from) =>
        link.isSendBack ? place.beside + beside(place.box) : place.beside;
      const offset = link.source === link.target ? SELF_LOOP_OFFSET : PORT_OFFSET;
      const laneAt = link.isSendBack
        ? skips.size + widest + LANE * (lane + 1)
        : skips.size - LANE * (lane + 1);
      return [
        toPoint(port(from, offset), edge(from)),
        toPoint(port(from, offset), laneAt),
        toPoint(port(to, -offset), laneAt),
        toPoint(port(to, -offset), edge(to)),
      ];
    };

    const stages: PlacedStage[] = [];
    const placedLinks: PlacedLink[] = links.map((link) => ({
      id: `${link.source}>${link.target}${link.isSendBack ? ":back" : ""}`,
      points: route(link),
      isSendBack: link.isSendBack,
      isUsed: link.isUsed,
    }));
    for (const { along: a, beside: b, box } of places.values()) {
      const { node, width, height, inner } = box;
      const { x, y } = toPoint(a, b);
      stages.push({
        id: node.id,
        label: stageLabel(node.label, node.displayName),
        isGroup: inner !== undefined,
        x,
        y,
        width,
        height,
      });
      if (!inner) continue;
      const left = x + (width - inner.width) / 2;
      const top = y + GROUP_HEADER;
      const move = (point: Point) => ({ x: point.x + left, y: point.y + top });
      stages.push(...inner.stages.map((stage) => ({ ...stage, ...move(stage) })));
      placedLinks.push(...inner.links.map((link) => ({ ...link, points: link.points.map(move) })));
    }
    const { x: width, y: height } = toPoint(length, skips.size + widest + sendBacks.size);
    return { width, height, stages, links: placedLinks };
  };

  const topLevel = nodes.filter((node) => node.scopePath.length === 0);
  const hasGroups = topLevel.some((node) => node.kind === "scope");
  return layoutLevel(undefined, hasGroups || topLevel.length <= MAX_ACROSS);
}

/** An SVG path through the points, with rounded corners. */
export function toPath(points: Point[], radius = 6): string {
  const corners = points.filter(
    (point, index) => index === 0 || point.x !== points[index - 1]!.x || point.y !== points[index - 1]!.y,
  );
  const toward = (from: Point, to: Point, distance: number): Point => {
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const ratio = Math.min(distance, length / 2) / length;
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
