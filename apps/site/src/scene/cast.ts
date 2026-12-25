import { ConeGeometry, Group, Mesh, Object3D, PointLight, type Scene, SphereGeometry, SpotLight } from "three";
import type { Stage } from "../player";
import { CAT, GATE, LEVER, STATION, TRACK } from "./hall";
import { block, glowing, hazeMaterial, inkMaterial, Parts, pipe } from "./ink";
import { mix } from "./math";

export const SHEETS = 13;

/** Angles of a lamp's two arms and head. All of them lean towards the rails. */
const ASLEEP = [-0.42, 1.5, 0.95] as const;
const AWAKE = [0.12, 0.86, -0.72] as const;

/** One agent: a desk lamp that only wakes up to work. */
export function addLamp(scene: Scene, stage: Stage, nod: number) {
  const ink = inkMaterial();
  const elbow = { rz: Math.PI / 2 };
  const base = new Group();
  base.position.set(STATION[stage], 0, -1.55);
  base.add(new Parts().add(pipe(0.52, 0.16, 18), 0.9, 0, 0.08).add(pipe(0.12, 0.3, 10), 0.6, 0, 0.25).mesh(ink));
  const lower = new Group();
  lower.position.y = 0.36;
  lower.add(
    new Parts()
      .add(block(0.12, 1.3, 0.12), 1, -0.09, 0.65)
      .add(block(0.12, 1.3, 0.12), 1, 0.09, 0.65)
      .add(pipe(0.17, 0.36, 12), 0.5, 0, 1.3, 0, elbow)
      .mesh(ink),
  );
  const upper = new Group();
  upper.position.y = 1.3;
  upper.add(new Parts().add(block(0.12, 1.25, 0.12), 1, 0, 0.62).add(pipe(0.14, 0.3, 12), 0.5, 0, 1.25, 0, elbow).mesh(ink));
  const head = new Group();
  head.position.y = 1.25;
  const shade = new Parts().add(pipe(0.58, 0.62, 18, 0.2), 0.95, 0, 0.36).add(pipe(0.2, 0.2, 12), 0.6, 0, 0.76).mesh(ink);
  shade.rotation.x = Math.PI;
  const bulb = new Parts().add(new SphereGeometry(0.3, 12, 8), 1).mesh(glowing(1), { cast: false });
  bulb.position.y = -0.56;
  const haze = hazeMaterial(0);
  const beam = new Mesh(new ConeGeometry(1.9, 2.5, 28, 1, true), haze.material);
  beam.position.y = -1.75;
  beam.renderOrder = 6;
  const light = new SpotLight("#ffffff", 0, 11, 0.98, 0.55, 0.7);
  light.position.y = -0.3;
  const aim = new Object3D();
  aim.position.y = -3;
  light.target = aim;
  head.add(shade, bulb, beam, light, aim);
  upper.add(head);
  lower.add(upper);
  base.add(lower);
  scene.add(base);

  return {
    x: STATION[stage],
    /** From 0, asleep, to 1. */
    on: 0,
    /** Shakes its head at a failed check, from 1 down to 0. */
    shake: 0,
    pose(clock: number, isAwake: boolean) {
      const busy = this.on * Math.sin(clock * 11 + nod) * 0.05;
      const lean = Math.max(this.on, this.shake > 0 ? 0.9 : 0);
      const angle = (i: 0 | 1 | 2) => mix(ASLEEP[i], AWAKE[i], lean);
      lower.rotation.x = angle(0) + busy * 0.5;
      upper.rotation.x = angle(1) + busy;
      head.rotation.x = angle(2) + busy * 1.5 + (isAwake ? 0 : Math.sin(clock * 1.2 + nod) * 0.04);
      base.rotation.y = this.on * Math.sin(clock * 2.3 + nod) * 0.22 + Math.sin(this.shake * 26) * 0.4 * this.shake;
    },
    shine(glow: number) {
      light.intensity = glow * 19;
      haze.strength.value = glow * 0.3;
      bulb.material.emissiveIntensity = glow;
    },
  };
}
export type Lamp = ReturnType<typeof addLamp>;

