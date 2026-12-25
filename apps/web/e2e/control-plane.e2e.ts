import { expect, expectNoSidewaysScroll, type Page, signIn, test, useSampleData } from "./fixtures";
import { AUTH_URL, VIEWER_KEY } from "./servers";

const PAGES = [
  { path: "/", ready: (page: Page) => page.getByRole("button", { name: "Start run" }) },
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
  ["/gates", "/"],
  ["/runs", "/"],
  ["/runs?view=kanban", "/"],
  ["/?tab=gates", "/"],
] as const;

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

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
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
  // Tasks from other tests reload the scores through this stream, which can clear the error first.
  await page.route("**/api/events/stream", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "retry: 600000\n\n" }),
  );
  await page.route("**/api/scores", (route) => route.fulfill({ status: 500, json: {} }), {
    times: 1,
  });
  await page.goto("/settings/admin/scores");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Scorer Evaluations" })).toBeVisible();
  expect(consoleErrors.filter((text) => !text.includes("500"))).toEqual([]);
  consoleErrors.length = 0;
});

test("a Blueprint can be started by hand, and old task links open its chat", async ({ page }) => {
  await page.goto("/settings/admin/blueprint");
  await page.getByRole("button", { name: "Run Task" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("textarea").fill("Add a health check endpoint");
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  await page.waitForURL(/\/settings\/admin\/blueprint\?.*task=/);
  await expect(page.getByText("Add a health check endpoint").first()).toBeVisible();

  const taskId = new URL(page.url()).searchParams.get("task")!;
  await page.goto(`/blueprints?task=${taskId}`);
  await page.waitForURL(`**/chat?id=${taskId}`);
  await expect(page.getByRole("heading", { name: "Add a health check endpoint" })).toBeVisible();
});

test("warns when anyone who can reach the server can use it", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expect(page.getByText("Sign-in is off.")).toBeHidden();

  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: { authenticated: false, user: null, role: null, authEnabled: false, signInNotSetUp: true },
    }),
  );
  await page.reload();
  await expect(page.getByText("Sign-in is off.")).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.getByRole("link", { name: "Turn it on" }).click();
  await expect(page.getByRole("heading", { name: "When No Keys Are Set" })).toBeInViewport();
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("the account page shows the role and signs out", async ({ page, consoleErrors }) => {
    await signIn(page, VIEWER_KEY);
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

test("picking a stage in Admin shows what it does and what comes next", async ({
  page,
  isMobile,
}) => {
  await useSampleData(page);
  await page.goto("/settings/admin/blueprint");
  const stages = isMobile
    ? page.getByRole("list", { name: "All stages" })
    : page.getByRole("group", { name: "Blueprint graph" });
  await stages.getByRole("button", { name: /^Triage/ }).click();
  await expect(page).toHaveURL(/stage=triage/);
  await expect(page.getByRole("heading", { name: "Next" })).toBeVisible();
  if (!isMobile) {
    await expect(page.getByRole("heading", { name: "Next" })).toBeInViewport({ ratio: 1 });
  }
  await expect(page.getByRole("term").filter({ hasText: "Implement" })).toBeVisible();
});
