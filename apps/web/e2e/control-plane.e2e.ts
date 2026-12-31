import {
  expect,
  expectNoSidewaysScroll,
  openHomeDrawer,
  type Page,
  signIn,
  test,
  useSampleData,
} from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPERATOR_KEY, VIEWER_KEY } from "./servers";

const PAGES = [
  { path: "/", ready: (page: Page) => page.getByRole("button", { name: "Start run" }) },
  { path: "/settings", ready: (page: Page) => page.getByRole("heading", { name: "Account" }) },
  {
    path: "/settings/workspaces",
    ready: (page: Page) => page.getByRole("heading", { name: /Workspaces & access/ }),
  },
  {
    path: "/settings/admin/users",
    ready: (page: Page) => page.getByRole("heading", { name: "Users", exact: true }),
  },
  {
    path: "/settings/admin/factory",
    ready: (page: Page) => page.getByRole("heading", { name: "Server factory" }),
  },
  {
    path: "/settings/admin/secrets",
    ready: (page: Page) => page.getByRole("heading", { name: "Repo secrets" }),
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
  ["/blueprints", "/settings/admin/factory?view=blueprint"],
  ["/settings/admin/blueprint", "/settings/admin/factory?view=blueprint"],
  ["/studio", "/settings/admin/factory?view=files"],
  ["/settings/admin/studio", "/settings/admin/factory?view=files"],
  ["/scores", "/settings/admin/scores"],
  ["/benchmarks", "/settings/admin/benchmarks"],
  ["/analytics", "/settings/admin/analytics"],
  ["/?tab=blueprint", "/settings/admin/factory?view=blueprint"],
  ["/?tab=studio", "/settings/admin/factory?view=files"],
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
    const targetPath = new URL(to, baseURL).pathname;
    await expect(PAGES.find((entry) => entry.path === targetPath)!.ready(page)).toBeVisible();
  });
}

