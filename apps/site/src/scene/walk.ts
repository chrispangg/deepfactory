import { Vector3 } from "three";
import type { addYou } from "./cast";
import { HALL, SOLID, TRACK } from "./hall";
import { clamp, damp } from "./math";

/** The open lane at the front, where nothing is in the way. */
const LANE = 2.7;

const KEYS: Record<string, "up" | "down" | "left" | "right"> = {
  KeyW: "up",
  KeyS: "down",
  KeyA: "left",
  KeyD: "right",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};
/** Up on the screen is away from the camera, which looks across the hall from one corner. */
const WAYS = { up: [1, -1], down: [-1, 1], left: [-1, -1], right: [1, 1] } as const;

const isFree = (x: number, z: number) =>
  x > HALL.left + 0.5 &&
  x < HALL.right - 0.6 &&
  z < HALL.front - 0.35 &&
  SOLID.every(([left, right, back, front]) => x < left - 0.3 || x > right + 0.3 || z < back - 0.3 || z > front + 0.3);

/** Moves you by key, or along a route to a place. */
export function makeWalker({ you, trunk, legs, arms }: ReturnType<typeof addYou>) {
  const held = new Set<keyof typeof WAYS>();
  const speed = new Vector3();
  const wish = new Vector3();
  let route: Vector3[] = [];
  let then: (() => void) | undefined;
  let stride = 0;
  let pull = 0;

  function arrive() {
    const action = then;
    route = [];
    then = undefined;
    action?.();
  }

  return {
    /** Walks somewhere, then does what was asked. */
    walkTo(target: Vector3, action?: () => void) {
      const from = you.position;
      const goal = new Vector3(
        clamp(target.x, HALL.left + 0.6, HALL.right - 0.7),
        0,
        clamp(target.z, HALL.back, HALL.front - 0.4),
      );
      const isAcross = from.z < TRACK !== goal.z < TRACK || Math.abs(from.x - goal.x) > 2.5;
      const isInside = SOLID.some(([l, r, b, f]) => goal.x > l && goal.x < r && goal.z > b && goal.z < f);
      route = [];
      if (isAcross || isInside) {
        if (from.z < LANE - 0.3) route.push(new Vector3(from.x, 0, LANE));
        if (goal.z < LANE - 0.3) route.push(new Vector3(goal.x, 0, LANE));
      }
      route.push(goal);
      then = action;
    },
    press(code: string) {
      const way = KEYS[code];
      if (way) held.add(way);
    },
    release(code: string) {
      const way = KEYS[code];
      if (way) held.delete(way);
    },
    releaseAll: () => held.clear(),
    /** Reaches out with one arm. */
    reach() {
      pull = 1;
    },
    move(dt: number) {
      wish.set(0, 0, 0);
      for (const way of held) wish.add(new Vector3(WAYS[way][0], 0, WAYS[way][1]));
      if (wish.lengthSq()) {
        route = [];
        then = undefined;
      } else if (route[0]) {
        wish.copy(route[0]).sub(you.position).setY(0);
        if (wish.length() < 0.16) {
          wish.set(0, 0, 0);
          route.shift();
          if (!route.length) arrive();
        }
      }
      if (wish.lengthSq()) wish.normalize().multiplyScalar(route.length ? 6.2 : 5.2);
      speed.x = damp(speed.x, wish.x, 14, dt);
      speed.z = damp(speed.z, wish.z, 14, dt);
      const { x, z } = you.position;
      const canGoAcross = isFree(x + speed.x * dt, z);
      if (canGoAcross) you.position.x += speed.x * dt;
      if (isFree(you.position.x, z + speed.z * dt)) you.position.z += speed.z * dt;
      // Stuck on something. Whatever was asked still happens.
      else if (route.length && !canGoAcross) arrive();

      const pace = Math.hypot(speed.x, speed.z);
      if (pace > 0.4) {
        const facing = Math.atan2(speed.x, speed.z);
        const turn = ((facing - you.rotation.y + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
        you.rotation.y += turn * (1 - Math.exp(-14 * dt));
        stride += pace * dt * 2.3;
      }
      const swing = Math.sin(stride) * clamp(pace / 4);
      legs[0].rotation.x = swing * 0.8;
      legs[1].rotation.x = -swing * 0.8;
      arms[0].rotation.x = -swing * 0.7;
      pull = Math.max(0, pull - dt * 1.8);
      arms[1].rotation.x = -0.35 + swing * 0.2 - Math.sin(pull * Math.PI) * 1.2;
      trunk.position.y = Math.abs(Math.cos(stride)) * 0.06 * clamp(pace / 4);
    },
  };
}
