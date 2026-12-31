import { expect, test } from "bun:test";
import { createHost, type DATABASES, type Host, type Server } from "./blueprint-host.ts";

/** Shared fixtures for Blueprint parallel stage tests on real `deepfactory serve` processes. */
export const TEST_TIMEOUT_MS = 40_000;

const factory = (blueprint: string) => `
schemaVersion: "0.2.0"
name: parallel-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
${blueprint}`;

const gate = (name: string) =>
  `gates: { ${name}: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }`;

export const THREE = factory(`
  x-deepfactory: { parallel: [[backend, frontend, guide]] }
  start: { to: plan }
  stages:
    plan: { worker: foreman, prompt: Plan it., to: backend }
    backend: { worker: builder, prompt: Build the API., to: frontend }
    frontend: { worker: builder, prompt: Build the page., to: guide }
    guide: { worker: builder, prompt: Write the guide., to: ship }
    ship: { worker: foreman, inputs: What was done, prompt: Ship it., to: end }
`);

export const TWO_APPROVALS = factory(`
  x-deepfactory: { parallel: [[backend, frontend]] }
  start: { to: backend }
  stages:
    backend: { worker: builder, prompt: Build the API., ${gate("api")}, to: frontend }
    frontend: { worker: builder, prompt: Build the page., ${gate("page")}, to: ship }
    ship: { worker: foreman, inputs: What was done, prompt: Ship it., to: end }
`);

export const GROUP_AS_BRANCH = factory(`
  x-deepfactory: { parallel: [[build, guide]] }
  start: { to: build }
  stages:
    build:
      worker: builder
      start: { to: code }
      stages:
        code: { worker: builder, prompt: Write it., to: check }
        check: { worker: builder, prompt: Check it., to: end }
      to: guide
    guide: { worker: builder, prompt: Write the guide., to: end }
`);

export const INSIDE_GROUP = factory(`
  start: { to: build }
  stages:
    build:
      worker: builder
      x-deepfactory: { parallel: [[backend, frontend]] }
      start: { to: backend }
      stages:
        backend: { worker: builder, prompt: Build the API., to: frontend }
        frontend: { worker: builder, prompt: Build the page., to: end }
      ${gate("signoff")}
      to: ship
    ship: { worker: foreman, prompt: Ship it., to: end }
`);

export const SENT_BACK = factory(`
  x-deepfactory: { parallel: [[backend, frontend]] }
  start: { to: backend }
  stages:
    backend: { worker: builder, prompt: Build the API., to: frontend }
    frontend: { worker: builder, prompt: Build the page., to: review }
    review:
      worker: foreman
      prompt: Review it.
      ${gate("review")}
      to:
        - { stage: backend, when: revise }
        - { stage: end, when: approved }
`);

/** Gives each of these stages a file of its own, so that their work never conflicts. */
export function useOwnFiles(host: Host, ...stages: string[]): void {
  for (const stage of stages) host.writeTo(stage, `${stage}.txt`);
}

export async function expectPushed(
  host: Host,
  server: Server,
  blueprintRunId: string,
  files: Record<string, string[]>,
) {
  const task = await server.waitForEnd(blueprintRunId);
  expect([task.status, task.errorMessage]).toEqual(["completed", undefined]);
  for (const [file, lines] of Object.entries(files)) {
    expect([file, host.pushedWork(blueprintRunId, file)]).toEqual([file, lines]);
  }
  expect([host.forge.pushes, host.forge.opened.length]).toEqual([1, 1]);
  expect(host.sandboxes()).toEqual([]);
}

export function makeParallelStageTest(database: (typeof DATABASES)[number]) {
  return (name: string, blueprint: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: blueprint, database })), TEST_TIMEOUT_MS);
}
