/**
 * Takes the pictures the page shows before the 3D loads or without it, and the one for shared links.
 * Run it after changing the scene, with `serve:site` running, then build again.
 *   bun apps/site/stills.ts
 */
import { join } from "node:path";
import { chromium, type Page } from "@playwright/test";

const url = process.env.SITE_URL ?? "http://127.0.0.1:4330";
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
const browser = await chromium.launch({
  ...(executablePath && { executablePath }),
  // Draws the same on every machine, with or without a graphics card.
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});

/** Opens the page a second into planning, with its first lamp awake. */
async function open(width: number, height: number, css: string) {
  // The page's own policy would block the added styles.
  const context = await browser.newContext({ viewport: { width, height }, bypassCSP: true });
  const page = await context.newPage();
  await page.clock.install({ time: new Date("2026-01-01T21:31:00") });
  await page.goto(url);
  await page.addStyleTag({ content: css });
  await page.locator("[data-scene=live]").waitFor();
  await page.clock.pauseAt(new Date("2026-01-01T21:40:00"));
  while ((await page.locator("html").getAttribute("data-phase")) !== "work") await page.clock.runFor(100);
  await page.clock.runFor(900);
  return page;
}

/** Chromium makes a lossless WebP at full quality. */
async function toWebp(page: Page, png: Buffer) {
  const data = await page.evaluate(async (source) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
    canvas.getContext("2d")!.drawImage(image, 0, 0);
    return canvas.toDataURL("image/webp", 1);
  }, `data:image/png;base64,${png.toString("base64")}`);
  return Buffer.from(data.split(",")[1]!, "base64");
}

const ONLY_SCENE = "body * { visibility: hidden !important; } #world canvas { visibility: visible !important; }";
for (const [name, width, height] of [["still", 1540, 910], ["still-phone", 750, 1000]] as const) {
  const page = await open(width, height, ONLY_SCENE);
  for (const suffix of ["", "-dark"]) {
    const clip = await page.locator("#world").boundingBox();
    const png = await page.screenshot({ clip: clip! });
    await Bun.write(join(import.meta.dir, "src", `${name}${suffix}.webp`), await toWebp(page, png));
    await page.locator("#power").dispatchEvent("click");
    await page.clock.runFor(1500);
  }
}

const share = await open(1200, 630, ".hero { height: 630px !important; } nav, .pitch p, .actions, .desk, #power { display: none !important; } .pitch { padding-top: 40px; }");
await share.screenshot({ path: join(import.meta.dir, "src/og.png") });
await browser.close();
