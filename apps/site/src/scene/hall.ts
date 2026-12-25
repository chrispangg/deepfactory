import {
  BufferAttribute,
  CanvasTexture,
  Group,
  Mesh,
  NearestFilter,
  PlaneGeometry,
  type Scene,
  SphereGeometry,
  Vector3,
} from "three";
import type { Stage } from "../player";
import { block, glowing, hazeMaterial, inkMaterial, Parts, pipe } from "./ink";

export const HALL = { left: -15, right: 15, back: -5.2, front: 5 };
export const STATION: Record<Stage, number> = { plan: -8.6, build: 0.9, check: 6.3, handoff: 11.2 };
/** Where the cart's rails run, across the hall. */
export const TRACK = 0.3;
export const GATE = -3.7;
/** Where you stand to use things. */
export const LEVER = new Vector3(GATE + 0.5, 0, 2.5);
export const INBOX = new Vector3(-13.2, 0, 2.9);
export const SWITCH = new Vector3(-12.7, 0, -1.7);
export const CAT = new Vector3(STATION.handoff - 0.5, 1.3, -4);

const WALL = 4.6;
const WINDOWS = [-11.6, -6.4, -1.4, 3.6, 8.6, 13];
const RACK = -12.6;
/** The knife switch stands at the open end of the hall. */
const SWITCH_AT = new Vector3(-14, 0, -1.8);
const FLOOR_FACE = 0.05;
const LENGTH = HALL.right - HALL.left;

/** Where you can't walk, as `[left, right, back, front]`. */
export const SOLID: Array<[number, number, number, number]> = [
  [HALL.left, HALL.right, HALL.back, -2.9],
  ...Object.values(STATION).map((x): [number, number, number, number] => [x - 0.6, x + 0.6, -2.2, -1]),
  [GATE - 0.4, GATE + 0.4, TRACK - 1.6, TRACK + 1.8],
  [LEVER.x - 0.5, LEVER.x + 0.5, LEVER.z - 1.1, LEVER.z - 0.4],
  [INBOX.x - 0.7, INBOX.x + 0.7, INBOX.z + 0.4, INBOX.z + 1.8],
  [SWITCH_AT.x - 0.5, SWITCH_AT.x + 0.5, SWITCH_AT.z - 0.85, SWITCH_AT.z + 0.85],
];

/** Words in the headline's typeface. They lie on the floor unless they're turned. */
function paint(text: string, size: number) {
  const tile = document.createElement("canvas");
  const pen = tile.getContext("2d")!;
  const font = '96px "Jersey 15"';
  pen.font = font;
  tile.width = pen.measureText(text).width + 4;
  tile.height = 72;
  // Resizing a canvas resets its pen.
  pen.font = font;
  pen.fillStyle = "#fff";
  pen.fillText(text, 2, 64);
  const map = new CanvasTexture(tile);
  map.magFilter = map.minFilter = NearestFilter;
  map.generateMipmaps = false;
  const plane = new PlaneGeometry((size * tile.width) / 72, size);
  const data = new Float32Array(plane.getAttribute("position").count * 3);
  for (let i = 0; i < data.length; i += 3) data.set([1, FLOOR_FACE, 0], i);
  plane.setAttribute("ink", new BufferAttribute(data, 3));
  return new Mesh(plane, inkMaterial({ map, alphaTest: 0.5, emissive: "#ffffff", emissiveIntensity: 1 }));
}

