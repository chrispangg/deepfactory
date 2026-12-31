import { describe, expect, test } from "bun:test";
import { basename } from "node:path";
import type { GateRecord } from "@deepagentsdk/factory-protocol";
import { cleanups, type Server, waitFor } from "./blueprint-host.ts";
import { FACTORY, useConnectedRepo, WITH_APPROVAL, withoutWarning } from "./connected-repo.ts";

/** Answers, replies and stops with the real command, while other people use the same server. */
const { run, start, connect, send } = useConnectedRepo();

const post = (server: Server, path: string, body: object = {}) =>
  fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const answerInBrowser = (server: Server, gate: GateRecord, answer: string, note?: string) =>
  post(server, `/api/gates/${gate.id}/respond?sync=false`, { answer, note });
const getGates = async (server: Server, id: string) => {
  const { gates } = (await (await fetch(`${server.url}/api/tasks/${id}`)).json()) as { gates: GateRecord[] };
  return gates;
};

describe("approve and revise", () => {
  test("ask for changes, then approve, while another terminal watches", async () => {
    const { host, server } = await connect(WITH_APPROVAL);
    const id = await send("Fix the login page");
    const watching = start(["follow", id, "--wait"]);
    const first = await server.waitForGate(id);

    const revised = await run(["revise", "Use the new colours"]);
    expect(revised).toEqual({
      code: 0,
      stderr: "",
      stdout: `Fix the login page\nNeeds approval: Is it good?\n\n↺ Changes requested: Use the new colours\nWatch it: deepfactory follow ${id}\n`,
    });
    await host.waitForStage("code", 2);
    expect(host.promptFor("code")).toContain("Use the new colours");
    await waitFor("the next approval", async () => (await server.waitForGate(id)).id !== first.id);

    const approved = await run(["approve", id, "--note", "Nice", "--json"]);
    expect(approved.code).toBe(0);
    expect(JSON.parse(approved.stdout)).toEqual({ id, url: `${server.url}/chat?id=${id}`, result: "approved" });
    const { code, stdout } = await watching.ended;
    expect(code).toBe(0);
    expect(stdout).toContain("↺ Changes requested: Use the new colours");
    expect(withoutWarning(stdout)).toContain("✓ Approved: Nice\n\nShip\n  ship finished");
  }, 60_000);

  test("answered in both places at once, one answer counts and the terminal says which", async () => {
    const { host, server } = await connect(WITH_APPROVAL);
    const winners = new Set<string>();
    // The browser starts later each time, so that both get to win.
    for (const [round, delay] of [0, 150, 250, 350, 450, 3000].entries()) {
      const id = await send(`Round ${round}`);
      const gate = await server.waitForGate(id);
      // Otherwise the next approval could open before the terminal asks what's waiting.
      host.hold("code");
      const [terminal, browser] = await Promise.all([
        run(["approve", id]),
        Bun.sleep(delay).then(() => answerInBrowser(server, gate, "revise", "Not yet")),
      ]);
      const saved = (await getGates(server, id)).find((g) => g.id === gate.id)!;
      winners.add(saved.responseAnswer!);
      if (saved.responseAnswer === "approved") {
        expect(browser.status).toBe(409);
        expect(terminal).toMatchObject({ code: 0, stdout: expect.stringContaining("✓ Approved\n") });
      } else {
        expect(browser.status).toBe(202);
        expect(terminal.code).toBe(2);
        // It either lost the race, or came after the answer.
        expect(terminal.stderr).toMatch(/(Someone answered first|isn't waiting for an approval).*Changes requested: Not yet/);
      }
      host.release("code");
    }
    expect([...winners].sort()).toEqual(["approved", "revise"]);
  }, 60_000);

  test("two people approve at once, and both are told it's approved", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const id = await send("Fix it");
    await server.waitForGate(id);
    const both = await Promise.all([run(["approve", id]), run(["approve", id])]);
    expect(both.map(({ code }) => code)).toEqual([0, 0]);
    expect(await server.waitForEnd(id)).toMatchObject({ status: "completed" });
    expect((await getGates(server, id)).length).toBe(1);
  }, 30_000);

  test("with several waiting, lists only those and answers none", async () => {
    const { host, server } = await connect(WITH_APPROVAL);
    expect(await run(["approve"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`Nothing is waiting for an approval for ${basename(host.remote, ".git")} on local.`),
    });
    const first = await send("First");
    const second = await send("Second");
    await Promise.all([server.waitForGate(first), server.waitForGate(second)]);
    host.hold("code");
    const third = await send("Third");
    await host.waitForStage("code", 3);

    for (const [args, command] of [
      [["approve"], "approve <id>"],
      [["revise", "Smaller"], 'revise "<what to change>" <id>'],
    ] as Array<[string[], string]>) {
      const { code, stderr } = await run(args);
      expect(code).toBe(2);
      expect(stderr).toContain(`2 are waiting for an approval for ${basename(host.remote, ".git")}. Say which: deepfactory ${command}`);
      expect(stderr).toContain(first);
      expect(stderr).toContain(second);
      expect(stderr).not.toContain(third);
    }
    expect([...(await getGates(server, first)), ...(await getGates(server, second))].map((g) => g.status)).toEqual(["open", "open"]);

    expect(await run(["approve", second])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Second\n/) });
    expect((await getGates(server, first))[0]!.status).toBe("open");
    // Only one is left waiting, so there's nothing to choose.
    expect(await run(["approve"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^First\n/) });
  }, 60_000);

  test("agent exit mode maps an answered-gate mismatch to conflict 4 while legacy stays 2", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const id = await send("Fix it");
    await server.waitForGate(id);
    expect((await run(["approve", id])).code).toBe(0);
    expect((await run(["revise", "Smaller", id])).code).toBe(2);
    const agent = await run(["revise", "Smaller", id, "--exit-codes=agent"]);
    expect(agent.code).toBe(4);
    expect(agent.stderr).toContain("isn't waiting for an approval");
  }, 30_000);

  test("when the reply gets lost, says so, and the same answer isn't used twice", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const id = await send("Fix it");
    await server.waitForGate(id);
    let losesReplies = true;
    const proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        const reply = await fetch(`${server.url}${pathname}${search}`, {
          method: req.method,
          headers: { "content-type": "application/json" },
          ...(req.method === "POST" ? { body: await req.text() } : {}),
        });
        return losesReplies && req.method === "POST" ? new Response("", { status: 502 }) : reply;
      },
    });
    cleanups.push(() => proxy.stop(true));
    const approve = ["approve", id, "--note", "Nice", "--server", `http://127.0.0.1:${proxy.port}`];
    expect(await run(approve)).toMatchObject({ code: 2, stderr: expect.stringContaining(`Your answer may have arrived. Check before you answer again: deepfactory follow ${id}`) });
    losesReplies = false;
    await server.waitForEnd(id);
    expect((await getGates(server, id)).map((g) => g.responseNote)).toEqual(["Nice"]);
    expect(await run(approve)).toMatchObject({ code: 0, stdout: expect.stringContaining("Already answered. ✓ Approved: Nice") });
    expect(await run(["revise", "Smaller", id])).toMatchObject({
      code: 2,
      stderr: `${id} isn't waiting for an approval. The last answer was: ✓ Approved: Nice\n`,
    });
  }, 30_000);
});

