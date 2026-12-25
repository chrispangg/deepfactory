import {
  AmbientLight,
  DirectionalLight,
  OrthographicCamera,
  PCFShadowMap,
  Plane,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type { Player, Stage } from "../player";
import { addCart, addCat, addGate, addLamp, addYou } from "./cast";
import { buildHall, CAT, GATE, HALL, INBOX, LEVER, STATION, SWITCH } from "./hall";
import { type Colors, Printer } from "./ink";
import { runLoop } from "./loop";
import { clamp, damp, ease, mix } from "./math";
import { makeWalker } from "./walk";

export type Spot = "inbox" | "gate" | "switch" | "cat";

interface Options {
  player: Player;
  name: string;
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  demo: HTMLElement;
  colors: Colors;
  /** Labels that stay with something in the scene. */
  labels: Record<"you" | "switch" | "saved", HTMLElement>;
  onNear: (spot: Spot | undefined) => void;
  onUse: (spot: Spot) => void;
}

const STAGES = Object.keys(STATION) as Stage[];
/** How long the lights take to come back along the hall, in seconds. */
const RIPPLE = 1.1;

/** The night scene. `player` decides what happens, and this shows it and lets the visitor walk around. */
export async function startScene({ player, name, host, canvas, demo, colors, labels, onNear, onUse }: Options) {
  await document.fonts.load('80px "Jersey 15"');
  const renderer = new WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const printer = new Printer(renderer, colors);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 120);

  const air = new AmbientLight("#ffffff");
  const moon = new DirectionalLight("#ffffff");
  moon.position.set(-7, 17, -17);
  moon.target.position.set(0, 0, 1);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 1024);
  Object.assign(moon.shadow.camera, { left: -20, right: 20, top: 10, bottom: -10, near: 2, far: 50 });
  moon.shadow.bias = -0.002;
  moon.shadow.normalBias = 0.04;
  scene.add(air, moon, moon.target);

  const hall = buildHall(scene, name);
  const lamps = STAGES.map((stage, i) => ({ stage, lamp: addLamp(scene, stage, i) }));
  const gate = addGate(scene);
  const { cart, wheels, drawing, sheets, saved, lantern, flag } = addCart(scene);
  const person = addYou(scene);
  const { you, torch } = person;
  const cat = addCat(scene);
  const walker = makeWalker(person);

  let clock = 0;
  /** How bright the hall is, from 0 in a power cut to 1. */
  let power = 1;
  /** Seconds since the power came back. */
  let sinceOn = Number.POSITIVE_INFINITY;
  let near: Spot | undefined;
  let cartWas = cart.position.x;
  const lineUp = new Float32Array(sheets.length);

  player.onChange((news) => {
    if (news === "waking") sinceOn = 0;
    if (news !== "travel") return;
    if (player.last?.stage === "check" && player.visit.stage === "build") {
      for (const { stage, lamp } of lamps) if (stage === "check") lamp.shake = 1;
    }
    if (player.last?.asks) walker.reach();
  });

  /** Whether the lights at `x` are on. They come back from the server's end, and flicker first. */
  function lit(x: number) {
    if (!player.isPowered) return 0;
    const since = sinceOn - ((x - HALL.left) / (HALL.right - HALL.left)) * RIPPLE;
    if (since < 0) return 0;
    return since > 0.4 || Math.sin(since * 75) > 0 ? 1 : 0.1;
  }

  function moveCart(dt: number) {
    const { phase, progress, visit, last } = player;
    const gateStop = GATE - 1.2;
    let x = cart.position.x;
    if (phase === "travel") {
      const from = last ? (last.asks ? gateStop : STATION[last.stage]) : HALL.left + 0.4;
      x = mix(from, STATION[visit.stage], ease(progress));
    } else if (phase === "work" || phase === "failed") x = STATION[visit.stage];
    else if (phase === "ask") x = mix(STATION.plan, gateStop, ease(clamp(player.t / 0.9)));
    else if (phase === "leave") x = mix(STATION.handoff, HALL.right + 1.6, ease(clamp((player.t - 0.1) / 1.5)));
    cart.visible = !(phase === "done" || (phase === "leave" && player.t > 1.5));
    cart.position.x = x;
    for (const wheel of wheels) wheel.rotation.z -= (x - cartWas) / 0.19;
    cartWas = x;
    drawing.visible = player.isPlanReady && player.lines === 0;
    sheets.forEach((sheet, i) => {
      lineUp[i] = damp(lineUp[i]!, i < player.lines ? 1 : 0, 14, dt);
      sheet.visible = lineUp[i]! > 0.03;
      sheet.position.y = (1 - lineUp[i]!) * 0.8 + 0.06;
    });
    saved.emissiveIntensity = (1 - power) * 0.5;
    lantern.intensity = (1 - power) * 5;
    flag.visible = phase === "failed";
    flag.rotation.z = Math.sin(clock * 5) * 0.06;
  }

  function moveLamps(dt: number) {
    for (const { stage, lamp } of lamps) {
      const isAwake = player.isRunning && player.phase === "work" && player.visit.stage === stage;
      lamp.on = damp(lamp.on, isAwake ? 1 : 0, 9, dt);
      lamp.shake = Math.max(0, lamp.shake - dt * 0.9);
      lamp.pose(clock, isAwake);
      // Every lamp blinks as its power comes back.
      const blink = player.waking > 0 ? 0.75 : 0;
      lamp.shine(Math.max(lamp.on, lamp.shake, blink) * lit(lamp.x));
    }
  }

  function moveLights(dt: number) {
    sinceOn += dt;
    power = damp(power, player.isPowered ? clamp(sinceOn / RIPPLE) : 0, player.isPowered ? 8 : 16, dt);
    air.intensity = mix(0.02, 0.075, power);
    moon.intensity = mix(1.1, 4.6, power);
    hall.haze.value = mix(0.03, 0.2, power);
    printer.outline.value = mix(0.2, 1, power);
    torch.intensity = mix(34, 14, power);
    torch.angle = mix(0.72, 0.55, power);

    for (const word of hall.words) word.material.emissiveIntensity = mix(0.08, 1, power);
    hall.sign.material.emissiveIntensity = lit(hall.sign.position.x);
    const isBusy = player.isRunning && player.phase === "work";
    hall.leds.forEach((led, i) => {
      const isOn = Math.sin(clock * (isBusy ? 9 + i * 2.7 : 1.4) + i * 1.9) > 0;
      led.material.emissiveIntensity = isOn ? lit(HALL.left) : 0.04;
    });
    hall.pilot.material.emissiveIntensity = !player.isPowered && Math.sin(clock * 6) > -0.3 ? 1 : 0.03;
    hall.blade.rotation.z = damp(hall.blade.rotation.z, player.isPowered ? 0 : 1.9, 16, dt);

    const isAsking = player.phase === "ask";
    const isFirst = player.index === 0;
    const isOpen = !isAsking && !isFirst;
    gate.bar.rotation.x = damp(gate.bar.rotation.x, isOpen ? -1.4 : 0, 8, dt);
    gate.lever.rotation.z = damp(gate.lever.rotation.z, isAsking ? 0.7 : -0.7, 12, dt);
    const flash = isAsking && player.isRunning && Math.sin(clock * 7) > 0 ? 1 : 0;
    gate.beacon.material.emissiveIntensity = isAsking && player.isRunning ? 0.15 + flash : 0.05;
    gate.alarm.intensity = flash * 4;
    const exit = player.phase === "leave" ? (Math.sin(clock * 18) > 0 ? 1 : 0.2) : player.phase === "done" ? 1 : 0.12;
    hall.exit.material.emissiveIntensity = exit * lit(HALL.right);
  }

  function lookAround() {
    const { x, z } = you.position;
    const far = (spot: Vector3) => Math.hypot(x - spot.x, z - spot.z);
    const reach: Array<[Spot, Vector3, number]> = [
      ["inbox", INBOX, 1.9],
      ["gate", LEVER, 1.8],
      ["switch", SWITCH, 1.7],
      ["cat", CAT, 2.3],
    ];
    const found = reach.find(([, spot, distance]) => far(spot) < distance)?.[0];
    if (found === near) return;
    near = found;
    onNear(near);
  }

  function moveCat() {
    cat.tail.rotation.y = Math.sin(clock * 1.7) * 0.5;
    cat.head.rotation.y = clamp(Math.atan2(you.position.x - CAT.x, you.position.z - CAT.z), -1.1, 1.1);
    cat.eyes.visible = clock % 4.3 > 0.16;
  }

  let scale = 3;
  let low = { width: 1, height: 1 };
  let isTall = false;
  let isPlaced = false;
  let unit = 21;
  const eye = new Vector3(-1, 0.86, 1).normalize();
  const middle = new Vector3();
  const goal = new Vector3();
  const right = new Vector3();
  const up = new Vector3();

  function placeCamera(dt: number) {
    // Wide screens fit the whole hall and only lean towards you. Narrow ones follow you.
    if (isTall) goal.set(mix(you.position.x, cart.position.x, player.isPowered ? 0.25 : 0.7), 0, 1.2);
    else goal.set(mix(-0.6, you.position.x, 0.16), 0, 0);
    if (!isPlaced) middle.copy(goal);
    isPlaced = true;
    middle.lerp(goal, 1 - Math.exp(-3.5 * dt));
    camera.position.copy(middle).addScaledVector(eye, 50);
    camera.lookAt(middle);
    camera.updateMatrixWorld();
    const [w, h] = [low.width / unit, low.height / unit];
    // The hall sits a little low and right, clear of the headline.
    const [dx, dy] = isTall ? [0, 1.1] : [-2.6, 2.9];
    Object.assign(camera, { left: -w / 2 + dx, right: w / 2 + dx, top: h / 2 + dy, bottom: -h / 2 + dy });
    // Whole pixels only, so that lines and dots don't crawl as the camera moves.
    right.setFromMatrixColumn(camera.matrixWorld, 0);
    up.setFromMatrixColumn(camera.matrixWorld, 1);
    const [px, py] = [camera.position.dot(right) * unit, camera.position.dot(up) * unit];
    const [ix, iy] = [Math.round(px), Math.round(py)];
    camera.position.addScaledVector(right, (ix - px) / unit).addScaledVector(up, (iy - py) / unit);
    printer.shift.value.set(((ix % 8) + 8) % 8, ((iy % 8) + 8) % 8);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  }

  const at = new Vector3();
  function pin(label: HTMLElement, x: number, y: number, z: number) {
    at.set(x, y, z).project(camera);
    label.style.setProperty("--x", `${Math.round(((at.x + 1) / 2) * low.width) * scale}px`);
    label.style.setProperty("--y", `${Math.round(((1 - at.y) / 2) * low.height) * scale}px`);
  }

  function frame(dt: number) {
    clock += dt;
    player.tick(dt);
    walker.move(dt);
    lookAround();
    moveCart(dt);
    moveLamps(dt);
    moveLights(dt);
    moveCat();
    placeCamera(dt);
    printer.print(scene, camera);
    pin(labels.you, you.position.x, 2.45, you.position.z);
    pin(labels.switch, SWITCH.x - 2, 1.2, SWITCH.z - 0.9);
    pin(labels.saved, cart.position.x, 1.5 + Math.min(player.lines, sheets.length) * 0.09, cart.position.z);
  }

  function resize(width: number, height: number) {
    isTall = width < 760;
    scale = Math.max(2, Math.round(width / 720));
    unit = isTall ? 12.5 : (Math.min(width / 77, height / 45.5) / scale) * 2;
    low = { width: Math.ceil(width / scale), height: Math.ceil(height / scale) };
    renderer.setSize(low.width, low.height, false);
    canvas.style.width = `${low.width * scale}px`;
    canvas.style.height = `${low.height * scale}px`;
    printer.setSize(low.width, low.height);
  }

  function use() {
    if (!near) return;
    if (near !== "cat") walker.reach();
    onUse(near);
  }

  const loop = runLoop({ host, demo, resize, frame });

  const page = host.closest("header")!;
  window.addEventListener("keydown", (event) => {
    const { activeElement: focus } = document;
    const isOnPage = !focus || focus === document.body || page.contains(focus);
    if (!isOnPage || !loop.isRunning() || event.ctrlKey || event.metaKey || event.altKey) return;
    const isLetter = event.code.startsWith("Key");
    if (event.code === "KeyE" && !event.repeat) use();
    else if (event.code === "Enter" && focus === host) use();
    else if (isLetter || focus === host) {
      // Arrow keys scroll the page unless the scene itself has focus.
      walker.press(event.code);
      if (event.code.startsWith("Arrow")) event.preventDefault();
    }
  });
  window.addEventListener("keyup", (event) => walker.release(event.code));
  window.addEventListener("blur", () => walker.releaseAll());

  const ray = new Raycaster();
  const ground = new Plane(new Vector3(0, 1, 0), 0);
  canvas.addEventListener("click", (event) => {
    const box = canvas.getBoundingClientRect();
    const x = ((event.clientX - box.left) / box.width) * 2 - 1;
    const y = 1 - ((event.clientY - box.top) / box.height) * 2;
    ray.setFromCamera(new Vector2(x, y), camera);
    const hit = ray.ray.intersectPlane(ground, new Vector3());
    if (!hit) return;
    const spot = [LEVER, INBOX, SWITCH].find((place) => hit.distanceTo(place) < 1.8);
    walker.walkTo(spot ?? hit, spot && (() => (lookAround(), use())));
  });

  return {
    goToGate: (action: () => void) => walker.walkTo(LEVER, () => (walker.reach(), action())),
    goToInbox: (action: () => void) => walker.walkTo(INBOX, action),
  };
}
export type NightScene = Awaited<ReturnType<typeof startScene>>;