function addShell(hall: Parts) {
  const depth = HALL.front - HALL.back;
  const middle = (HALL.front + HALL.back) / 2;
  const wall = { face: 0.09 };
  const side = { face: 0.08 };
  hall
    .add(block(LENGTH, 0.5, depth), 0.62, 0, -0.25, middle, { face: FLOOR_FACE })
    .add(block(LENGTH + 0.6, 1.1, depth + 0.6), 0.3, 0, -1.06, middle)
    .add(block(LENGTH, 1.7, 0.35), 0.5, 0, 0.85, HALL.back, wall)
    .add(block(LENGTH, 0.7, 0.35), 0.5, 0, WALL - 0.35, HALL.back, wall);
  let from = HALL.left;
  for (const x of [...WINDOWS, HALL.right + 1.1]) {
    const to = x - 1.1;
    const height = WALL - 2.4;
    if (to > from) hall.add(block(to - from, height, 0.35), 0.5, (from + to) / 2, 1.7 + height / 2, HALL.back, wall);
    from = x + 1.1;
  }
  for (const x of WINDOWS) {
    hall
      .add(block(0.1, 2.2, 0.12), 0.4, x, 2.8, HALL.back)
      .add(block(2.2, 0.1, 0.12), 0.4, x, 2.8, HALL.back)
      .add(block(2.5, 0.12, 0.6), 0.6, x, 1.68, HALL.back + 0.1);
  }
  // The end wall, with the door the work leaves by.
  hall
    .add(block(0.35, WALL, 4.1), 0.5, HALL.right, WALL / 2, HALL.back + 2.05, side)
    .add(block(0.35, WALL, 3.4), 0.5, HALL.right, WALL / 2, HALL.front - 1.7, side)
    .add(block(0.35, WALL - 2.3, 2.7), 0.5, HALL.right, 2.3 + (WALL - 2.3) / 2, TRACK, side)
    .add(block(0.5, 0.24, 3), 0.9, HALL.right - 0.1, 2.36, TRACK)
    .add(block(0.5, 2.3, 0.22), 0.9, HALL.right - 0.1, 1.15, TRACK - 1.4)
    .add(block(0.5, 2.3, 0.22), 0.9, HALL.right - 0.1, 1.15, TRACK + 1.4);
  hall
    .add(pipe(0.13, LENGTH, 8), 0.7, 0, 4, HALL.back + 0.42, { rz: Math.PI / 2 })
    .add(pipe(0.09, LENGTH, 8), 0.4, 0, 3.74, HALL.back + 0.36, { rz: Math.PI / 2 });
  for (const x of [-14, -9, -3.9, 1.1, 6.1, 11]) hall.add(block(0.3, WALL, 0.3), 0.75, x, WALL / 2, HALL.back + 0.26);
  for (const z of [-0.42, 0.42]) hall.add(block(LENGTH - 0.2, 0.09, 0.1), 1, 0, 0.05, TRACK + z);
  for (let x = HALL.left + 0.6; x < HALL.right; x += 0.95) hall.add(block(0.24, 0.05, 1.3), 0.26, x, 0.025, TRACK);
}

function addPlanning(hall: Parts, x: number) {
  hall
    .add(block(2.3, 0.1, 1.5), 0.95, x - 1.7, 1.45, -3.6, { rx: 0.6 })
    .add(block(0.12, 1.3, 0.12), 0.4, x - 2.6, 0.65, -3.8)
    .add(block(0.12, 1.3, 0.12), 0.4, x - 0.8, 0.65, -3.8)
    .add(block(1.5, 0.02, 0.9), 0.4, x - 1.7, 1.52, -3.58, { rx: 0.6 })
    .add(block(0.9, 0.75, 0.04), 1, x + 0.35, 2.6, HALL.back + 0.22)
    .add(block(0.7, 0.75, 0.04), 1, x + 0.45, 1.5, HALL.back + 0.22)
    .add(block(0.8, 0.5, 0.6), 0.45, x + 1.5, 0.25, -4.2);
  for (let i = 0; i < 5; i++) {
    const column = i % 3;
    hall.add(pipe(0.1, 1.1 + column * 0.16, 8), 1, x + 1.3 + column * 0.2, 0.65, i > 2 ? -4.08 : -4.3);
  }
}