/** A bar across the rails, a beacon, and a lever for you. */
export function addGate(scene: Scene) {
  const frame = new Parts()
    .add(block(0.5, 1.5, 0.5), 0.6, GATE, 0.75, TRACK - 1.25)
    .add(block(0.4, 0.9, 0.4), 0.6, GATE, 0.45, TRACK + 1.45)
    .add(block(0.7, 0.7, 0.5), 0.75, LEVER.x, 0.35, LEVER.z - 0.75)
    .add(block(0.1, 0.05, 0.4), 0, LEVER.x, 0.71, LEVER.z - 0.75)
    .mesh(inkMaterial());
  const bar = new Group();
  bar.position.set(GATE, 1.25, TRACK - 1.25);
  const stripes = new Parts();
  for (let i = 0; i < 7; i++) stripes.add(block(0.18, 0.28, 0.4), 1, 0, 0, 0.3 + i * 0.4, { signal: i % 2 ? 0 : 1 });
  bar.add(stripes.mesh(glowing(0.45)));
  const beacon = new Parts().add(pipe(0.22, 0.42, 12, 0.16), 1, 0, 0, 0, { signal: 1 }).mesh(glowing(0.1));
  beacon.position.set(GATE, 1.72, TRACK - 1.25);
  const alarm = new PointLight("#ffffff", 0, 9, 1);
  alarm.position.set(GATE, 2.2, TRACK - 0.6);
  const lever = new Group();
  lever.position.set(LEVER.x, 0.7, LEVER.z - 0.75);
  lever.add(
    new Parts()
      .add(block(0.09, 0.8, 0.09), 1, 0, 0.4)
      .add(new SphereGeometry(0.17, 10, 8), 1, 0, 0.84, 0, { signal: 1 })
      .mesh(glowing(0.4)),
  );
  scene.add(frame, bar, beacon, alarm, lever);
  return { bar, beacon, alarm, lever };
}

/** The cart, and the work it carries. */
export function addCart(scene: Scene) {
  const ink = inkMaterial();
  /** The work itself. It glows while the power is out, because it's saved. */
  const saved = glowing(0);
  const cart = new Group();
  cart.position.set(-14, 0, TRACK);
  cart.add(new Parts().add(block(1.5, 0.2, 1.1), 0.75, 0, 0.36).add(block(0.16, 0.36, 1.1), 0.5, -0.7, 0.55).mesh(ink));
  const wheels = [-0.45, 0.45].flatMap((x) =>
    [-0.42, 0.42].map((z) => {
      const wheel = new Parts()
        .add(pipe(0.19, 0.12, 12), 0.9, 0, 0, 0, { rx: Math.PI / 2 })
        .add(block(0.3, 0.05, 0.14), 0.1)
        .mesh(ink);
      wheel.position.set(x, 0.2, z);
      return wheel;
    }),
  );
  const crate = new Parts().add(block(0.95, 0.55, 0.8), 0.9, 0, 0.74).add(block(0.97, 0.1, 0.82), 0.4, 0, 0.74).mesh(saved);
  const drawing = new Parts().add(pipe(0.1, 0.95, 10), 1, 0, 1.1, 0.12, { rz: Math.PI / 2 }).mesh(saved);
  const sheets = Array.from({ length: SHEETS }, (_, i) =>
    new Parts().add(block(0.8 - (i % 3) * 0.06, 0.075, 0.66), i % 2 ? 0.55 : 1, 0, 1.08 + i * 0.09, -0.02).mesh(saved),
  );
  const lantern = new PointLight("#ffffff", 0, 7, 1.1);
  lantern.position.set(0, 1.9, 0.9);
  // Goes up when the work has stopped and needs you.
  const flag = new Group();
  flag.position.set(-0.7, 0.5, 0.4);
  // Faces the camera.
  flag.rotation.y = -Math.PI / 5;
  flag.add(
    new Parts()
      .add(block(0.1, 3, 0.1), 1, 0, 1.5)
      .add(block(1.1, 0.7, 0.06), 1, 0.6, 2.65, 0, { signal: 1 })
      .mesh(glowing(0.9)),
  );
  cart.add(...wheels, crate, drawing, ...sheets, lantern, flag);
  scene.add(cart);
  return { cart, wheels, drawing, sheets, saved, lantern, flag };
}

