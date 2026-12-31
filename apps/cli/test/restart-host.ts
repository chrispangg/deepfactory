import { expect, test } from "bun:test";
import { createHost, type DATABASES, type Host, type Server } from "./blueprint-host.ts";

/** Shared fixtures for Blueprint restart recovery tests on real `deepfactory serve` processes. */
export const TEST_TIMEOUT_MS = 40_000;

export const FACTORY = `
schemaVersion: "0.2.0"
name: restart-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan:
      worker: foreman
      prompt: Plan it.
      to: build
    build:
      worker: builder
      start: { to: code }
      stages:
        code:
          worker: builder
          prompt: Write it.
          to: check
        check:
          worker: builder
          prompt: Check it.
          to:
            - stage: code
              when: redo
            - stage: end
              when: finished
      to: review
    review:
      worker: foreman
      prompt: Review it.
      gates:
        signoff:
          prompt: Is it good to go?
          outputs: "'approved' or 'revise'"
      to:
        - stage: ship
          when: The answer is 'approved'.
        - stage: review
          when: The answer is 'revise'.
    ship:
      worker: foreman
      prompt: Ship it.
      to: end
`;

export const ALL_STAGES = ["plan", "code", "check", "review", "ship"];

/** Approves, then checks that the task finished with every stage's work in one pull request. */
export async function approveAndExpectOnePr(host: Host, server: Server, blueprintRunId: string, work = ALL_STAGES) {
  await server.answer(await server.waitForGate(blueprintRunId), "approved");
  await expectOnePr(host, server, blueprintRunId, work);
}

export async function expectOnePr(host: Host, server: Server, blueprintRunId: string, work = ALL_STAGES) {
  expect((await server.waitForEnd(blueprintRunId)).status).toBe("completed");
  expect(host.pushedWork(blueprintRunId)).toEqual(work);
  expect(host.forge.opened).toHaveLength(1);
}

export function makeRestartTest(database: (typeof DATABASES)[number]) {
  return (name: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);
}