function addBuilding(hall: Parts, x: number) {
  hall
    .add(block(3.4, 0.14, 1.2), 0.85, x - 0.1, 1.05, -3.7)
    .add(block(3.2, 0.95, 1), 0.36, x - 0.1, 0.5, -3.7)
    .add(pipe(0.12, 2, 8), 0.8, x - 1.2, 2, -3.9)
    .add(block(0.7, 0.6, 0.9), 0.7, x - 1.2, 2.7, -3.6)
    .add(pipe(0.07, 0.8, 8), 1, x - 1.2, 2.1, -3.4)
    .add(block(0.8, 0.1, 0.7), 0.6, x - 1.2, 1.4, -3.5)
    .add(block(0.5, 0.42, 0.42), 0.9, x + 0.9, 1.33, -3.6, { ry: 0.3 });
  for (let i = 0; i < 4; i++) {
    hall
      .add(block(0.09, 0.62 - (i % 2) * 0.2, 0.05), 1, x + 0.05 + i * 0.34, 1.9, HALL.back + 0.5)
      .add(block(0.24, 0.16, 0.06), 0.6, x + 0.05 + i * 0.34, 2.2, HALL.back + 0.5);
  }
}

function addChecking(hall: Parts, x: number) {
  hall
    .add(block(2.6, 2.1, 0.7), 0.55, x - 0.4, 1.05, -4.4)
    .add(block(2.7, 0.12, 0.8), 0.8, x - 0.4, 2.14, -4.4);
  for (let i = 0; i < 3; i++) {
    hall
      .add(pipe(0.32, 0.08, 18), 1, x - 1.2 + i * 0.8, 1.55, -4.02, { rx: Math.PI / 2 })
      .add(block(0.05, 0.26, 0.04), 0, x - 1.2 + i * 0.8, 1.62, -3.96, { rz: i - 0.8 });
  }
  for (let i = 0; i < 6; i++) hall.add(block(0.2, 0.2, 0.06), i % 2 ? 1 : 0.2, x - 1.4 + i * 0.4, 0.8, -4.03);
}

function addHandingOff(hall: Parts, x: number) {
  hall
    .add(block(1.9, 1.3, 1.2), 0.75, x - 0.5, 0.65, -4)
    .add(block(1.3, 0.1, 0.9), 1, x - 0.5, 1.02, -3.2, { rx: 0.25 })
    .add(block(1.5, 0.06, 0.1), 0.1, x - 0.5, 1.12, -3.4);
  for (const [at, y, z, size] of [[13.4, 0.45, -4.1, 0.9], [13.5, 1.2, -4.1, 0.6], [12.6, 0.3, -3.3, 0.6]] as const) {
    hall.add(block(size, size, size), 0.8, at, y, z).add(block(size + 0.02, size + 0.02, 0.14), 0.4, at, y, z);
  }
}

