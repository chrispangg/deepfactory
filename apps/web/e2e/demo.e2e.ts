import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { unpack } from "../../../demo/recording";
import { expect, expectNoSidewaysScroll, homeContent, type Page, test as base } from "./fixtures";
import { DEMO_URL } from "./servers";

const repoRoot = resolve(import.meta.dirname, "../../..");
const { agent, tapes } = unpack(JSON.parse(readFileSync(join(repoRoot, "demo/recording.json"), "utf8")));

/** Fails a test if the page asks for anything but the demo's own files. */
const test = base.extend<{ outsideCalls: string[] }>({
  outsideCalls: [
    async ({ context }, use) => {
      const calls: string[] = [];
      context.on("request", (request) => {
        const { origin, pathname, protocol } = new URL(request.url());
        if (protocol === "data:") return;
        const isDemoFile =
          origin === DEMO_URL &&
          pathname.startsWith("/demo") &&
          (!pathname.includes("/api/") || pathname === "/demo/api/search") &&
          ["GET", "HEAD"].includes(request.method());
        if (!isDemoFile) calls.push(`${request.method()} ${request.url()}`);
      });
      context.on("page", (page) => page.on("websocket", (socket) => calls.push(socket.url())));
      await use(calls);
      expect(calls, "requests for anything but the demo's files").toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ baseURL: DEMO_URL });

const row = (page: Page, prompt: string) =>
  homeContent(page).getByRole("listitem").filter({ hasText: prompt });
const working = (page: Page) =>
  homeContent(page).getByRole("region", { name: /^Working/ });
const messages = (page: Page) => page.getByRole("region", { name: "Messages" });
const status = (page: Page) => messages(page).getByRole("status");
const composer = (page: Page) => page.getByRole("form", { name: "Message" });
const approve = (page: Page) => page.getByRole("button", { name: "Approve", exact: true });
const promptBox = (page: Page) => page.getByLabel("What needs doing?");
const start = (page: Page) => page.getByRole("button", { name: "Start run" });

/** Opens the demo with a clock that tests can move, so they don't wait for the recording. */
async function openDemo(page: Page) {
  await page.clock.install();
  await page.goto("/demo");
  await expect(row(page, tapes.approval.prompt)).toBeVisible();
}

async function openChat(page: Page, prompt: string) {
  await row(page, prompt).getByRole("link").first().click();
  await page.waitForURL(/\/demo\/chat\?id=/);
  await expect(status(page)).toBeVisible();
}

async function sendMessage(page: Page, text: string) {
  await composer(page).getByRole("textbox").fill(text);
  await composer(page).getByRole("textbox").press("Control+Enter");
}

test("opens with work that needs you, is running and is done", async ({ page }) => {
  await openDemo(page);
  for (const name of ["Needs you", "Working", "Done"]) {
    await expect(
      homeContent(page).getByRole("heading", { name: new RegExp(`^${name}`) }),
    ).toBeVisible();
  }
  await expect(page.getByRole("region", { name: "Demo" })).toContainText(`It replays ${agent}`);
  await expect(page.getByText("Sample Data Preview")).toBeHidden();
  await expectNoSidewaysScroll(page);
});

test("names the agent that was recorded, as a server would", async ({ page }) => {
  await openDemo(page);
  const name = tapes.done.frames.at(-1)!.item.agents![0]!.harnessType;
  for (const { prompt } of [tapes.done, tapes.working, tapes.approval]) {
    await expect(row(page, prompt)).toContainText(`Agent: ${name}`);
  }
  await expect(page.getByRole("form", { name: "New run" })).toContainText(`Uses ${name}.`);
  await openChat(page, tapes.done.prompt);
  await expect(page.getByRole("region", { name: "Chat" })).toContainText(`Agent: ${name}`);
  await page.goto("/demo/settings/admin/analytics");
  await expect(page.getByText(name).first()).toBeVisible();
});

test("a run carries on while you watch", async ({ page }) => {
  await openDemo(page);
  await openChat(page, tapes.working.prompt);
  await expect(status(page)).not.toHaveText("Finished");
  await page.clock.fastForward("01:30");
  await expect(status(page)).toHaveText("Finished");
  await expectNoSidewaysScroll(page);
});

test("approving a plan finishes the work, and its changes can be read", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: `Approve: ${tapes.approval.prompt}` }).click();
  await expect(working(page)).toContainText(tapes.approval.prompt);
  await openChat(page, tapes.approval.prompt);
  await page.clock.fastForward("00:30");
  await expect(status(page)).toHaveText("Finished");
  await expect(messages(page).getByText("Approved", { exact: true })).toHaveCount(1);

  await page.getByRole("button", { name: /^Changes/ }).click();
  await expect(page.getByText("src/cart.js").last()).toBeVisible();
  await page.reload();
  await expect(status(page)).toHaveText("Finished");
});

test("asking for a change brings back a new plan with your note", async ({ page }) => {
  const note = 'Say "already used", and keep C:\\codes & <b>$&</b>';
  await openDemo(page);
  await openChat(page, tapes.approval.prompt);
  const address = page.url();
  await sendMessage(page, note);
  await expect(status(page)).toHaveText("Working");
  await page.clock.fastForward("00:10");
  await expect(messages(page).getByText("Plan, 2nd time")).toBeVisible();
  await expect(messages(page).getByText(note).first()).toBeVisible();

  await expect(approve(page)).toBeVisible();
  await sendMessage(page, "And again");
  await expect(page.getByText("This demo takes one round of changes.")).toBeVisible();
  await approve(page).click();
  await expect(status(page)).toHaveText("Working");
  await page.clock.fastForward("00:30");
  await expect(status(page)).toHaveText("Finished");
  expect(page.url()).toBe(address);
});

