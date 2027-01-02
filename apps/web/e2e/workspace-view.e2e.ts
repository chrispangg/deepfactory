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

test("Simple keeps workflow handoffs in the conversation and technical context in Details", async ({ page }) => {
  const url = "/chat?id=run_01j9cloud_000&job=wfj_01j9wf&step=wfs_01j9wf_2";
  await page.goto(url);
  await choose(page, "Simple");
  const details = page.getByRole("button", { name: "Details", exact: true });
  await expect(reader(page).getByRole("button", { name: "2 handoffs" })).toBeInViewport();
  await expect(reader(page).getByText(/Plan revision/)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Apply guardrail fix.*Failed/ })).toBeVisible();
  await details.click();
  const panel = page.getByRole("region", { name: "Details", exact: true });
  await expect(panel.getByText(/Plan revision 1 · step 3/)).toBeVisible();
  await expect(panel.getByRole("link", { name: /Open full child run/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details).toBeFocused();
  await reader(page).getByRole("button", { name: "View step details" }).click();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(url);
  await expectNoSidewaysScroll(page);
});

test("Simple keeps private Factory Manager context available on demand", async ({ page }) => {
  await page.goto("/manager?id=ws-sample-storefront");
  await choose(page, "Simple");
  await draft(page).fill("Check the migration first.");
  const details = page.getByRole("button", { name: "Factory details", exact: true });
  await expect(page.getByText("Private to you", { exact: true })).toBeVisible();
  await expect(page.getByTestId("manager-effective-factory")).toHaveCount(0);
  await details.click();
  const dialog = page.getByRole("dialog", { name: "Factory details" });
  await expect(dialog.getByTestId("manager-effective-factory")).toContainText("acme-engineering");
  await expect(dialog).toContainText("storefront");
  await page.keyboard.press("Escape");
  await expect(details).toBeFocused();
  await expect(draft(page)).toHaveValue("Check the migration first.");
  await expectNoSidewaysScroll(page);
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
  const tasks = page.getByRole("tabpanel", { name: /tasks/i });
  await expect(tasks.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Factory panels" })).toBeHidden();
  const list = tasks.getByRole("list", { name: "Task list" });
  await expect(list.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await list.getByRole("button", { name: /DF-1 .*Add idempotency keys/ }).click();
  await expect(page.getByRole("dialog").getByRole("region", { name: "Linked runs" })).toBeVisible();
  await page.keyboard.press("Escape");
  await go("Library");
  const library = page.getByRole("tabpanel", { name: /library/i });
  await expect(library.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await library.getByRole("button", { name: /egress-audit-run/ }).click();
  await expect(library.getByRole("note")).toContainText("Worker-authored internal note");
  await library.getByRole("button", { name: "Factory Library", exact: true }).click();
  await page.goBack();
  await expect(page.getByRole("tabpanel", { name: /tasks/i })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open panels" })).toHaveCount(0);
  await go("Schedules");
  await expect(page).toHaveURL(/manager\?id=ws-sample-storefront&panel=schedules/);
  const schedules = page.getByRole("tabpanel", { name: "Factory schedules panel" });
  await expect(schedules).toBeVisible();
  await expect(page.getByRole("tablist", { name: "Factory panels" })).toBeHidden();
  await go("Factory Settings");
  await expect(page).toHaveURL(/manager\?id=ws-sample-storefront&panel=settings/);
  const settings = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settings.getByLabel("Factory name")).toHaveValue("storefront");
  await expect(page.getByRole("tablist", { name: "Factory panels" })).toBeHidden();
  await go("Manager");
  await expect(draft(page)).toHaveValue("Please review checkout.");
  await go("Runs");
  await expect(page.getByRole("button", { name: "New run", exact: true })).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("Simple filters share the run list, search and unsent launch prompt", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Simple");
  const prompt = page.getByRole("textbox", { name: "What needs doing?" });
  const toggle = page.getByRole("button", { name: "New run", exact: true });
  await expect(prompt).toBeHidden();
  await expect(homeRegion(page, "Needs you").getByRole("link").first()).toBeInViewport();
  await toggle.click();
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

test("Simple starts with a run list and reveals each approval before a decision", async ({ page }) => {
  await page.goto("/");
  await choose(page, "Simple");
  const inbox = homeContent(page);
  const review = inbox.getByRole("button", { name: /^Review approval/ }).first();
  await expect(inbox.getByRole("form", { name: "New run" })).toBeHidden();
  await expect(inbox.getByRole("button", { name: /^Approve:/ })).toHaveCount(0);
  await expect(review).toBeInViewport();
  await review.click();
  await expect(inbox.getByRole("button", { name: /^Approve:/ })).toBeVisible();
  await expect(inbox.getByRole("list", { name: "Approvals" })).toContainText("idempotency_keys");
  await inbox.getByRole("button", { name: /^Close review/ }).click();
  await expect(inbox.getByRole("button", { name: /^Approve:/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Show runs sidebar" }).click();
  await runs(page).getByRole("link", { name: "New run" }).click();
  await expect(page.getByRole("textbox", { name: "What needs doing?" })).toBeVisible();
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
  const startSize = isMobile ? { width: 320, height: 568 } : { width: 667, height: 375 };
  await page.setViewportSize(startSize);
  await page.goto("/manager?id=ws-sample-storefront");
  await expect(view(page)).toHaveAccessibleName("Workspace view, Simple");
  const manager = page.getByRole("region", { name: "Factory Manager", exact: true });
  const messages = manager.getByRole("region", { name: "Factory Manager messages" });
  const approvals = manager.getByRole("list", { name: "Approvals" });
  const seeChanges = approvals.getByRole("button", { name: "See changes" });
  const text = "Review first\nKeep the old schema.";
  await draft(page).fill(text);
  await manager.getByRole("button", { name: "Review approval" }).click();
  for (const size of [startSize, { width: 568, height: 320 }, { width: 480, height: 320 }]) {
    await page.setViewportSize(size);
    await expect(approvals.getByText(/Approve adding/)).toBeInViewport({ ratio: 0.1 });
    await expect(approvals.getByRole("button", { name: "Approve", exact: true })).toBeInViewport({
      ratio: 0.99,
    });
    await expect(seeChanges).toBeInViewport({ ratio: 0.99 });
    await expect(draft(page)).toBeInViewport({ ratio: 0.99 });
    await expect.poll(() => messages.evaluate((node) => node.clientHeight)).toBeGreaterThan(40);
  }
  await seeChanges.click();
  await expect(page.getByRole("tab", { name: /^Changes/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Back to Factory Manager" }).click();
  await expect(draft(page)).toHaveValue(text);
  await expect(seeChanges).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("folding approvals in Simple keeps a revision addressed to its gate", async ({ page }) => {
  await page.goto("/manager?id=ws-sample-storefront");
  await choose(page, "Simple");
  const manager = page.getByRole("region", { name: "Factory Manager", exact: true });
  const approvals = manager.getByRole("list", { name: "Approvals" });
  const target = manager.getByRole("combobox", { name: "To", exact: true });
  await expect(approvals).toBeHidden();
  await expect(target).toBeHidden();
  await manager.getByRole("button", { name: "Review approval" }).click();
  await approvals.getByRole("button", { name: "Ask for changes" }).click();
  await draft(page).fill("Use a unique key");
  const gate = await target.inputValue();
  await expect(target.locator("option:checked")).toHaveText(/^Revise:/);
  await manager.getByRole("button", { name: "Hide approval" }).click();
  await expect(approvals).toBeHidden();
  await expect(target).toBeVisible();
  await expect(target).toHaveValue(gate);
  await expect(draft(page)).toHaveValue("Use a unique key");
  await choose(page, "Advanced");
  await expect(approvals).toBeVisible();
  await expect(target).toHaveValue(gate);
  await choose(page, "Simple");
  await expect(target).toHaveValue(gate);
  await expect(draft(page)).toHaveValue("Use a unique key");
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