/** Builds everything that never moves, and hands back the lights that do. */
export function buildHall(scene: Scene, name: string) {
  const ink = inkMaterial();
  const hall = new Parts();
  addShell(hall);
  addPlanning(hall, STATION.plan);
  addBuilding(hall, STATION.build);
  addChecking(hall, STATION.check);
  addHandingOff(hall, STATION.handoff);
  // The server that runs it all, the inbox with its bell, and the pedestal of the knife switch.
  hall.add(block(1.7, 3.1, 1.2), 0.3, RACK, 1.55, -4.2);
  for (let i = 0; i < 7; i++) hall.add(block(1.44, 0.3, 0.08), 0.62, RACK, 0.42 + i * 0.4, -3.58);
  hall
    .add(block(1.1, 1.05, 1.2), 0.65, INBOX.x, 0.52, INBOX.z + 1.1)
    .add(block(0.9, 0.08, 0.8), 1, INBOX.x, 1.12, INBOX.z + 1.05, { rx: -0.3 })
    .add(pipe(0.16, 0.16, 12, 0.06), 1, INBOX.x + 0.36, 1.22, INBOX.z + 0.75);
  hall
    .add(block(1, 0.2, 1.7), 0.5, SWITCH_AT.x, 0.1, SWITCH_AT.z)
    .add(block(0.35, 2.5, 1.5), 0.08, SWITCH_AT.x + 0.2, 1.35, SWITCH_AT.z)
    .add(block(0.16, 0.3, 0.7), 1, SWITCH_AT.x - 0.04, 0.95, SWITCH_AT.z)
    .add(block(0.16, 0.3, 0.7), 1, SWITCH_AT.x - 0.04, 2.1, SWITCH_AT.z);
  scene.add(hall.mesh(ink));

  // A roof nobody sees, so that the moon only gets in by the windows.
  const roof = new Parts()
    .add(block(LENGTH + 2, 0.2, 14), 1, 0, WALL + 0.1, HALL.back + 6.9)
    .mesh(inkMaterial({ colorWrite: false, depthWrite: false }));
  scene.add(roof);

  const words = ([
    ["PLAN", STATION.plan, 1.45],
    ["BUILD", STATION.build, 1.45],
    ["CHECK", STATION.check, 1.45],
    ["HAND OFF", STATION.handoff + 0.55, 1.3],
  ] as const).map(([text, x, size]) => {
    const word = paint(text, size);
    word.rotation.x = -Math.PI / 2;
    word.position.set(x, 0.012, 3.4);
    word.receiveShadow = true;
    scene.add(word);
    return word;
  });

  const sign = paint(name.toUpperCase(), 1.75);
  sign.position.set(9.3, WALL + 1.25, HALL.back);
  const posts = new Parts();
  for (let x = 4.7; x < 14.7; x += 2.3) posts.add(block(0.1, 0.5, 0.1), 0.8, x, WALL + 0.25, HALL.back);
  scene.add(sign, posts.mesh(ink, { cast: false }));

  const leds = Array.from({ length: 7 }, (_, i) => {
    const led = new Parts()
      .add(block(0.12, 0.12, 0.06), 1, RACK + 0.52, 0.42 + i * 0.4, -3.5)
      .add(block(0.12, 0.12, 0.06), 1, RACK + 0.3, 0.42 + i * 0.4, -3.5)
      .mesh(glowing(1), { cast: false });
    scene.add(led);
    return led;
  });

  const exit = new Parts().add(block(0.12, 0.5, 2.4), 1).mesh(glowing(0.05));
  exit.position.set(HALL.right - 0.32, 2.85, TRACK);
  scene.add(exit);

  // The switch's blade closes the circuit while it stands up, and hangs open when the power is cut.
  const blade = new Group();
  blade.position.set(SWITCH_AT.x - 0.16, 0.95, SWITCH_AT.z);
  blade.add(
    new Parts()
      .add(block(0.1, 1.5, 0.1), 1, 0, 0.7, -0.22)
      .add(block(0.1, 1.5, 0.1), 1, 0, 0.7, 0.22)
      .add(block(0.16, 0.2, 0.9), 1, 0, 1.5, 0, { signal: 1 })
      .mesh(glowing(0.9)),
  );
  const pilot = new Parts()
    .add(new SphereGeometry(0.2, 10, 8), 1, SWITCH_AT.x + 0.2, 2.75, SWITCH_AT.z, { signal: 1 })
    .mesh(glowing(0));
  scene.add(blade, pilot);

  // Moonlight you can see in the air.
  const haze = hazeMaterial(0.2);
  const drift = new Vector3(7, -17, 18).normalize().multiplyScalar(4.1);
  for (const x of WINDOWS) {
    const shaft = new PlaneGeometry(2.1, 1);
    const corners = shaft.getAttribute("position");
    for (const [i, side] of [-1.05, 1.05].entries()) {
      corners.setXYZ(i, x + side, 3.8, HALL.back);
      corners.setXYZ(i + 2, x + side + drift.x, 3.8 + drift.y, HALL.back + drift.z);
    }
    const beam = new Mesh(shaft, haze.material);
    beam.renderOrder = 5;
    beam.frustumCulled = false;
    scene.add(beam);
  }

  return { leds, exit, sign, words, blade, pilot, haze: haze.strength };
}