test("starts the prepared request, and no other", async ({ page }) => {
  await openDemo(page);
  await expect(promptBox(page)).toHaveValue(tapes.added.prompt);
  await promptBox(page).fill("Delete the database");
  await start(page).click();
  await expect(page.getByText("There's no agent behind this demo").first()).toBeVisible();

  await promptBox(page).fill(tapes.added.prompt);
  await start(page).click();
  await page.waitForURL(/\/demo\/chat\?id=/);
  await page.clock.fastForward("00:30");
  await expect(status(page)).toHaveText("Finished");

  await page.goto("/demo");
  await start(page).click();
  await expect(page.getByText("You already started this one.").first()).toBeVisible();
});

test("Start over forgets what you did", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: `Approve: ${tapes.approval.prompt}` }).click();
  await expect(working(page)).toContainText(tapes.approval.prompt);
  await page.reload();
  await expect(row(page, tapes.approval.prompt)).toBeVisible();
  await expect(page.getByRole("button", { name: `Approve: ${tapes.approval.prompt}` })).toBeHidden();
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(page.getByRole("button", { name: `Approve: ${tapes.approval.prompt}` })).toBeVisible();
});

test("refuses what needs an agent: a reply, Stop and saving a repo secret", async ({ page }) => {
  const refusal = page.getByText("There's no agent behind this demo").first();
  await openDemo(page);
  await openChat(page, tapes.done.prompt);
  await sendMessage(page, "Now add gift cards");
  await expect(refusal).toBeVisible();

  await page.goto("/demo");
  await openChat(page, tapes.working.prompt);
  await composer(page).getByRole("button", { name: "Stop", exact: true }).click();
  await expect(refusal).toBeVisible();

  await page.goto("/demo/settings/admin/secrets");
  await page.getByLabel("Repository").fill("acme/storefront");
  await page.getByLabel("Secret name").fill("NPM_READ_TOKEN");
  await page.getByLabel("Secret value").fill("demo-only");
  await page.getByRole("button", { name: "Save secret" }).click();
  await expect(refusal).toBeVisible();
});

test("every other page opens with the demo's data", async ({ page }) => {
  await openDemo(page);
  for (const [path, text] of [
    ["/settings", "Account"],
    ["/settings/admin/factory", "Server factory"],
    ["/settings/admin/factory?view=files", "Read-only"],
    ["/settings/admin/secrets", "Repo secrets"],
    ["/settings/admin/scores", "Small tested change"],
    ["/settings/admin/benchmarks", "Benchmark"],
    ["/settings/admin/analytics", "builder"],
  ] as const) {
    await page.goto(`/demo${path}`);
    await expect(page.getByText(text).first()).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
});

test("search keeps the demo's address", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("link", { name: "Search runs" }).click();
  await page.getByRole("search").getByRole("textbox").or(page.getByRole("searchbox")).fill("99");
  await expect(page).toHaveURL(`${DEMO_URL}/demo?q=99`);
  await expect(row(page, tapes.done.prompt)).toBeVisible();
  await expect(row(page, tapes.approval.prompt)).toBeHidden();
  await page.reload();
  await expect(row(page, tapes.done.prompt)).toBeVisible();
  await page.getByRole("button", { name: "Close search" }).click();
  await expect(page).toHaveURL(`${DEMO_URL}/demo`);
});

test("the docs and their search work inside the demo", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("link", { name: "Install" }).click();
  await page.waitForURL(`${DEMO_URL}/demo/docs/quickstart`);
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByRole("combobox").fill("webhook");
  await expect(page.getByRole("dialog").getByText(/webhook/i).first()).toBeVisible();
});

test("works inside another site's page, even with storage blocked", async ({ page }) => {
  await page.addInitScript(() => {
    const get = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    for (const name of ["localStorage", "sessionStorage"]) {
      Object.defineProperty(window, name, { get, configurable: true });
    }
  });
  await page.setContent(
    `<div style="height: 1500px"></div>
     <iframe src="${DEMO_URL}/demo" title="Demo" style="width: 100%; height: 700px"></iframe>`,
  );
  const demo = page.frameLocator("iframe");
  await expect(demo.getByRole("button", { name: "Start run" })).toBeVisible();
  // Loading the demo must not scroll the page around it.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await demo.getByRole("button", { name: "Start run" }).click();
  await expect(demo.getByRole("heading", { name: tapes.added.prompt, level: 1 })).toBeVisible();
  await demo.getByRole("button", { name: "Start over" }).click();
  await expect(demo.getByRole("button", { name: `Approve: ${tapes.approval.prompt}` })).toBeVisible();

  await demo.getByRole("link", { name: "Install" }).click();
  await page.waitForURL(`${DEMO_URL}/demo/docs/quickstart`);
});

test("the browser blocks calls to other sites", async ({ page, outsideCalls, consoleErrors }) => {
  await openDemo(page);
  const isBlocked = await page.evaluate(() => fetch("https://example.com").then(() => false, () => true));
  expect(isBlocked).toBe(true);
  expect(consoleErrors.join()).toContain("Content Security Policy");
  consoleErrors.length = 0;
  outsideCalls.length = 0;
});

test("a normal build has nothing from the demo", () => {
  /** Files with the demo's code or recording. The docs only describe it, so they don't count. */
  const findDemoFiles = (folder: string) =>
    readdirSync(join(repoRoot, "apps/web", folder), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => /demo:start-over|storefront-demo|stand-in\.js|\/demo\/_next/.test(readFileSync(path, "utf8")));

  expect(findDemoFiles("out-demo")).not.toEqual([]);
  expect(findDemoFiles("out")).toEqual([]);
});
