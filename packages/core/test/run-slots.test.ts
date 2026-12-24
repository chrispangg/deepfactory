import { describe, expect, test } from "bun:test";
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