describe("stages that run at the same time", () => {
  const PARALLEL = FACTORY.replace(/start: \{ to: code \}[\s\S]*/, `x-deepfactory: { parallel: [[api, web]] }
  start: { to: api }
  stages:
    api: { worker: builder, prompt: Build the API., gates: { check: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }, to: web }
    web: { worker: builder, prompt: Build the page., gates: { look: { prompt: Is it good?, outputs: "'approved' or 'revise'" } }, to: ship }
    ship: { worker: foreman, prompt: Ship it., to: end }
`);

  async function connectParallel() {
    const connected = await connect(PARALLEL);
    for (const stage of ["api", "web"]) connected.host.writeTo(stage, `${stage}.txt`);
    return connected;
  }

  test("each wait for an approval, and the second can be answered first", async () => {
    const { host, server } = await connectParallel();
    const id = await send("Build it");
    const watching = start(["follow", id, "--wait"]);
    await server.waitForGates(id, ["check", "look"]);

    for (const args of [["approve"], ["approve", id], ["revise", "Smaller", id]]) {
      const { code, stderr } = await run(args);
      expect(code).toBe(2);
      expect(stderr).toContain(`2 approvals are open on ${id}. Say which with --stage:`);
      for (const stage of ["api", "web"]) {
        expect(stderr).toContain(
          `${stage}: Is it good?\n  deepfactory approve ${id} --stage ${stage}\n  deepfactory revise "<what to change>" ${id} --stage ${stage}\n`,
        );
      }
    }
    expect(await run(["approve", id, "--stage", "shop"])).toMatchObject({
      code: 2,
      // Whichever asked first comes first.
      stderr: expect.stringMatching(new RegExp(`^'shop' on ${id} isn't waiting for an approval. These are: (api, web|web, api).\n$`)),
    });
    expect((await getGates(server, id)).map((gate) => gate.status)).toEqual(["open", "open"]);

    expect(await run(["approve", id, "--stage", "web"])).toMatchObject({ code: 0, stdout: expect.stringContaining("✓ Approved") });
    expect((await getGates(server, id)).map((gate) => [gate.stageName, gate.status]).sort()).toEqual([
      ["api", "open"],
      ["web", "answered"],
    ]);
    expect(await run(["approve", id, "--stage", "web"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Already answered.") });

    // Only one is left, so nobody has to say which. It runs again and asks again.
    expect(await run(["revise", "Smaller", id])).toMatchObject({ code: 0 });
    await host.waitForStage("api", 2);
    expect(host.promptFor("api")).toContain("Smaller");
    await server.waitForGates(id, ["check"]);
    expect(await run(["approve", "--stage", "api"])).toMatchObject({ code: 0 });

    const { code, stdout } = await watching.ended;
    expect(code).toBe(0);
    expect(host.started().sort()).toEqual(["api", "api", "ship", "web"]);
    // Either can finish first, so its last words may still be between its name and the question.
    expect(withoutWarning(stdout)).toMatch(
      /\nWeb\n(?: {2}web finished\n)?\nNeeds approval: Is it good\?\n✓ Approved\n\nApi\n\nNeeds approval: Is it good\?\n↺ Changes requested: Smaller\n/,
    );
  }, 60_000);

  test("without a terminal, stop at every approval that's open and say how to answer each", async () => {
    const { server } = await connectParallel();
    const id = await send("Build it");
    await server.waitForGates(id, ["check", "look"]);
    const both = await run(["follow", id]);
    expect(both).toMatchObject({ code: 3, stdout: expect.stringContaining("Waiting for 2 approvals.") });
    expect(both.stdout).toContain(`deepfactory approve ${id} --stage api\n`);
    expect(both.stdout).toContain(`deepfactory approve ${id} --stage web\n`);
    const approvals = [{ stage: "api", question: "Is it good?" }, { stage: "web", question: "Is it good?" }];
    const json = await run(["follow", id, "--json"]);
    expect(json.code).toBe(3);
    const listed = JSON.parse(json.stdout) as { state: string; approvals: Array<{ stage: string }> };
    expect(listed.state).toBe("approval");
    expect(listed.approvals.sort((a, b) => a.stage.localeCompare(b.stage))).toEqual(approvals);

    await run(["approve", id, "--stage", "web"]);
    const one = await run(["follow", id]);
    expect(one).toMatchObject({ code: 3, stdout: expect.stringContaining(`deepfactory approve ${id}\n`) });
    await run(["approve", id]);
    expect(await run(["follow", id])).toMatchObject({ code: 0 });
  }, 60_000);

  test("one asks while the other works, and a message only goes to the agent it's for", async () => {
    const { host, server } = await connectParallel();
    for (const stage of ["api", "web"]) host.hold(stage);
    const id = await send("Build it");
    await Promise.all([host.waitForStage("api"), host.waitForStage("web")]);
    expect(await run(["reply", "Keep it small", id])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`Several agents are working on ${id}. Say which with --stage: `),
    });

    host.release("api");
    await server.waitForGates(id, ["check"]);
    // The other one can ask at any moment, so the commands name the stage.
    expect(await run(["follow", id])).toMatchObject({
      code: 3,
      stdout: expect.stringContaining(`deepfactory approve ${id} --stage api\n`),
    });
    expect(await run(["reply", "Looks good", id])).toMatchObject({ code: 2, stderr: expect.stringContaining("is waiting for an approval") });
    expect(await run(["reply", "Looks good", id, "--stage", "api"])).toMatchObject({
      code: 2,
      stderr: `No agent is working on 'api' in ${id}. These are: web.\n`,
    });
    expect(await run(["reply", "Use the new colours", id, "--stage", "web"])).toMatchObject({ code: 0 });
    host.release("web");
    await server.waitForGates(id, ["check", "look"]);
    expect((await run(["follow", id])).stdout).toContain("> Use the new colours");
  }, 60_000);
});

describe("reply", () => {
  test("reaches the agent that's working, and shows up where someone watches", async () => {
    const { host, server } = await connect();
    host.hold("code");
    const id = await send("Fix it");
    await host.waitForStage("code");
    const watching = start(["follow", id]);
    expect(await run(["reply", "Keep it small"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Sent. The agent reads it when it finishes what it's doing now."),
    });
    host.release("code");
    expect((await watching.ended).stdout).toContain("> Keep it small");
    expect(host.promptFor("")).toContain("Keep it small");

    await server.waitForEnd(id);
    expect(await run(["reply", "One more", id])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`${id} has ended, so it can't take a message.`),
    });
  }, 30_000);

  test("isn't mistaken for an answer", async () => {
    const { server } = await connect(WITH_APPROVAL);
    const id = await send("Fix it");
    await server.waitForGate(id);
    expect(await run(["reply", "Looks good"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`deepfactory approve ${id}\n  deepfactory revise "<what to change>" ${id}\n`),
    });
    expect((await getGates(server, id))[0]!.status).toBe("open");
  }, 30_000);

  test("carries on with a finished run that isn't part of a Blueprint", async () => {
    const { host, server } = await connect();
    const id = await server.startRun("alone", { opensPr: false });
    await server.waitForRun(id, "succeeded");
    expect(await run(["reply", "And the tests", id])).toMatchObject({ code: 0, stdout: expect.stringContaining("Sent.\n") });
    expect(await run(["follow", id])).toMatchObject({ code: 0, stdout: expect.stringContaining("> And the tests") });
    expect(host.promptFor("")).toContain("And the tests");
  }, 30_000);
});

