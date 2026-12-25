import { expect, test } from "bun:test";
import { join } from "node:path";
import { unpack } from "../../../demo/recording";
import { runsOf } from "../runs";
import { Player, type RunName, WAKING } from "../src/player";

const recording = unpack(await Bun.file(join(import.meta.dir, "../../../demo/recording.json")).json());
const runs = runsOf(recording);

/** A player that has reached the first moment `isThere` holds. */
function playUntil(name: RunName, isThere: (player: Player) => boolean) {
  const player = new Player(runs);
  player.start(name);
  wait(player, isThere);
  return player;
}

function wait(player: Player, isThere: (player: Player) => boolean) {
  for (let i = 0; i < 2000; i++) {
    if (isThere(player)) return;
    player.tick(0.05);
  }
  throw new Error(`Still in ${player.phase} of ${player.visit.stage}`);
}

function cutAndRestore(player: Player) {
  player.cutPower();
  player.tick(60);
  player.restorePower();
  player.tick(WAKING);
}

const isAt = (phase: string, stage: string) => (player: Player) =>
  player.phase === phase && player.visit.stage === stage;
const isHalfway = (stage: string) => (player: Player) => isAt("work", stage)(player) && player.progress > 0.5;

test("the runs are the ones in the demo's recording", () => {
  expect(runs.approval.request).toBe(recording.tapes.approval.prompt);
  expect(runs.approval.visits.map(({ stage }) => stage)).toEqual(["plan", "build", "check", "build", "check", "handoff"]);
  expect(runs.approval.visits[0]).toMatchObject({ asks: true, answer: "approved" });
});

test("work stops at the gate until the visitor approves", () => {
  const player = playUntil("approval", isAt("ask", "plan"));
  player.tick(3600);
  expect(player.phase).toBe("ask");
  player.approve();
  wait(player, ({ phase }) => phase === "done");
  expect(player.finished).toEqual(["plan", "build", "check", "handoff"]);
});

test("asking for a change plans again, and can be done once", () => {
  const player = playUntil("approval", isAt("ask", "plan"));
  player.revise();
  expect(player.visit.stage).toBe("plan");
  wait(player, isAt("ask", "plan"));
  expect(player.canRevise).toBe(false);
});

test("a stage that's cut short starts again once, and keeps what was finished", () => {
  const player = playUntil("done", isHalfway("build"));
  expect(player.lines).toBeGreaterThan(0);
  player.cutPower();
  expect(player.finished).toEqual(["plan"]);
  expect(player.lines).toBe(0);
  player.restorePower();
  player.tick(WAKING);
  expect(player).toMatchObject({ phase: "work", isSecondAttempt: true, t: 0 });
  expect(player.visit.stage).toBe("build");
  wait(player, isAt("work", "check"));
  expect(player.isSecondAttempt).toBe(false);
});

test("a stage that's cut short twice fails, and trying again starts only that stage", () => {
  const player = playUntil("done", isHalfway("check"));
  cutAndRestore(player);
  wait(player, isHalfway("check"));
  cutAndRestore(player);
  expect(player.phase).toBe("failed");
  expect(player.finished).toEqual(["plan", "build"]);
  player.retry();
  expect(player).toMatchObject({ phase: "work", isSecondAttempt: false });
  expect(player.visit.stage).toBe("check");
});

test("an approval waits through a power cut", () => {
  const player = playUntil("approval", isAt("ask", "plan"));
  player.cutPower();
  player.approve();
  expect(player.phase).toBe("ask");
  player.restorePower();
  player.approve();
  expect(player.phase).toBe("ask");
  player.tick(WAKING);
  player.approve();
  expect(player.phase).toBe("travel");
});

test("between two stages, the next one starts as if nothing happened", () => {
  const player = playUntil("done", (at) => at.phase === "travel" && at.visit.stage === "build");
  cutAndRestore(player);
  expect(player).toMatchObject({ phase: "travel", isSecondAttempt: false });
  wait(player, isAt("work", "build"));
});
