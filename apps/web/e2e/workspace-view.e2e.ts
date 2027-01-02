import {
  expect,
  expectNoSidewaysScroll,
  homeContent,
  homeRegion,
  type Page,
  test,
  useSampleData,
} from "./fixtures";

const view = (page: Page) => page.getByRole("button", { name: /^Workspace view/ });
const runs = (page: Page) => page.getByRole("navigation", { name: "Runs", exact: true });
const reader = (page: Page) => page.getByRole("region", { name: "Messages", exact: true });
const draft = (page: Page) => page.getByRole("form", { name: "Message" }).getByRole("textbox");

async function choose(page: Page, name: "Auto" | "Simple" | "Advanced") {
  await view(page).click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
}

test.beforeEach(({ page }) => useSampleData(page));

test("Auto follows the available width and keeps touch tablets in Simple", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await expect(view(page)).toHaveAccessibleName(
    isMobile ? "Workspace view, Simple" : "Workspace view, Advanced",
  );
  await page.setViewportSize({ width: 820, height: 1180 });
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  await expect(runs(page)).toBeHidden();
  await page.setViewportSize({ width: 1180, height: 820 });
  await expect(view(page)).toHaveAccessibleName(
    isMobile ? "Workspace view, Simple" : "Workspace view, Advanced",
  );
  await choose(page, "Simple");
  await page.reload();
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  await view(page).click();
  await expect(page.getByRole("menuitemradio", { name: "Simple", exact: true })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.keyboard.press("Escape");
  await choose(page, "Advanced");
  await expect(runs(page)).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(view(page)).toHaveAccessibleName("Workspace view, Advanced");
  await choose(page, "Auto");
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  await expectNoSidewaysScroll(page);
});

test("switching views in another tab keeps the current session and its draft", async ({
  page,
  context,
}) => {
  const url = "/chat?id=task_01j9spec_checkout&session=sess-sample-task_01j9spec_checkout-task-worker";
  await page.goto(url);
  await draft(page).fill("Review the migration.");
  const other = await context.newPage();
  await useSampleData(other);
  await other.goto("/");
  await choose(other, "Advanced");
  await expect(view(page)).toHaveAccessibleName("Workspace view, Advanced");
  await choose(other, "Simple");
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  await other.close();
  await expect(page).toHaveURL(url);
  await expect(draft(page)).toHaveValue("Review the migration.");
});

test("switching views preserves a Blueprint worker, its draft and its approval", async ({ page }) => {
  const url = "/chat?id=task_01j9spec_checkout&session=sess-sample-task_01j9spec_checkout-task-worker";
  await page.goto(url);
  await draft(page).fill("Keep the old table.");
  const original = await draft(page).elementHandle();
  for (const mode of ["Simple", "Advanced", "Auto"] as const) {
    await choose(page, mode);
    await expect(page).toHaveURL(url);
    await expect(draft(page)).toHaveValue("Keep the old table.");
    expect(await original.evaluate((element) => element.isConnected)).toBe(true);
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await expectNoSidewaysScroll(page);
  }
});

test("one workflow session and review pane follow the selected view", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const url = "/chat?id=run_01j9cloud_000&job=wfj_01j9wf&step=wfs_01j9wf_2";
  await page.goto(url);
  await choose(page, "Advanced");
  await expect(page.getByTestId("workflow-transcript")).toContainText("Apply conflict");
  await page.getByRole("button", { name: /^Changes/ }).click();
  const scope = page.getByRole("combobox", { name: "Changes for" });
  await scope.selectOption({ label: "Main chat" });
  const resize = page.getByRole("separator", { name: "Resize review pane" });
  await resize.press("Home");
  await expect(resize).toHaveAttribute("aria-valuenow", "300");
  await choose(page, "Simple");
  await expect(runs(page)).toBeHidden();
  await expect(resize).toBeHidden();
  await expect(reader(page)).toBeHidden();
  await expect(scope).toHaveValue("run_01j9cloud_000");
  await choose(page, "Advanced");
  await expect(resize).toHaveAttribute("aria-valuenow", "300");
  await expect(reader(page)).toBeVisible();
  await expect(scope).toHaveValue("run_01j9cloud_000");
  await expect(page).toHaveURL(url);
  await expect(page.getByTestId("workflow-transcript")).toContainText("Apply conflict");
});