/** You, with a cap and a torch. */
export function addYou(scene: Scene) {
  const bright = glowing(0.95);
  const you = new Group();
  const trunk = new Group();
  trunk.add(
    new Parts()
      .add(block(0.66, 0.78, 0.42), 1, 0, 1.08)
      .add(block(0.68, 0.12, 0.44), 0, 0, 0.8)
      .add(block(0.5, 0.46, 0.46), 1, 0, 1.72)
      .add(block(0.6, 0.2, 0.56), 1, 0, 2, 0, { signal: 1 })
      .add(block(0.5, 0.06, 0.3), 1, 0, 1.92, 0.38, { signal: 1 })
      .add(block(0.08, 0.12, 0.02), 0, -0.11, 1.72, 0.24)
      .add(block(0.08, 0.12, 0.02), 0, 0.11, 1.72, 0.24)
      .mesh(bright),
  );
  const limb = (x: number, y: number, width: number, height: number, tone: number) => {
    const joint = new Group();
    joint.position.set(x, y, 0);
    joint.add(new Parts().add(block(width, height, width + 0.03), tone, 0, -height / 2).mesh(bright));
    you.add(joint);
    return joint;
  };
  const legs = [limb(-0.16, 0.74, 0.24, 0.74, 0.5), limb(0.17, 0.74, 0.24, 0.74, 0.5)] as const;
  const arms = [limb(-0.44, 1.42, 0.19, 0.64, 1), limb(0.44, 1.42, 0.19, 0.64, 1)] as const;
  arms[1].add(new Parts().add(pipe(0.08, 0.36, 8, 0.06), 1, 0, -0.66, 0.16, { rx: -Math.PI / 2 }).mesh(inkMaterial()));
  const torch = new SpotLight("#ffffff", 14, 9, 0.55, 0.5, 0.9);
  torch.position.set(0.38, 0.95, 0.4);
  torch.target.position.set(0.3, 0, 4);
  you.add(trunk, torch, torch.target);
  you.position.set(-5.6, 0, 3.6);
  you.rotation.y = Math.PI * 0.8;
  scene.add(you);
  return { you, trunk, legs, arms, torch };
}

export function addCat(scene: Scene) {
  const fur = 0.12;
  const cat = new Group();
  cat.position.copy(CAT);
  cat.add(new Parts().add(block(0.85, 0.34, 0.42), fur, 0, 0.17).mesh(glowing(0.1)));
  const head = new Group();
  head.position.set(-0.42, 0.32, 0.12);
  const eyes = new Parts()
    .add(block(0.05, 0.05, 0.02), 1, -0.08, 0.02, 0.15)
    .add(block(0.05, 0.05, 0.02), 1, 0.08, 0.02, 0.15)
    .mesh(glowing(1), { cast: false });
  head.add(
    new Parts()
      .add(block(0.32, 0.28, 0.28), fur)
      .add(block(0.08, 0.12, 0.08), fur, -0.1, 0.19)
      .add(block(0.08, 0.12, 0.08), fur, 0.1, 0.19)
      .mesh(inkMaterial()),
    eyes,
  );
  const tail = new Group();
  tail.position.set(0.42, 0.1, 0.1);
  tail.add(new Parts().add(block(0.5, 0.1, 0.1), fur, 0.22).mesh(inkMaterial()));
  cat.add(head, tail);
  scene.add(cat);
  return { head, tail, eyes };
}
