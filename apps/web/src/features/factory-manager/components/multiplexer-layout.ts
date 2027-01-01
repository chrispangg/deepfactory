export type BasePanelKind = "runs" | "tasks" | "library" | "schedules" | "settings";
export type MultiplexerTileKind = BasePanelKind | "inspector";

export interface MultiplexerTile {
  id: string;
  kind: MultiplexerTileKind;
  targetId?: string;
}

export type DropZone = "left" | "right" | "top" | "bottom" | "center";
export type SplitDirection = "row" | "column";

/** A tmux-style pane: its own tab bar with one active tile. */
export interface MultiplexerPane {
  kind: "pane";
  id: string;
  tabs: MultiplexerTile[];
  activeTabId: string | null;
}

export interface MultiplexerSplit {
  kind: "split";
  id: string;
  direction: SplitDirection;
  first: MultiplexerNode;
  second: MultiplexerNode;
  ratio: number;
}

export type MultiplexerNode = MultiplexerPane | MultiplexerSplit;

export interface MultiplexerLayoutState {
  focusedPaneId: string | null;
  paneTree: MultiplexerNode | null;
  width: number;
}

let idCounter = 0;

export function nextMultiplexerId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export function createPane(
  tile: MultiplexerTile,
  id = nextMultiplexerId("pane"),
): MultiplexerPane {
  return { kind: "pane", id, tabs: [tile], activeTabId: tile.id };
}

export function createEmptyPane(id = nextMultiplexerId("pane")): MultiplexerPane {
  return { kind: "pane", id, tabs: [], activeTabId: null };
}

export function listPanes(node: MultiplexerNode | null): MultiplexerPane[] {
  if (!node) return [];
  if (node.kind === "pane") return [node];
  return [...listPanes(node.first), ...listPanes(node.second)];
}

export function findPane(node: MultiplexerNode | null, paneId: string): MultiplexerPane | null {
  if (!node) return null;
  if (node.kind === "pane") return node.id === paneId ? node : null;
  return findPane(node.first, paneId) ?? findPane(node.second, paneId);
}

export function findPaneByTile(
  node: MultiplexerNode | null,
  tileId: string,
): MultiplexerPane | null {
  if (!node) return null;
  if (node.kind === "pane") return node.tabs.some((tile) => tile.id === tileId) ? node : null;
  return findPaneByTile(node.first, tileId) ?? findPaneByTile(node.second, tileId);
}

export function paneHasTile(pane: MultiplexerPane, tileId: string): boolean {
  return pane.tabs.some((tile) => tile.id === tileId);
}

export function findTile(
  node: MultiplexerNode | null,
  tileId: string,
): MultiplexerTile | null {
  const pane = findPaneByTile(node, tileId);
  return pane?.tabs.find((tile) => tile.id === tileId) ?? null;
}

