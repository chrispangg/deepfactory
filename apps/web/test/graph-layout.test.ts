import { describe, expect, test } from "bun:test";
import {
  type GraphLayout,
  layoutBlueprint,
  type PlacedStage,
  toPath,
} from "../src/features/blueprints/utils/graph-layout";
import { SAMPLE_FACTORY } from "../src/lib/sample-data";
import { getSendBacks } from "../src/lib/stages";
import type { BlueprintGraphPayload } from "../src/types/api";

function makeGraph(
  nodes: Record<string, string[]>,
  links: string[],
): BlueprintGraphPayload {
  const groups = new Set(Object.values(nodes).flat());
  return {
    rootWorker: "foreman",
    nodes: Object.entries(nodes).map(([id, scopePath]) => ({
      id,
      label: id,
      kind: groups.has(id) ? "scope" : "leaf",
      scopePath,
      gates: [],
    })),
    edges: links.map((id) => {
      const [source, target] = id.split(">") as [string, string];
      return { id, source, target, conditional: false };
    }),
  };
}

/** plan, then build (api, web, review), then release. Review can go back to api, release to build. */
const grouped = makeGraph(
  { plan: [], build: [], api: ["build"], web: ["build"], review: ["build"], release: [] },
  ["plan>build", "build>api", "api>web", "web>review", "review>api", "review>release", "release>build"],
);

const find = (layout: GraphLayout, id: string) => layout.stages.find((stage) => stage.id === id)!;
const link = (layout: GraphLayout, id: string) => layout.links.find((item) => item.id === id);
const right = (stage: PlacedStage) => stage.x + stage.width;
const bottom = (stage: PlacedStage) => stage.y + stage.height;
const ran = (...names: Array<string | [name: string, status: string]>) =>
  names.map((item) => {
    const [stageName, status] = typeof item === "string" ? [item, "succeeded"] : item;
    const scopePath = grouped.nodes.find((node) => node.id === stageName)?.scopePath ?? [];
    return { stageName, status, scopePath };
  });

function expectNoOverlap(stages: PlacedStage[]) {
  for (const a of stages) {
    for (const b of stages) {
      if (a.id >= b.id || a.isGroup || b.isGroup) continue;
      const isApart = right(a) <= b.x || right(b) <= a.x || bottom(a) <= b.y || bottom(b) <= a.y;
      expect(isApart, `${a.id} and ${b.id}`).toBe(true);
    }
  }
}

describe("getSendBacks", () => {
  test("finds links that return to an earlier stage or group", () => {
    expect([...getSendBacks(grouped)].sort()).toEqual(["release>build", "review>api"]);
  });

  test("doesn't depend on the order the factory lists its stages", () => {
    const shuffled = makeGraph({ start: [], last: [], middle: [] }, [
      "start>middle",
      "middle>last",
      "last>middle",
    ]);
    // "last" is listed first of the two, but only "middle" leads there.
    expect([...getSendBacks(shuffled)]).toEqual(["last>middle"]);
  });
});

describe("layoutBlueprint", () => {
  test("puts groups left to right and their stages top to bottom", () => {
    const layout = layoutBlueprint({ graph: grouped });
    const [plan, build, release] = ["plan", "build", "release"].map((id) => find(layout, id));
    expect(right(plan!)).toBeLessThan(build!.x);
    expect(right(build!)).toBeLessThan(release!.x);
    const [api, web, review] = ["api", "web", "review"].map((id) => find(layout, id));
    expect(bottom(api!)).toBeLessThan(web!.y);
    expect(bottom(web!)).toBeLessThan(review!.y);
    for (const stage of [api!, web!, review!]) {
      expect(stage.x).toBeGreaterThan(build!.x);
      expect(right(stage)).toBeLessThan(right(build!));
      expect(bottom(stage)).toBeLessThan(bottom(build!));
    }
    expectNoOverlap(layout.stages);
  });

  test("send-backs don't move any stage out of order", () => {
    const order = (graph: BlueprintGraphPayload) =>
      layoutBlueprint({ graph }).stages.map(({ id, y }) => [id, y]);
    const withoutLoops = {
      ...grouped,
      edges: grouped.edges.filter(({ id }) => id !== "release>build" && id !== "review>api"),
    };
    expect(order(grouped)).toEqual(order(withoutLoops));
  });

  test("a link out of a group starts at the group's box", () => {
    const layout = layoutBlueprint({ graph: grouped });
    const { points } = link(layout, "build>release")!;
    expect(points[0]!.x).toBe(right(find(layout, "build")));
    expect(points.at(-1)!.x).toBe(find(layout, "release").x);
  });

  test("stages that can come at the same point are side by side", () => {
    const parallel = makeGraph(
      { group: [], first: ["group"], left: ["group"], right: ["group"], last: ["group"] },
      ["group>first", "first>left", "first>right", "left>last", "right>last"],
    );
    const layout = layoutBlueprint({ graph: parallel });
    expect(find(layout, "left").y).toBe(find(layout, "right").y);
    expect(find(layout, "last").y).toBeGreaterThan(bottom(find(layout, "left")));
    expectNoOverlap(layout.stages);
  });

  test("a long Blueprint without groups runs from top to bottom", () => {
    const names = Array.from({ length: 12 }, (_, index) => `stage-${index}`);
    const long = makeGraph(
      Object.fromEntries(names.map((name) => [name, []])),
      names.slice(1).map((name, index) => `${names[index]}>${name}`),
    );
    expect(new Set(layoutBlueprint({ graph: long }).stages.map(({ x }) => x)).size).toBe(1);
    const { stages } = layoutBlueprint({ graph: SAMPLE_FACTORY.blueprintGraph });
    expect(new Set(stages.map(({ y }) => y)).size).toBe(1);
  });

  test("marks the links a task followed", () => {
    const usedLinks = (visits: ReturnType<typeof ran>) =>
      layoutBlueprint({ graph: grouped, visits })
        .links.filter((item) => item.isUsed)
        .map(({ id }) => id)
        .sort();
    expect(usedLinks(ran("plan", "api", "web", "review", "api"))).toEqual([
      "api>web",
      "plan>build",
      "review>api:back",
      "web>review",
    ]);
    expect(usedLinks(ran("review", "release"))).toEqual(["build>release"]);
  });

  test("trying a failed stage again isn't a send-back", () => {
    const graph = makeGraph({ spec: [] }, ["spec>spec"]);
    const isUsed = (status: string) =>
      layoutBlueprint({ graph, visits: ran(["spec", status], "spec") }).links[0]!.isUsed;
    expect(isUsed("succeeded")).toBe(true);
    expect(isUsed("failed")).toBe(false);
  });

  test("lines that run beside each other don't share a lane", () => {
    const loops = makeGraph(
      { group: [], a: ["group"], b: ["group"], c: ["group"] },
      ["group>a", "a>b", "b>c", "b>a", "c>a"],
    );
    const layout = layoutBlueprint({ graph: loops });
    const laneOf = (id: string) => link(layout, id)!.points[1]!.x;
    expect(laneOf("c>a:back")).toBeGreaterThan(laneOf("b>a:back"));
    expect(laneOf("c>a:back")).toBeLessThan(right(find(layout, "group")));
  });
});

test("toPath rounds corners and drops repeated points", () => {
  const straight = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
    { x: 20, y: 0 },
  ];
  expect(toPath(straight)).toBe("M0 0L20 0");
  expect(toPath([...straight, { x: 20, y: 20 }])).toBe("M0 0L14 0Q20 0 20 6L20 20");
});
