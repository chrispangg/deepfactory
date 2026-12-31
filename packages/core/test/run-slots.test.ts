import { describe, expect, test } from "bun:test";
import type { RunRecord } from "@deepagentsdk/factory-protocol";
import { RunSlots, type RunSlot } from "../src/run-slots.ts";

/** Asks for a place and notes it in `order` when it comes. */
function ask(slots: RunSlots, name: string, order: string[]): Promise<RunSlot | null> {
  return slots.take().then((slot) => {
    order.push(name);
    if (slot) slot.runId = name;
    return slot;
  });
}

describe("RunSlots", () => {
  test("serves whoever asked first", async () => {
    const slots = new RunSlots(1);
    const order: string[] = [];
    const first = ask(slots, "first", order);
    const second = ask(slots, "second", order);
    const third = ask(slots, "third", order);
    (await first)!.release();
    (await second)!.release();
    await third;
    expect(order).toEqual(["first", "second", "third"]);
  });

  test("lends a waiting parent's place to its child runs only", async () => {
    const slots = new RunSlots(1);
    const order: string[] = [];
    const parent = await ask(slots, "parent", order);
    expect(slots.takeLent()).toBeNull();
    const other = ask(slots, "other", order);

    await slots.whileWaiting("parent", async () => {
      expect(slots.waitingRunIds).toEqual(["parent"]);
      const child = slots.takeLent()!;
      expect(slots.takeLent()).toBeNull();
      child.release();
      await Bun.sleep(1);
      expect(order).toEqual(["parent"]);
    });
    expect(slots.waitingRunIds).toEqual([]);

    parent!.release();
    await other;
    expect(order).toEqual(["parent", "other"]);
  });

  test("a parent that carries on before its child ends keeps others waiting for both", async () => {
    const slots = new RunSlots(1);
    const order: string[] = [];
    const parent = await ask(slots, "parent", order);
    const child = await slots.whileWaiting("parent", async () => slots.takeLent()!);
    const other = ask(slots, "other", order);
    parent!.release();
    await Bun.sleep(1);
    expect(order).toEqual(["parent"]);
    child.release();
    await other;
  });

  test("one repo gets half of the places, and others go past it in the line", async () => {
    const slots = new RunSlots(5);
    const order: string[] = [];
    const askFor = (name: string, repo?: string) =>
      slots.take(undefined, repo).then((slot) => {
        order.push(name);
        slot!.runId = name;
        return slot!;
      });
    const first = askFor("a1", "a");
    for (const name of ["a2", "a3", "a4"]) void askFor(name, "a");
    void askFor("b1", "b");
    void askFor("server");
    await Bun.sleep(1);
    expect(order).toEqual(["a1", "a2", "b1", "server"]);
    (await first).release();
    await Bun.sleep(1);
    expect(order).toEqual(["a1", "a2", "b1", "server", "a3"]);
  });

  test("a repo always gets one place, and its waiting parent lends that to a child", async () => {
    const slots = new RunSlots(1);
    const parent = (await slots.take(undefined, "a"))!;
    parent.runId = "parent";
    await slots.whileWaiting("parent", async () => {
      const child = slots.takeLent()!;
      const fullRepos: string[][] = [];
      await slots.fill(child, async (full) => {
        fullRepos.push(full);
        return { id: "child", definitionSource: { codeForge: "github", owner: "A", name: "a" } } as unknown as RunRecord;
      });
      expect(fullRepos).toEqual([[]]);
      expect(child.repo).toBe("github/a/a");
    });
  });

  test("tells whoever looks for a run which repos have their share", async () => {
    const slots = new RunSlots(4);
    const take = async (repo: string) => ((await slots.take(undefined, repo))!.runId = crypto.randomUUID());
    await take("a");
    await take("b");
    const look = async () => {
      const slot = (await slots.take())!;
      let full: string[] = [];
      await slots.fill(slot, async (repos) => {
        full = repos;
        return null;
      });
      slot.release();
      return full;
    };
    expect(await look()).toEqual([]);
    await take("a");
    expect(await look()).toEqual(["a"]);
  });

  test("a repo whose parents carry on beside their children takes no places from others", async () => {
    const slots = new RunSlots(2);
    const parent = (await slots.take(undefined, "a"))!;
    parent.runId = "parent";
    await slots.whileWaiting("parent", async () => {
      const child = slots.takeLent()!;
      child.runId = "child";
      child.repo = "a";
    });
    expect(await Promise.race([slots.take(undefined, "b"), Bun.sleep(20)])).toBeTruthy();
  });

  test("someone who leaves the line is skipped", async () => {
    const slots = new RunSlots(1);
    const first = (await slots.take())!;
    const leaving = new AbortController();
    const left = slots.take(leaving.signal);
    const next = slots.take();
    leaving.abort();
    expect(await left).toBeNull();
    first.release();
    first.release();
    expect(await next).not.toBeNull();
    expect(await slots.take(AbortSignal.abort())).toBeNull();
  });
});
