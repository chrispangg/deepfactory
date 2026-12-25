import { setUpDemo } from "./demo";
import { type News, Player, type RunName } from "./player";
import type { NightScene, Spot } from "./scene/scene";
import { describe, describeSaved, stageNoun } from "./story";

const find = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const root = document.documentElement;
const [host, status, announcer, ask, approve, revise] = ["world", "status", "announcer", "ask", "approve", "revise"].map(find);
const [retry, inbox, choices, close, more, power, bubble, saved, demo] =
  ["retry", "inbox", "choices", "close", "more", "power", "you", "saved", "demo-frame"].map(find);

/** What visitors can send in. The one that needs an approval goes first. */
const CHOICES: RunName[] = ["approval", "done", "working", "added"];
/** How long finished work stays finished before the next request comes in. */
const REST = 8000;

const player = new Player(__RUNS__);
let scene: NightScene | undefined;
let near: Spot | undefined;
let remark = "";
let remarkTimer = 0;
let restTimer = 0;
/** Whether the power went out during this approval. */
let hasRestarted = false;

/** What pressing E does at each spot, if anything. */
const PROMPTS: Record<Spot, () => string> = {
  gate: () => (player.canAnswer ? "Approve" : ""),
  inbox: () => (player.isRunning ? "Pick a request" : ""),
  switch: () => (player.isPowered ? "Cut the power" : "Turn it back on"),
  cat: () => "Pat the cat",
};

function showBubble() {
  const text = remark || (near ? PROMPTS[near]() : "");
  bubble!.hidden = !text;
  const key = Object.assign(document.createElement("kbd"), { textContent: "E" });
  bubble!.replaceChildren(...(remark ? [] : [key]), text);
}

function mutter(text: string) {
  remark = text;
  showBubble();
  clearTimeout(remarkTimer);
  remarkTimer = window.setTimeout(() => {
    remark = "";
    showBubble();
  }, 1600);
}

function show() {
  const focused = document.activeElement;
  const { phase, canAnswer, isPowered, isRunning } = player;
  const [title, text] = describe(player, hasRestarted);
  if (status!.textContent !== `${title} ${text}`) {
    const heading = Object.assign(document.createElement("b"), { textContent: title });
    status!.replaceChildren(heading, ` ${text}`);
  }
  if (!isRunning || canAnswer || phase === "failed") inbox!.hidden = true;
  root.dataset.phase = phase;
  root.dataset.power = !isPowered ? "off" : isRunning ? "on" : "waking";
  ask!.hidden = !canAnswer;
  revise!.hidden = !player.canRevise;
  retry!.hidden = phase !== "failed" || !isRunning;
  retry!.textContent = `Try the ${stageNoun(player.visit.stage)} again`;
  more!.hidden = canAnswer || !isRunning || phase === "failed" || !inbox!.hidden;
  power!.textContent = isPowered ? "Cut the power" : "Turn it back on";
  saved!.hidden = isPowered || phase === "done";
  saved!.textContent = describeSaved(player);
  showBubble();
  // The button that was just used may be gone, and focus shouldn't go with it.
  if (focused?.closest(".desk") && !focused.checkVisibility()) {
    (more!.hidden ? host! : more!).focus({ preventScroll: true });
  }
}

/** Each step would be too much to listen to, so screen readers only hear when something changes. */
function announce(news: News) {
  if (news !== "step") announcer!.textContent = describe(player, hasRestarted).join(" ");
}

function start(name: RunName) {
  hasRestarted = false;
  player.start(name);
}

/** Once the work has left, the next request comes in by itself. */
function rest() {
  clearTimeout(restTimer);
  restTimer = window.setTimeout(() => {
    if (player.phase !== "done" || !player.isRunning || !inbox!.hidden) return;
    const name = player.name === "revised" ? "approval" : player.name;
    start(CHOICES[(CHOICES.indexOf(name) + 1) % CHOICES.length]!);
  }, REST);
}

player.onChange((news) => {
  if (news === "ask" || news === "travel") hasRestarted = false;
  if (news === "on") hasRestarted = true;
  show();
  announce(news);
  if (news === "done" || (news === "on" && player.phase === "done")) rest();
});

function togglePower() {
  if (player.isPowered) player.cutPower();
  else player.restorePower();
}

function openInbox() {
  if (!player.isRunning) return;
  inbox!.hidden = false;
  show();
  choices!.querySelector("button")!.focus({ preventScroll: true });
}

function closeInbox() {
  inbox!.hidden = true;
  show();
  more!.focus({ preventScroll: true });
}

for (const name of CHOICES) {
  const choice = Object.assign(document.createElement("button"), { type: "button", textContent: __RUNS__[name].request });
  choice.addEventListener("click", () => {
    closeInbox();
    start(name);
  });
  choices!.append(choice);
}

const atGate = (action: () => void) => (scene ? scene.goToGate(action) : action());
approve!.addEventListener("click", () => atGate(() => player.approve()));
revise!.addEventListener("click", () => atGate(() => player.revise()));
retry!.addEventListener("click", () => player.retry());
more!.addEventListener("click", () => (scene ? scene.goToInbox(openInbox) : openInbox()));
close!.addEventListener("click", closeInbox);
inbox!.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeInbox();
});
power!.addEventListener("click", togglePower);

const USES: Record<Spot, () => void> = {
  gate: () => player.approve(),
  inbox: openInbox,
  switch: togglePower,
  cat: () => mutter("Purr."),
};

const clock = find("clock");
const tellTime = () => {
  clock.textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};
tellTime();
setInterval(tellTime, 10_000);

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  button.addEventListener("click", async () => {
    await navigator.clipboard.writeText(find(button.dataset.copy!).textContent!);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy"), 1500);
  });
}

function canDraw() {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}

/** Tells the same story beside a still picture. */
function stayStill() {
  root.dataset.scene = "still";
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    if (!document.hidden) player.tick(Math.min((now - last) / 1000, 0.5));
    last = now;
  }, 200);
}

async function goLive() {
  try {
    const { startScene } = await import("./scene/scene");
    const style = getComputedStyle(root);
    const color = (name: string) => style.getPropertyValue(name).trim();
    scene = await startScene({
      player,
      name: __NAME__,
      host: host!,
      canvas: host!.querySelector("canvas")!,
      demo: demo!,
      colors: { ink: color("--ink"), paper: color("--paper"), signal: color("--signal") },
      labels: { you: bubble!, switch: power!, saved: saved! },
      onNear(spot) {
        near = spot;
        showBubble();
      },
      onUse: (spot) => USES[spot](),
    });
    root.dataset.scene = "live";
  } catch (error) {
    console.error(error);
    stayStill();
  }
}

setUpDemo(demo!);
show();
if (matchMedia("(prefers-reduced-motion: reduce)").matches || !canDraw()) stayStill();
else {
  // The words and the still picture come first.
  const whenIdle = window.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 50));
  if (document.readyState === "complete") whenIdle(goLive);
  else addEventListener("load", () => whenIdle(goLive), { once: true });
}