test("Simple links to the same factory tasks, Manager and Library and keeps the Manager draft", async ({
  page,
}) => {
  await page.goto("/manager?id=ws-sample-storefront");
  await choose(page, "Simple");
  const factory = page.getByRole("navigation", { name: "Factory", exact: true });
  const go = async (label: string) => {
    if (!(await factory.isVisible()))
      await page.getByRole("button", { name: "Show runs sidebar" }).click();
    await factory.getByRole("link", { name: label, exact: true }).click();
  };
  await draft(page).fill("Please review checkout.");
  await go("Tasks");
  await expect(page).toHaveURL(/manager\?id=ws-sample-storefront&panel=tasks/);
  await expect(page.getByRole("tabpanel", { name: /tasks/i })).toBeVisible();
  await go("Library");
  await expect(page.getByRole("tabpanel", { name: /library/i })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("tabpanel", { name: /tasks/i })).toBeVisible();
  await go("Manager");
  await expect(draft(page)).toHaveValue("Please review checkout.");
  await go("Runs");
  await expect(page.getByRole("button", { name: "Start run" })).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("Simple filters share the run list, search and unsent launch prompt", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Simple");
  const prompt = page.getByRole("textbox", { name: "What needs doing?" });
  const toggle = page.getByRole("button", { name: "New run", exact: true });
  await prompt.fill("Add a checkout test");
  await toggle.click();
  await expect(prompt).toBeHidden();
  const filters = page.getByRole("group", { name: "Filter runs" });
  await filters.getByRole("button", { name: /^Needs you/ }).click();
  await expect(homeRegion(page, "Needs you")).toBeVisible();
  await expect(homeRegion(page, "Working")).toBeHidden();
  await expect(homeRegion(page, "Done")).toBeHidden();
  await choose(page, "Advanced");
  await expect(prompt).toHaveValue("Add a checkout test");
  await expect(homeRegion(page, "Working")).toBeHidden();
  await choose(page, "Simple");
  await toggle.click();
  await expect(prompt).toHaveValue("Add a checkout test");
  await page.getByRole("link", { name: "Search runs" }).click();
  await page.getByRole("textbox", { name: "Search runs" }).fill("#191");
  await expect(homeContent(page).getByText("Bump the storefront base image to Node 22")).toBeVisible();
  await expect(filters.getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");
  await expectNoSidewaysScroll(page);
});

test("switching to Simple leaves a collapsed Advanced sidebar collapsed", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto("/chat?id=task_01j9run_egress");
  await choose(page, "Advanced");
  await page.getByRole("button", { name: "Hide sidebar" }).click();
  await choose(page, "Simple");
  await page.getByRole("button", { name: "Show runs sidebar" }).click();
  await expect(runs(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(runs(page)).toBeHidden();
  await choose(page, "Advanced");
  await expect(runs(page)).toBeHidden();
  await page.getByRole("button", { name: "Show sidebar" }).click();
  await expect(runs(page)).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("Simple keeps Manager approval actions reachable on a short screen", async ({
  page,
  isMobile,
}) => {
  await page.setViewportSize(isMobile ? { width: 320, height: 568 } : { width: 667, height: 375 });
  await page.goto("/manager?id=ws-sample-storefront");
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  const manager = page.getByRole("region", { name: "Factory Manager", exact: true });
  const messages = manager.getByRole("region", { name: "Factory Manager messages" });
  const approvals = manager.getByRole("list", { name: "Approvals" });
  const seeChanges = approvals.getByRole("button", { name: "See changes" });
  await draft(page).fill("Review first");
  await expect(approvals.getByRole("button", { name: "Approve", exact: true })).toBeInViewport({
    ratio: 0.99,
  });
  await expect(seeChanges).toBeInViewport({ ratio: 0.99 });
  await expect(draft(page)).toBeInViewport({ ratio: 0.99 });
  await expect.poll(() => messages.evaluate((node) => node.clientHeight)).toBeGreaterThan(40);
  await seeChanges.click();
  await expect(page.getByRole("tab", { name: /^Changes/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Back to Factory Manager" }).click();
  await expect(draft(page)).toHaveValue("Review first");
  await expect(seeChanges).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("Simple opens the focused Manager pane without rearranging saved desktop splits", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const key = "deepfactory:manager-multiplexer:ws-sample-storefront";
  const layout = {
    version: 2,
    focusedPaneId: "work",
    width: 620,
    paneTree: {
      kind: "split",
      id: "root",
      direction: "row",
      ratio: 0.42,
      first: { kind: "pane", id: "work", tabs: ["tasks"], activeTabId: "tasks" },
      second: { kind: "pane", id: "docs", tabs: ["library"], activeTabId: "library" },
    },
  };
  await page.addInitScript(
    ({ key, layout }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(layout));
    },
    { key, layout },
  );
  await page.goto("/manager?id=ws-sample-storefront");
  await choose(page, "Advanced");
  const tasks = page.getByRole("tabpanel", { name: /tasks/i });
  const library = page.getByRole("tabpanel", { name: /library/i });
  const resize = page.getByRole("separator", { name: "Resize panels" });
  await expect(tasks).toBeVisible();
  await expect(library).toBeVisible();
  await expect(resize).toHaveAttribute("aria-valuenow", String(layout.width));
  await choose(page, "Simple");
  const factory = page.getByRole("navigation", { name: "Factory", exact: true });
  await factory.getByRole("link", { name: "Library" }).click();
  await expect(tasks).toBeHidden();
  await expect(library).toBeVisible();
  await expect(resize).toBeHidden();
  await factory.getByRole("link", { name: "Tasks" }).click();
  await expect(tasks).toBeVisible();
  await expect(library).toBeHidden();
  await choose(page, "Advanced");
  await expect(tasks).toBeVisible();
  await expect(library).toBeVisible();
  await expect(resize).toHaveAttribute("aria-valuenow", String(layout.width));
  await expect
    .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key)!), key))
    .toEqual(layout);
  await expectNoSidewaysScroll(page);
});
