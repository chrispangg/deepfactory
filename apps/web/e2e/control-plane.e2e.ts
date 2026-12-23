import { test as base, expect, type Page } from "@playwright/test";
import { AUTH_URL, VIEWER_KEY } from "./servers";

const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("pageerror", (error) => errors.push(error.message));
      await use(errors);
      expect(errors, "browser console errors").toEqual([]);
    },
    { auto: true },
  ],
});

const PAGES = [
  { path: "/runs", ready: (page: Page) => page.getByRole("button", { name: "New Agent Run" }) },
  { path: "/gates", ready: (page: Page) => page.getByRole("heading", { name: "Approvals" }) },
  { path: "/settings", ready: (page: Page) => page.getByRole("heading", { name: "Account" }) },
  {
    path: "/settings/admin/blueprint",
    ready: (page: Page) => page.getByRole("button", { name: "Run Task" }),
  },
  {
    path: "/settings/admin/studio",
    ready: (page: Page) => page.getByText("factory.yaml").first(),
  },
  {
    path: "/settings/admin/scores",
    ready: (page: Page) => page.getByRole("heading", { name: "Scorer Evaluations" }),
  },
  {
    path: "/settings/admin/benchmarks",
    ready: (page: Page) => page.getByRole("heading", { name: /benchmark/i }).first(),
  },
  {
    path: "/settings/admin/analytics",
    ready: (page: Page) => page.getByRole("heading", { name: /analytics/i }).first(),
  },
];

const REDIRECTS = [
  ["/blueprints", "/settings/admin/blueprint"],
  ["/studio", "/settings/admin/studio"],
  ["/scores", "/settings/admin/scores"],
  ["/benchmarks", "/settings/admin/benchmarks"],
  ["/analytics", "/settings/admin/analytics"],
  ["/?tab=blueprint", "/settings/admin/blueprint"],
  ["/?tab=studio", "/settings/admin/studio"],
  ["/?tab=scores", "/settings/admin/scores"],
  ["/?tab=benchmarks", "/settings/admin/benchmarks"],
  ["/?tab=analytics", "/settings/admin/analytics"],
  ["/?tab=gates", "/gates"],
] as const;

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // The shell clips sideways overflow, so also check that no menu link is cut off.
  const width = page.viewportSize()!.width;
  for (const link of await page.locator("header a:visible, nav a:visible").all()) {
    const box = (await link.boundingBox())!;
    expect(box.x + box.width, await link.innerText()).toBeLessThanOrEqual(width);
  }
}

/** Static hosting has no API, which is what puts the app in sample-data mode. */
async function useSampleData(page: Page) {
  await page.route("**/api/**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, mode: "static-export" }),
    }),
  );
}

for (const { path, ready } of PAGES) {
  test(`${path} loads from a live server`, async ({ page }) => {
    await page.goto(path);
    await expect(ready(page)).toBeVisible();
    await expect(page.getByText("Sample Data Preview")).toBeHidden();
    await expectNoSidewaysScroll(page);
  });

  test(`${path} loads with sample data`, async ({ page }) => {
    await useSampleData(page);
    await page.goto(path);
    await expect(ready(page)).toBeVisible();
    await expect(page.getByText("Sample Data Preview")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
}

for (const [from, to] of REDIRECTS) {
  test(`${from} redirects to ${to}`, async ({ page, baseURL }) => {
    await page.goto(from);
    await page.waitForURL(`${baseURL}${to}`);
    await expect(PAGES.find((entry) => entry.path === to)!.ready(page)).toBeVisible();
  });
}

test("scores and benchmarks load only on their own pages", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));

  await page.goto("/runs");
  await expect(page.getByRole("button", { name: "New Agent Run" })).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
  expect(requests).toContain("/api/v1/runs");
  expect(requests).not.toContain("/api/scores");
  expect(requests).not.toContain("/api/v1/benchmarks");

  const settings = page.getByRole("navigation", { name: "Settings" });
  await settings.getByRole("link", { name: "Scores" }).click();
  await expect(page.getByRole("heading", { name: "Scorer Evaluations" })).toBeVisible();
  expect(requests).toContain("/api/scores");
  expect(requests).not.toContain("/api/v1/benchmarks");
});

test("a failed scores request can be retried", async ({ page, consoleErrors }) => {
  await page.route("**/api/scores", (route) => route.fulfill({ status: 500, json: {} }), {
    times: 1,
  });
  await page.goto("/settings/admin/scores");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Scorer Evaluations" })).toBeVisible();
  expect(consoleErrors.filter((text) => !text.includes("500"))).toEqual([]);
  consoleErrors.length = 0;
});

test("a Blueprint can be started by hand, and old task links still open it", async ({ page }) => {
  await page.goto("/settings/admin/blueprint");
  await page.getByRole("button", { name: "Run Task" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("textarea").fill("Add a health check endpoint");
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await page.waitForURL(/\/settings\/admin\/blueprint\?.*task=/);
  await expect(page.getByText("Add a health check endpoint").first()).toBeVisible();

  const { search } = new URL(page.url());
  await page.goto(`/blueprints${search}`);
  await page.waitForURL(`**/settings/admin/blueprint${search}`);
  await expect(page.getByText("Add a health check endpoint").first()).toBeVisible();
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("the account page shows the role and signs out", async ({ page, consoleErrors }) => {
    await page.goto("/");
    await page.getByPlaceholder("sf_key_...").fill(VIEWER_KEY);
    await page.locator('button[type="submit"]').click();
    await page.getByRole("link", { name: "Account: vera" }).click();
    await expect(page.getByText("Viewer. You can see everything but not change it.")).toBeVisible();
    await expectNoSidewaysScroll(page);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByPlaceholder("sf_key_...")).toBeVisible();
    const unexpected = consoleErrors.filter((text) => !text.includes("401"));
    expect(unexpected).toEqual([]);
    consoleErrors.length = 0;
  });
});