test("scores and benchmarks load only on their own pages", async ({ page, isMobile }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  if (isMobile) await openHomeDrawer(page);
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

test("Server factory shows overview, read-only Factory files, and Blueprint stages", async ({
  page,
  isMobile,
}) => {
  await page.goto("/settings/admin/factory");
  await expect(page.getByRole("heading", { name: "Server factory" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Health & runtime" })).toBeVisible();
  await expect(page.getByText("Healthy")).toBeVisible();
  await expectNoSidewaysScroll(page);

  await page.getByRole("tab", { name: "Factory files" }).click();
  await expect(page).toHaveURL(/view=files/);
  await expect(page.getByText("Read-only", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Contents of factory.yaml" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  await page.getByRole("tab", { name: "Blueprint" }).click();
  await expect(page).toHaveURL(/view=blueprint/);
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
  await expectNoSidewaysScroll(page);
});

test("old Blueprint task links redirect to that task's chat", async ({ page, request }) => {
  const prompt = "Add a health check endpoint";
  const { task } = (await (await request.post("/api/tasks", { data: { prompt } })).json()) as {
    task: { id: string };
  };

  await page.goto(`/blueprints?task=${task.id}`);
  await page.waitForURL(`**/chat?id=${task.id}`);
  await expect(page.getByRole("heading", { name: prompt })).toBeVisible();

  await page.goto(`/settings/admin/blueprint?task=${task.id}&stage=triage`);
  await page.waitForURL(`**/chat?id=${task.id}`);
  await expect(page.getByRole("heading", { name: prompt })).toBeVisible();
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

test("defaults to dark theme and syncs the light mode toggle across Control Plane and docs", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  const html = page.locator("html");
  await expect(html).toHaveClass(/\bdark\b/);

  if (isMobile) await openHomeDrawer(page);
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect(html).not.toHaveClass(/\bdark\b/);
  await expectNoSidewaysScroll(page);

  await page.goto("/docs/concepts/spec-support");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(html).not.toHaveClass(/\bdark\b/);
  await expectNoSidewaysScroll(page);

  if (isMobile) {
    await page.getByRole("button", { name: "Open Sidebar" }).click();
  }
  await expect(
    page.getByRole("link", { name: "GitHub" }).and(page.locator('[href="https://github.com/chrispangg/deepfactory"]')).first(),
  ).toBeVisible();

  await page.reload();
  await expect(html).not.toHaveClass(/\bdark\b/);

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  if (isMobile) await openHomeDrawer(page);
  await expect(page.getByRole("button", { name: "Switch to dark mode" })).toBeVisible();
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(html).toHaveClass(/\bdark\b/);
});

test.describe("with sign-in on", () => {
  test.use({ baseURL: AUTH_URL });

  test("admin can manage repo secrets without exposing values", async ({ page, isMobile }, testInfo) => {
    const repo = `acme/shop-${testInfo.project.name}-${testInfo.retry}`;
    const secretName = "E2E_DEPLOY_TOKEN";
    const secretValue = "sf-super-secret-value-never-shown";

    await signIn(page, ADMIN_KEY);
    if (isMobile) await openHomeDrawer(page);
    await page.getByRole("link", { name: "Account: ada" }).click();
    await expect(page.getByText(/^Admin\./)).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Settings" });
    await expect(nav.getByRole("link", { name: "Server factory" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Repo secrets" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Studio" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Blueprint" })).toHaveCount(0);

    await nav.getByRole("link", { name: "Repo secrets" }).click();
    await expect(page.getByRole("heading", { name: "Repo secrets" })).toBeVisible();
    await expectNoSidewaysScroll(page);

    await page.getByLabel("Repository").fill(repo);
    await page.getByLabel("Secret name").fill(secretName);
    await page.getByLabel("Secret value").fill(secretValue);
    await page.getByRole("button", { name: "Save secret" }).click();

    await expect(page.getByRole("status")).toContainText(`Saved ${secretName}`);
    await expect(page.getByText(repo, { exact: true })).toBeVisible();
    await expect(page.getByText(secretName, { exact: true })).toBeVisible();
    await expect(page.getByLabel("Secret value")).toHaveValue("");
    expect(await page.content()).not.toContain(secretValue);

    await page.reload();
    await expect(page.getByText(repo, { exact: true })).toBeVisible();
    await expect(page.getByText(secretName, { exact: true })).toBeVisible();
    expect(await page.content()).not.toContain(secretValue);

    await page.getByRole("button", { name: `Remove ${secretName} from ${repo}` }).click();
    await expect(page.getByRole("status")).toContainText(`Removed ${secretName}`);
    await expect(page.getByText(repo, { exact: true })).toBeHidden();
  });

  test("operator cannot see or manage repo secrets, but can inspect Server factory and reports", async ({
    page,
    request,
    consoleErrors,
    isMobile,
  }) => {
    await signIn(page, OPERATOR_KEY);
    if (isMobile) await openHomeDrawer(page);
    await page.getByRole("link", { name: "Account: omar" }).click();
    await expect(page.getByText(/^Member\./)).toBeVisible();

    const nav = page.getByRole("navigation", { name: "Settings" });
    await expect(nav.getByRole("link", { name: "Server factory" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Repo secrets" })).toHaveCount(0);

    await nav.getByRole("link", { name: "Server factory" }).click();
    await expect(page.getByRole("heading", { name: "Server factory" })).toBeVisible();

    await page.goto("/settings/admin/secrets");
    await expect(page.getByRole("heading", { name: "Admin access required" })).toBeVisible();
    await expectNoSidewaysScroll(page);

    const apiRes = await request.get("/api/v1/repo-secrets", {
      headers: { authorization: `Bearer ${OPERATOR_KEY}` },
    });
    expect(apiRes.status()).toBe(403);

    const factoryWriteRes = await request.put("/api/v1/factory/files", {
      headers: { authorization: `Bearer ${OPERATOR_KEY}` },
      data: { path: "factory.yaml", content: "name: test\n", validateOnly: true },
    });
    expect(factoryWriteRes.status()).toBe(403);

    const unexpected = consoleErrors.filter((text) => !text.includes("401"));
    expect(unexpected).toEqual([]);
    consoleErrors.length = 0;
  });

  test("viewer sees role, cannot manage repo secrets or start benchmarks, and can sign out", async ({
    page,
    request,
    consoleErrors,
    isMobile,
  }) => {
    await signIn(page, VIEWER_KEY);
    if (isMobile) await openHomeDrawer(page);
    await page.getByRole("link", { name: "Account: vera" }).click();
    await expect(page.getByText(/^Viewer\./)).toBeVisible();
    await expectNoSidewaysScroll(page);

    const nav = page.getByRole("navigation", { name: "Settings" });
    await expect(nav.getByRole("link", { name: "Server factory" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Repo secrets" })).toHaveCount(0);

    await page.goto("/settings/admin/secrets");
    await expect(page.getByRole("heading", { name: "Admin access required" })).toBeVisible();

    const apiRes = await request.get("/api/v1/repo-secrets", {
      headers: { authorization: `Bearer ${VIEWER_KEY}` },
    });
    expect(apiRes.status()).toBe(403);

    await nav.getByRole("link", { name: "Benchmarks" }).click();
    await expect(page.getByRole("heading", { name: /benchmark/i }).first()).toBeVisible();

    await nav.getByRole("link", { name: "Account" }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByLabel("Email")).toBeVisible();
    const unexpected = consoleErrors.filter((text) => !text.includes("401"));
    expect(unexpected).toEqual([]);
    consoleErrors.length = 0;
  });
});
