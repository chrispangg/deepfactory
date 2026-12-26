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
import { MERGE, PARALLEL_GRAPH, scopeOf } from "./parallel-fixtures";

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

/** Lines only touch the edges of the stages they join, and of the groups those are in. */
function expectNoLineOverStages({ stages, links }: GraphLayout) {
  const isInside = (inner: PlacedStage, outer: PlacedStage) =>
    inner.x > outer.x && right(inner) < right(outer) && inner.y > outer.y && bottom(inner) < bottom(outer);
  for (const { id, points } of links) {
    const source = stages.find((stage) => stage.id === id.split(">")[0])!;
    for (const [index, to] of points.slice(1).entries()) {
      const from = points[index]!;
      for (const stage of stages) {
        if (isInside(source, stage)) continue;
        const isOver =
          Math.max(from.x, to.x) > stage.x &&
          Math.min(from.x, to.x) < right(stage) &&
          Math.max(from.y, to.y) > stage.y &&
          Math.min(from.y, to.y) < bottom(stage);
        expect(isOver, `${id} over ${stage.id}`).toBe(false);
      }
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

  test("no line crosses a stage beside the one it leaves or reaches", () => {
    const names = ["first", "left", "middle", "right", "last"];
    const graph = makeGraph(
      { group: [], ...Object.fromEntries(names.map((name) => [name, ["group"]])) },
      [
        "group>first",
        ...["left", "middle", "right"].flatMap((name) => [
          `first>${name}`,
          `${name}>last`,
          `${name}>${name}`,
          `${name}>first`,
          `last>${name}`,
        ]),
        "first>last",
      ],
    );
    const layout = layoutBlueprint({ graph });
    expect(layout.links).toHaveLength(16);
    expectNoLineOverStages(layout);
    expectNoLineOverStages(layoutBlueprint({ graph: grouped }));
  });

  test("lays out a 32-stage nested grouped Blueprint without overlaps and classifies send-backs", () => {
    const largeGraph = makeGraph(
      {
        plan: [],
        triage: ["plan"],
        read_code: ["plan"],
        requirements: ["plan"],
        data_model: ["plan"],
        api_shape: ["plan"],
        ui_plan: ["plan"],
        edge_cases: ["plan"],
        plan_review: ["plan"],
        build: [],
        backend: ["build"],
        schema: ["build", "backend"],
        migration: ["build", "backend"],
        endpoints: ["build", "backend"],
        auth_checks: ["build", "backend"],
        background_jobs: ["build", "backend"],
        frontend: ["build"],
        components: ["build", "frontend"],
        ui: ["build", "frontend"],
        empty_states: ["build", "frontend"],
        accessibility: ["build", "frontend"],
        design_check: ["build", "frontend"],
        emails_and_help: ["build"],
        emails: ["build", "emails_and_help"],
        help_docs: ["build", "emails_and_help"],
        changelog_draft: ["build", "emails_and_help"],
        verify: [],
        unit_tests: ["verify"],
        integration_tests: ["verify"],
        browser_tests: ["verify"],
        security_review: ["verify"],
        performance_check: ["verify"],
        test_review: ["verify"],
        release: [],
        release_notes: ["release"],
        rollout_plan: ["release"],
        staging_deploy: ["release"],
        smoke_test: ["release"],
        publish: ["release"],
      },
      [
        "plan>triage",
        "triage>read_code",
        "read_code>requirements",
        "requirements>data_model",
        "data_model>api_shape",
        "api_shape>ui_plan",
        "ui_plan>edge_cases",
        "edge_cases>plan_review",
        "plan_review>requirements",
        "plan>build",
        "build>backend",
        "backend>schema",
        "schema>migration",
        "migration>endpoints",
        "endpoints>auth_checks",
        "auth_checks>background_jobs",
        "backend>frontend",
        "frontend>components",
        "components>ui",
        "ui>empty_states",
        "empty_states>accessibility",
        "accessibility>design_check",
        "design_check>ui",
        "frontend>emails_and_help",
        "emails_and_help>emails",
        "emails>help_docs",
        "help_docs>changelog_draft",
        "build>verify",
        "verify>unit_tests",
        "unit_tests>integration_tests",
        "integration_tests>browser_tests",
        "browser_tests>security_review",
        "security_review>performance_check",
        "performance_check>test_review",
        "test_review>unit_tests",
        "verify>release",
        "release>release_notes",
        "release_notes>rollout_plan",
        "rollout_plan>staging_deploy",
        "staging_deploy>smoke_test",
        "smoke_test>publish",
        "smoke_test>staging_deploy",
      ],
    );
    const leafNodes = largeGraph.nodes.filter((n) => n.kind === "leaf");
    expect(leafNodes).toHaveLength(32);

    const layout = layoutBlueprint({ graph: largeGraph });
    expectNoOverlap(layout.stages);

    const [plan, build, verify, release] = ["plan", "build", "verify", "release"].map((id) =>
      find(layout, id),
    );
    expect(right(plan!)).toBeLessThan(build!.x);
    expect(right(build!)).toBeLessThan(verify!.x);
    expect(right(verify!)).toBeLessThan(release!.x);

    const frontend = find(layout, "frontend");
    expect(frontend.x).toBeGreaterThan(build!.x);
    expect(right(frontend)).toBeLessThan(right(build!));
    expect(link(layout, "design_check>ui:back")?.isSendBack).toBe(true);
    expect(link(layout, "plan_review>requirements:back")?.isSendBack).toBe(true);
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

describe("stages that run at the same time", () => {
  const visit = (stageName: string, status = "succeeded") => ({ stageName, status, scopePath: scopeOf(stageName) });
  const used = (names: string[]) =>
    layoutBlueprint({ graph: PARALLEL_GRAPH, visits: names.map((name) => visit(name)) })
      .links.filter(({ isUsed }) => isUsed)
      .map(({ id }) => id)
      .sort();

  test("are side by side, between the stage before them and their merge", () => {
    const layout = layoutBlueprint({ graph: PARALLEL_GRAPH });
    const [backend, frontend, emails, merge, integrate] = ["backend", "frontend", "emails", MERGE, "integrate"].map(
      (id) => find(layout, id),
    ) as [PlacedStage, PlacedStage, PlacedStage, PlacedStage, PlacedStage];
    expect([frontend.y, emails.y]).toEqual([backend.y, backend.y]);
    expect(right(backend)).toBeLessThan(frontend.x);
    expect(right(frontend)).toBeLessThan(emails.x);
    expect(merge.label).toBe("Merge");
    expect(merge.y).toBeGreaterThan(bottom(frontend));
    expect(integrate.y).toBeGreaterThan(bottom(merge));
    expectNoOverlap(layout.stages);
    for (const id of ["backend", "frontend", "emails"]) {
      expect(link(layout, `${id}>${MERGE}`)?.isSendBack).toBe(false);
      expect(link(layout, `integrate>${id}:back`)?.isSendBack).toBe(true);
    }
  });

  test("are sent back by one line, which goes around them", () => {
    const layout = layoutBlueprint({ graph: PARALLEL_GRAPH });
    expectNoLineOverStages(layout);
    const lanes = ["backend", "frontend", "emails"].map(
      (id) => link(layout, `integrate>${id}:back`)!.points[1]!.x,
    );
    expect(new Set(lanes).size).toBe(1);
  });

  test("follow their own lines, whatever order they ran in", () => {
    expect(used(["plan", "emails", "migration", "page", "api"])).toEqual(["migration>api", "plan>build"]);
    expect(used(["plan", "page", "migration", "check", "emails", "api", MERGE, "integrate"])).toEqual(
      [
        "plan>build",
        "migration>api",
        "page>check",
        `backend>${MERGE}`,
        `frontend>${MERGE}`,
        `emails>${MERGE}`,
        `${MERGE}>integrate`,
      ].sort(),
    );
  });
});
