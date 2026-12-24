import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileFactory } from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function compile(blueprint: string, top = "") {
  const dir = mkdtempSync(join(tmpdir(), "specfoundry-parallel-"));
  tempDirs.push(dir);
  for (const [name, role] of [["foreman", "workerRole: foreman\n"], ["builder", ""]] as const) {
    mkdirSync(join(dir, "workers", name), { recursive: true });
    writeFileSync(join(dir, "workers", name, "worker.md"), `---\ndescription: The ${name}.\n${role}---\nWork.\n`);
  }
  writeFileSync(
    join(dir, "factory.yaml"),
    `schemaVersion: "0.2.0"
name: parallel
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
${top}
blueprint:
  worker: foreman
${blueprint}`,
  );
  const result = compileFactory(dir);
  return {
    blueprint: result.ok ? result.factory.blueprint : undefined,
    messages: result.diagnostics.map(({ severity, code, message }) => `${severity} ${code}: ${message}`),
  };
}

const EDGES = { plan: "api", api: "page", page: "ship", ship: "end" };

/** A straight line of stages, except for the edges given. */
function line(parallel: string, edges: Partial<Record<keyof typeof EDGES, string>> = {}, start = "plan") {
  const stages = Object.entries({ ...EDGES, ...edges }).map(
    ([name, to]) => `    ${name}: { worker: foreman, prompt: Work., to: ${to} }`,
  );
  return `  x-specfoundry: { parallel: ${parallel} }\n  start: { to: ${start} }\n  stages:\n${stages.join("\n")}\n`;
}

describe("stages that run at the same time", () => {
  test("are read from the Blueprint and from a group", () => {
    const { blueprint, messages } = compile(`
  x-specfoundry: { parallel: [[build, guide]] }
  start: { to: build }
  stages:
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Work., to: end }
      to: guide
    guide: { worker: foreman, prompt: Work., to: check }
    check:
      worker: builder
      x-specfoundry: { parallel: [[lint, test]] }
      start: { to: lint }
      stages:
        lint: { worker: builder, prompt: Work., to: test }
        test: { worker: builder, prompt: Work., to: end }
      to: end
`);
    expect(messages).toEqual([]);
    expect(blueprint?.parallel).toEqual([["build", "guide"]]);
    expect(blueprint?.stages.check).toMatchObject({ parallel: [["lint", "test"]] });
  });

  test("may go back to themselves, and a later stage may go back to the first", () => {
    const again = "[{ stage: api, when: redo }, { stage: page, when: done }]";
    const back = "[{ stage: api, when: redo }, { stage: end, when: done }]";
    const { blueprint, messages } = compile(line("[[api, page]]", { api: again, ship: back }));
    expect(messages).toEqual([]);
    expect(blueprint?.parallel).toEqual([["api", "page"]]);
  });

  test("change nothing for a Blueprint without them", () => {
    const { blueprint } = compile(line("[[api, page]]").replace(/^.*\n/, ""));
    expect(blueprint).toBeDefined();
    expect(blueprint).not.toHaveProperty("parallel");
  });

  for (const [name, blueprint, message] of [
    ["one stage", line("[[api]]"), "must be a list of lists"],
    ["a plain list", line("[api, page]"), "must be a list of lists"],
    ["nothing", line("[]"), "must be a list of lists"],
    ["an unknown stage", line("[[api, pgae]]"), "'pgae' isn't a stage of this level."],
    ["a stage twice", line("[[api, page], [page, ship]]"), "'page' is listed more than once."],
    ["the wrong order", line("[[page, api]]"), "'page' has to go on to 'api', the next stage in the list."],
    [
      "a way out in the middle",
      line("[[api, page]]", { api: "[{ stage: page, when: a }, { stage: ship, when: b }]" }),
      "'api' can only go on to 'page' or back to itself, not to 'ship'.",
    ],
    [
      "a way back to another of them",
      line("[[api, page]]", { page: "[{ stage: api, when: a }, { stage: ship, when: b }]" }),
      "'page' can go back to itself, but not to 'api', which runs at the same time.",
    ],
    [
      "a way in at the second stage",
      line("[[api, page]]", { ship: "[{ stage: page, when: a }, { stage: end, when: b }]" }),
      "'ship' can't go to 'page'. It has to go to 'api', the first stage in the list.",
    ],
    [
      "a start at the second stage",
      line("[[api, page]]", {}, "[{ stage: plan, when: a }, { stage: page, when: b }]"),
      "the start can't go to 'page'.",
    ],
    [
      "parallel stages inside one of them",
      `
  x-specfoundry: { parallel: [[build, guide]] }
  start: { to: build }
  stages:
    build:
      worker: builder
      x-specfoundry: { parallel: [[lint, test]] }
      start: { to: lint }
      stages:
        lint: { worker: builder, prompt: Work., to: test }
        test: { worker: builder, prompt: Work., to: end }
      to: guide
    guide: { worker: foreman, prompt: Work., to: end }
`,
      "'build' has parallel stages inside it. That isn't supported.",
    ],
  ] as const) {
    test(`can't be ${name}`, () => {
      const { blueprint: compiled, messages } = compile(blueprint);
      expect(compiled).toBeUndefined();
      const errors = messages.filter((text) => text.startsWith("error INVALID_PARALLEL_STAGES"));
      expect(errors.join("\n")).toContain(message);
    });
  }

  test("have to be a mapping's key", () => {
    const { messages } = compile(line("[[api, page]]").replace(/{ parallel.*}/, "[[api, page]]"));
    expect(messages).toEqual([
      "error INVALID_SPECFOUNDRY_EXTENSION: 'x-specfoundry' on blueprint must be a mapping.",
    ]);
  });
});

describe("keys under x-specfoundry that this version doesn't know", () => {
  test("give a warning and are ignored", () => {
    const { blueprint, messages } = compile(line("[[api, page]]").replace("{ parallel", "{ paralel: [], parallel"));
    expect(blueprint?.parallel).toEqual([["api", "page"]]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toStartWith("warning UNKNOWN_SPECFOUNDRY_KEY: 'x-specfoundry.paralel'");
  });

  test("say where 'parallel' belongs", () => {
    const { messages } = compile(line("[[api, page]]"), "x-specfoundry: { parallel: [[api, page]] }");
    expect(messages.join()).toContain("It belongs on 'blueprint' or on a group of stages.");
  });
});
