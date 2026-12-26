import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, expectNoSidewaysScroll, type Page, test as base } from "./fixtures";
import { SITE_URL } from "./servers";

const webOut = resolve(import.meta.dirname, "../out");

/** Fails a test if the page asks another site for anything. */
const test = base.extend<{ outsideCalls: string[] }>({
  outsideCalls: [
    async ({ context }, use) => {
      const calls: string[] = [];
      context.on("request", (request) => {
        const { origin, protocol } = new URL(request.url());
        if (protocol !== "data:" && origin !== SITE_URL) calls.push(request.url());
      });
      await use(calls);
      expect(calls, "requests to other sites").toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ baseURL: SITE_URL });

const root = (page: Page) => page.locator("html");
const story = (page: Page) => page.locator("#status");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Moves the page's clock until the story says `text`. */
async function playUntil(page: Page, text: string) {
  await expect(async () => {
    await page.clock.runFor(400);
    await expect(story(page)).toContainText(text, { timeout: 1 });
  }).toPass({ intervals: [0], timeout: 20_000 });
}

test.describe("without motion", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("a stage that loses power starts again once, then waits for you", async ({ page }) => {
    const scripts: string[] = [];
    page.on("request", (request) => request.resourceType() === "script" && scripts.push(request.url()));
    await page.clock.install();
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Host your own software factory.");
    await expect(root(page)).toHaveAttribute("data-scene", "still");
    await expect(page.locator(".still img").first()).toBeVisible();

    await playUntil(page, "It’s your call.");
    await expect(page.locator("#announcer")).toContainText("It’s your call.");
    await button(page, "Approve the plan").press("Enter");
    await expect(button(page, "Send in a request")).toBeFocused();
    await playUntil(page, "Building.");
    await button(page, "Cut the power").click();
    await expect(story(page)).toContainText("The build was cut short. Everything finished before it is saved.");
    await expect(page.locator(".still.dark img")).toBeVisible();
    await expect(button(page, "Send in a request")).toBeHidden();

    await button(page, "Turn it back on").click();
    await expect(story(page)).toContainText("Power’s back.");
    await playUntil(page, "Building, second try.");
    await button(page, "Cut the power").click();
    await button(page, "Turn it back on").click();
    await playUntil(page, "Cut short twice.");
    await button(page, "Try the build again").click();
    await expect(story(page)).toContainText("Building.");
    await playUntil(page, "Out the door.");
    expect(scripts.filter((url) => url.includes("/scene-"))).toEqual([]);
  });

  test("an approval is still there after a power cut", async ({ page }) => {
    await page.clock.install();
    await page.goto("/");
    await playUntil(page, "It’s your call.");
    await button(page, "Cut the power").click();
    await expect(button(page, "Approve the plan")).toBeHidden();
    await button(page, "Turn it back on").click();
    await playUntil(page, "Still your call.");
    await button(page, "Ask for a change").click();
    await playUntil(page, "It’s your call.");
    await expect(button(page, "Ask for a change")).toBeHidden();
  });

  test("a visitor can send in another request by keyboard", async ({ page }) => {
    await page.goto("/");
    await button(page, "Send in a request").focus();
    await page.keyboard.press("Enter");
    const first = page.locator("#choices button").first();
    await expect(first).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button(page, "Send in a request")).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const request = await page.locator("#choices button").nth(1).textContent();
    await page.keyboard.press("Enter");
    await expect(story(page)).toContainText(request!);
  });
});

test("the 3D scene answers to keys, and stops drawing when the demo is in view", async ({ page }) => {
  // Chromium can't start WebGL on Origin CI's machines. Anywhere else, that's a failure.
  const canDraw = await page.evaluate(() => Boolean(document.createElement("canvas").getContext("webgl2")));
  test.skip(Boolean(process.env.CI) && !canDraw, "This CI machine's browser has no WebGL.");
  await page.goto("/");
  await expect(root(page)).toHaveAttribute("data-scene", "live");
  const world = page.locator("#world");
  await expect(world).toHaveAttribute("data-running", "true");
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(root(page)).toHaveAttribute("data-phase", "ask", { timeout: 15_000 });

  await world.focus();
  await page.keyboard.down("w");
  await expect(page.locator("#you")).toHaveText("EApprove");
  await page.keyboard.up("w");
  await page.keyboard.press("e");
  await expect(root(page)).not.toHaveAttribute("data-phase", "ask");
  await button(page, "Cut the power").click();
  await expect(page.locator("#saved")).toHaveText("Plan saved");

  await page.locator("#demo-frame").scrollIntoViewIfNeeded();
  await expect(world).toHaveAttribute("data-running", "false");
  const demo = page.frameLocator("iframe");
  await expect(demo.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
});

test("without WebGL, the page shows a picture and the buttons work", async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await page.goto("/");
  await expect(root(page)).toHaveAttribute("data-scene", "still");
  await button(page, "Cut the power").click();
  await expect(story(page)).toContainText("Lights out.");
});

test("the page links to the GitHub repository and uses the real clone URL", async ({ page }) => {
  await page.goto("/");

  const commands = page.locator("#commands");
  await expect(commands).toContainText("git clone https://github.com/chrispangg/deepfactory.git deepfactory");
  const html = await page.content();
  expect(html).not.toContain("<repository-url>");
  expect(html).not.toContain("&lt;repository-url>");

  const navLink = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "GitHub" });
  await expect(navLink).toBeVisible();
  await expect(navLink).toHaveAttribute("href", "https://github.com/chrispangg/deepfactory");

  const footerLink = page.locator("footer").getByRole("link", { name: "GitHub" });
  await expect(footerLink).toBeVisible();
  await expect(footerLink).toHaveAttribute("href", "https://github.com/chrispangg/deepfactory");
});

test("the page fits narrow screens, and its docs open", async ({ page }) => {
  await page.goto("/");
  await expectNoSidewaysScroll(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await expectNoSidewaysScroll(page);
  await page.getByRole("link", { name: "Security" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security & Networking");
});

test("the app itself doesn't include the 3D library", () => {
  const scripts = readdirSync(join(webOut, "_next"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".js"))
    .filter((file) => readFileSync(join(webOut, "_next", file), "utf8").includes("WebGLRenderer"));
  expect(scripts).toEqual([]);
});