describe("stop", () => {
  test("ends the whole task, also at an approval", async () => {
    const { host, server } = await connect(WITH_APPROVAL);
    host.hold("code");
    const working = await send("Working");
    await host.waitForStage("code");
    expect(await run(["stop"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Stopped.") });
    expect(await server.waitForEnd(working)).toMatchObject({ status: "cancelled" });
    // Wait for the run's cancellation cleanup to settle too; until then a second stop sees the
    // task as still stopping rather than stopped.
    const [cancelledRun] = await server.listRuns(working);
    await server.waitForRun(cancelledRun!.id, "cancelled");
    expect(await run(["stop", working])).toMatchObject({ code: 0, stdout: "Already stopped.\n" });

    host.release("code");
    const waiting = await send("Waiting");
    await server.waitForGate(waiting);
    expect(await run(["stop", "--json"])).toMatchObject({ code: 0, stdout: expect.stringContaining('"result": "stopped"') });
    expect(await run(["approve", waiting])).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't waiting") });
    expect(host.started()).not.toContain("ship");
  }, 30_000);

  test("never guesses between several, and leaves finished work alone", async () => {
    const { host, server } = await connect(FACTORY);
    const done = await send("Done");
    await server.waitForEnd(done);
    expect(await run(["stop", done])).toMatchObject({ code: 2, stderr: `${done} has already ended.\n` });
    host.hold("code");
    const ids = [await send("First"), await send("Second")];
    expect(await run(["stop"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(`2 are going on for ${basename(host.remote, ".git")}. Say which: deepfactory stop <id>`),
    });
    const alone = await server.startRun("code", { opensPr: false });
    await server.waitForRun(alone, "running");
    expect(await run(["stop", alone])).toMatchObject({ code: 0 });
    await server.waitForRun(alone, "cancelled");
    host.release("code");
    for (const id of ids) expect(await server.waitForEnd(id)).toMatchObject({ status: "completed" });
  }, 30_000);
});

test("refuses what it doesn't understand, before anything is sent", async () => {
  const { server } = await connect(WITH_APPROVAL);
  const id = await send("Fix it");
  await server.waitForGate(id);
  for (const [args, message] of [
    [["revise"], "Usage:"],
    [["revise", id], "Usage:"],
    [["revise", "add", "tests"], "Put the text in quotes."],
    [["reply", " "], "Usage:"],
    [["approve", "looks good"], "isn't an id"],
    [["approve", "task-nope"], "There's no task-nope on local."],
    [["approve", id, "--note"], "--note needs a value"],
    [["approve", id, "--no-resume"], "has no --no-resume"],
    [["stop", id, id], "Usage:"],
  ] as Array<[string[], string]>) {
    expect(await run(args)).toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
  }
  expect((await getGates(server, id))[0]!.status).toBe("open");
}, 30_000);
