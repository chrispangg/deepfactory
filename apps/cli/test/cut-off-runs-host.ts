import { test } from "bun:test";
import type { RunRecord } from "@deepagentsdk/factory-protocol";
import { createHost, type DATABASES, type Host, type Server, waitFor } from "./blueprint-host.ts";

/** Shared fixtures for cut-off run recovery tests on real `deepfactory serve` processes. */
export const TEST_TIMEOUT_MS = 40_000;

export const FACTORY = `
schemaVersion: "0.2.0"
name: cut-off-factory
repositories: []
workerDefaults:
  harness: { type: claude-code, model: none }
blueprint:
  worker: foreman
  start: { to: code }
  stages:
    code: { worker: builder, prompt: Write it., to: end }
`;

export const count = (host: Host, name: string) => host.started().filter((s) => s === name).length;

export async function waitForEnd(server: Server, runId: string): Promise<RunRecord> {
  return waitFor("the run to end", async () => {
    const { run } = await server.getRun(runId);
    return ["succeeded", "failed", "cancelled"].includes(run.status) && run;
  });
}

/** Starts a run on a server that crashes at some point, and returns its id once that happened. */
export async function startAndCrash(host: Host, crashAt: string): Promise<string> {
  const server = await host.serve({ crashAt });
  // The server may crash before it answers.
  await server.startRun("work").catch(() => {});
  await server.crashed();
  const [run] = await host.withStore((store) => store.listRuns());
  return run!.id;
}

/** Leaves a run whose agent was working when its server crashed. */
export async function crashWhileWorking(host: Host, options: { opensPr?: boolean } = {}): Promise<string> {
  host.hold("work");
  const server = await host.serve();
  const runId = await server.startRun("work", options);
  await host.waitForStage("work");
  await server.crash();
  return runId;
}

export function makeCutOffRunTest(database: (typeof DATABASES)[number]) {
  return (name: string, run: (host: Host) => Promise<void>) =>
    test(name, async () => run(await createHost({ factory: FACTORY, database })), TEST_TIMEOUT_MS);
}
