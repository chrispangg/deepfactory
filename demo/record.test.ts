import { expect, test } from "bun:test";
import { join } from "node:path";
import { record } from "./record";
import { pack, type Recording, unpack } from "./recording";

const saved = unpack(await Bun.file(join(import.meta.dir, "recording.json")).json());

test("the recorder still works, and the saved recording matches the shop", async () => {
  const fresh = await record({ pace: 0 });

  const approvals = Object.entries(fresh.tapes).map(([name, tape]) => [name, tape.waits.length]);
  expect(Object.fromEntries(approvals)).toEqual({ done: 0, working: 0, approval: 1, revised: 2, added: 0 });
  expect(unpack(JSON.parse(pack(fresh)))).toEqual(fresh);

  // If this fails, `demo/shop` or the API changed. Run `bun run demo:record`.
  for (const path of ["/api/factory", "/api/v1/factory/files"]) expect(saved.shared[path]).toEqual(fresh.shared[path]);
  const listAgents = ({ tapes }: Recording) => Object.values(tapes).map((tape) => tape.frames.at(-1)!.item.agents);
  expect(listAgents(saved)).toEqual(listAgents(fresh));
}, 60_000);

test("the saved recording holds nothing from the machine that made it", () => {
  expect(JSON.stringify(saved)).not.toMatch(/\/(?:tmp|home|Users|private|var\/folders)\//);
});