export function updatePane(
  node: MultiplexerNode,
  paneId: string,
  update: (pane: MultiplexerPane) => MultiplexerPane,
): MultiplexerNode {
  if (node.kind === "pane") return node.id === paneId ? update(node) : node;
  const first = updatePane(node.first, paneId, update);
  const second = updatePane(node.second, paneId, update);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function removePaneById(
  node: MultiplexerNode | null,
  paneId: string,
): MultiplexerNode | null {
  if (!node) return null;
  if (node.kind === "pane") return node.id === paneId ? null : node;
  const first = removePaneById(node.first, paneId);
  const second = removePaneById(node.second, paneId);
  if (!first) return second;
  if (!second) return first;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

export function updateSplitRatio(
  node: MultiplexerNode,
  splitId: string,
  ratio: number,
): MultiplexerNode {
  if (node.kind === "pane") return node;
  if (node.id === splitId) return { ...node, ratio };
  const first = updateSplitRatio(node.first, splitId, ratio);
  const second = updateSplitRatio(node.second, splitId, ratio);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function splitPaneWithNewPane(
  node: MultiplexerNode,
  targetPaneId: string,
  direction: SplitDirection,
  newPane: MultiplexerPane,
  position: "before" | "after",
): MultiplexerNode {
  if (node.kind === "pane") {
    if (node.id !== targetPaneId) return node;
    const first = position === "before" ? newPane : node;
    const second = position === "before" ? node : newPane;
    return {
      kind: "split",
      id: nextMultiplexerId("split"),
      direction,
      first,
      second,
      ratio: 0.5,
    };
  }
  const first = splitPaneWithNewPane(node.first, targetPaneId, direction, newPane, position);
  const second = splitPaneWithNewPane(node.second, targetPaneId, direction, newPane, position);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

/** True when dragging tileId onto zone of targetPane creates a valid tmux action. */
export function canDropTileOnPane(
  sourcePane: MultiplexerPane,
  targetPane: MultiplexerPane,
  tileId: string,
  zone: DropZone,
): boolean {
  if (!paneHasTile(sourcePane, tileId)) return false;
  if (sourcePane.id === targetPane.id) {
    // A single-tab pane is a single tile: there is nothing to tile or move into itself.
    if (sourcePane.tabs.length <= 1) return false;
    return zone !== "center";
  }
  return true;
}

function activateTab(layout: MultiplexerLayoutState, paneId: string, tileId: string) {
  if (!layout.paneTree) return layout;
  const pane = findPane(layout.paneTree, paneId);
  if (!pane || !paneHasTile(pane, tileId)) return layout;
  const paneTree = updatePane(layout.paneTree, paneId, (current) => ({
    ...current,
    activeTabId: tileId,
  }));
  return { ...layout, paneTree, focusedPaneId: paneId };
}

export function focusPaneInLayout(
  layout: MultiplexerLayoutState,
  paneId: string,
): MultiplexerLayoutState {
  if (!layout.paneTree || !findPane(layout.paneTree, paneId)) return layout;
  if (layout.focusedPaneId === paneId) return layout;
  return { ...layout, focusedPaneId: paneId };
}

export function activateTabInPane(
  layout: MultiplexerLayoutState,
  paneId: string,
  tileId: string,
): MultiplexerLayoutState {
  return activateTab(layout, paneId, tileId);
}

/**
 * Add a tile to a specific pane. If the tile is already open in another pane, move it into this
 * pane's tab bar instead of duplicating it.
 */
export function addTileToPane(
  layout: MultiplexerLayoutState,
  tile: MultiplexerTile,
  targetPaneId?: string | null,
): MultiplexerLayoutState {
  const existing = findPaneByTile(layout.paneTree, tile.id);
  if (existing) {
    if (targetPaneId && existing.id !== targetPaneId && findPane(layout.paneTree, targetPaneId)) {
      return dropTileOnPane(layout, tile.id, targetPaneId, "center");
    }
    return activateTab(layout, existing.id, tile.id);
  }
  const resolvedTargetId =
    (targetPaneId && findPane(layout.paneTree, targetPaneId) ? targetPaneId : null) ??
    (layout.focusedPaneId && findPane(layout.paneTree, layout.focusedPaneId)
      ? layout.focusedPaneId
      : null) ??
    listPanes(layout.paneTree)[0]?.id ??
    null;
  if (layout.paneTree && resolvedTargetId) {
    const paneTree = updatePane(layout.paneTree, resolvedTargetId, (pane) => ({
      ...pane,
      tabs: [...pane.tabs, tile],
      activeTabId: tile.id,
    }));
    return { ...layout, paneTree, focusedPaneId: resolvedTargetId };
  }
  const pane = createPane(tile);
  return { ...layout, paneTree: pane, focusedPaneId: pane.id };
}

export function closeTabInPane(
  layout: MultiplexerLayoutState,
  paneId: string,
  tileId: string,
): MultiplexerLayoutState {
  if (!layout.paneTree) return layout;
  const owner = findPane(layout.paneTree, paneId);
  if (!owner || !paneHasTile(owner, tileId)) return layout;
  const panes = listPanes(layout.paneTree);
  const index = owner.tabs.findIndex((tile) => tile.id === tileId);
  const remainingTabs = owner.tabs.filter((tile) => tile.id !== tileId);

  if (remainingTabs.length === 0) {
    if (panes.length > 1) {
      const paneTree = removePaneById(layout.paneTree, paneId);
      if (!paneTree) {
        const pane = createEmptyPane();
        return { ...layout, paneTree: pane, focusedPaneId: pane.id };
      }
      const remainingPanes = listPanes(paneTree);
      const focusedPaneId =
        layout.focusedPaneId && findPane(paneTree, layout.focusedPaneId)
          ? layout.focusedPaneId
          : (remainingPanes[0]?.id ?? null);
      return { ...layout, paneTree, focusedPaneId };
    }
    // Keep the sole pane alive as an empty pane so its + tab bar stays available.
    const paneTree = updatePane(layout.paneTree, paneId, (pane) => ({
      ...pane,
      tabs: [],
      activeTabId: null,
    }));
    return { ...layout, paneTree, focusedPaneId: paneId };
  }

  let activeTabId = owner.activeTabId;
  if (!activeTabId || activeTabId === tileId || !remainingTabs.some((tile) => tile.id === activeTabId)) {
    activeTabId = remainingTabs[index]?.id ?? remainingTabs[index - 1]?.id ?? remainingTabs[0]?.id ?? null;
  }
  const paneTree = updatePane(layout.paneTree, paneId, (pane) => ({
    ...pane,
    tabs: remainingTabs,
    activeTabId,
  }));
  return { ...layout, paneTree, focusedPaneId: paneId };
}

export function reorderPaneTabs(
  layout: MultiplexerLayoutState,
  paneId: string,
  tileId: string,
  targetIndex: number,
): MultiplexerLayoutState {
  if (!layout.paneTree) return layout;
  const pane = findPane(layout.paneTree, paneId);
  if (!pane) return layout;
  const from = pane.tabs.findIndex((tile) => tile.id === tileId);
  if (from < 0) return layout;
  const clamped = Math.max(0, Math.min(pane.tabs.length - 1, targetIndex));
  if (from === clamped) return layout;
  const tabs = [...pane.tabs];
  const [moved] = tabs.splice(from, 1);
  tabs.splice(clamped, 0, moved!);
  const paneTree = updatePane(layout.paneTree, paneId, (current) => ({ ...current, tabs }));
  return { ...layout, paneTree };
}

function paneWithoutTile(pane: MultiplexerPane, tileId: string): MultiplexerPane | null {
  const index = pane.tabs.findIndex((tile) => tile.id === tileId);
  if (index < 0) return pane;
  const tabs = pane.tabs.filter((tile) => tile.id !== tileId);
  if (tabs.length === 0) return null;
  let activeTabId = pane.activeTabId;
  if (!activeTabId || activeTabId === tileId || !tabs.some((tile) => tile.id === activeTabId)) {
    activeTabId = tabs[index]?.id ?? tabs[index - 1]?.id ?? tabs[0]?.id ?? null;
  }
  return { ...pane, tabs, activeTabId };
}

function insertTileIntoPane(
  layout: MultiplexerLayoutState,
  targetPaneId: string,
  tile: MultiplexerTile,
  index: number,
): MultiplexerLayoutState {
  if (!layout.paneTree) return layout;
  const target = findPane(layout.paneTree, targetPaneId);
  if (!target) return layout;
  if (paneHasTile(target, tile.id)) {
    return activateTab(layout, targetPaneId, tile.id);
  }
  const tabs = [...target.tabs];
  const clamped = Math.max(0, Math.min(tabs.length, index));
  tabs.splice(clamped, 0, tile);
  const paneTree = updatePane(layout.paneTree, targetPaneId, (pane) => ({
    ...pane,
    tabs,
    activeTabId: tile.id,
  }));
  return { ...layout, paneTree, focusedPaneId: targetPaneId };
}

export interface TileMoveTarget {
  paneId: string;
  zone?: DropZone;
  tabIndex?: number;
}

/**
 * Move a tab within/between panes, either reordering its pane tab list, dropping it into another
 * pane's tab bar, or splitting a pane on left/right/top/bottom/center.
 */
export function dropTileOnPane(
  layout: MultiplexerLayoutState,
  tileId: string,
  targetPaneId: string,
  zone: DropZone,
): MultiplexerLayoutState {
  if (!layout.paneTree) return layout;
  const source = findPaneByTile(layout.paneTree, tileId);
  const target = findPane(layout.paneTree, targetPaneId);
  if (!source || !target) return layout;
  const tile = source.tabs.find((item) => item.id === tileId);
  if (!tile) return layout;
  if (!canDropTileOnPane(source, target, tileId, zone)) {
    return source.id === target.id ? activateTab(layout, source.id, tileId) : layout;
  }

  if (source.id === target.id) {
    // Split this pane and move the dragged tab into the new pane, which gets its own tab bar.
    const updatedSource = paneWithoutTile(source, tileId);
    let tree = updatedSource
      ? updatePane(layout.paneTree, source.id, () => updatedSource)
      : removePaneById(layout.paneTree, source.id);
    if (!tree) tree = createEmptyPane();
    const newPane = createPane(tile);
    const direction: SplitDirection = zone === "left" || zone === "right" ? "row" : "column";
    const position: "before" | "after" = zone === "left" || zone === "top" ? "before" : "after";
    const nextTree = splitPaneWithNewPane(
      tree,
      source.id,
      direction,
      newPane,
      position,
    );
    return { ...layout, paneTree: nextTree, focusedPaneId: newPane.id };
  }

  // Moving a tab from one pane to another.
  const updatedSource = paneWithoutTile(source, tileId);
  let tree = updatedSource
    ? updatePane(layout.paneTree, source.id, () => updatedSource)
    : (removePaneById(layout.paneTree, source.id) ?? layout.paneTree);
  if (!findPane(tree, target.id)) return layout;

  if (zone === "center") {
    const paneTree = updatePane(tree, target.id, (pane) => ({
      ...pane,
      tabs: [...pane.tabs, tile],
      activeTabId: tile.id,
    }));
    return { ...layout, paneTree, focusedPaneId: target.id };
  }

  const newPane = createPane(tile);
  const direction: SplitDirection = zone === "left" || zone === "right" ? "row" : "column";
  const position: "before" | "after" = zone === "left" || zone === "top" ? "before" : "after";
  const paneTree = splitPaneWithNewPane(tree, target.id, direction, newPane, position);
  return { ...layout, paneTree, focusedPaneId: newPane.id };
}

/** Move a tab into another pane's tab bar at an index (drop on a pane's tab strip). */
export function moveTileIntoTabBar(
  layout: MultiplexerLayoutState,
  tileId: string,
  targetPaneId: string,
  targetIndex: number,
): MultiplexerLayoutState {
  if (!layout.paneTree) return layout;
  const source = findPaneByTile(layout.paneTree, tileId);
  const target = findPane(layout.paneTree, targetPaneId);
  if (!source || !target) return layout;
  const tile = source.tabs.find((item) => item.id === tileId);
  if (!tile) return layout;
  if (source.id === target.id) {
    return reorderPaneTabs(layout, source.id, tileId, targetIndex);
  }

  const updatedSource = paneWithoutTile(source, tileId);
  let tree = updatedSource
    ? updatePane(layout.paneTree, source.id, () => updatedSource)
    : (removePaneById(layout.paneTree, source.id) ?? layout.paneTree);
  if (!findPane(tree, target.id)) {
    tree = target.kind === "pane" ? target : tree;
  }
  const nextLayout = { ...layout, paneTree: tree };
  const adjustedTarget = findPane(tree, target.id) ?? target;
  const index = Math.max(0, Math.min(adjustedTarget.tabs.length, targetIndex));
  return insertTileIntoPane(nextLayout, target.id, tile, index);
}

export function emptyLayout(width: number): MultiplexerLayoutState {
  const pane = createEmptyPane();
  return { focusedPaneId: pane.id, paneTree: pane, width };
}
