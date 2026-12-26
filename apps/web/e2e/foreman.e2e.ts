import { expect, expectNoSidewaysScroll, type Page, test, useSampleData } from "./fixtures";

const foremanMessages = (page: Page) => page.getByRole("region", { name: "Foreman messages" });
const composerBox = (page: Page) =>
  page.getByRole("form", { name: "Message" }).first().getByRole("textbox");

test("creates a 0..N repo workspace, spawns a worker in mock mode, and opens the inline worker inspector", async ({
  page,
  isMobile,
}, testInfo) => {
  const wsName = `storefront-${testInfo.project.name}-${testInfo.retry}`;
  await page.goto("/foreman");

  const newWorkspaceBtn = page.getByRole("button", { name: "New workspace" }).first();
  await expect(newWorkspaceBtn).toBeVisible();
  await newWorkspaceBtn.click();

  const dialog = page.getByRole("dialog", { name: "New workspace" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Workspace name").fill(wsName);
  await dialog.getByLabel("Repositories (0 or more)").fill("acme-eng/storefront");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await dialog.getByLabel("Repositories (0 or more)").fill("acme-eng/payments-api");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog.getByRole("list", { name: "Attached repositories" }).getByRole("listitem")).toHaveCount(2);
  await dialog.getByLabel("Goal (optional)").fill("Ship checkout and webhook reliability fixes");
  await dialog.getByRole("button", { name: "Create workspace" }).click();

  await page.waitForURL(/\/foreman\?id=ws-/);
  await expect(page.getByRole("heading", { level: 1, name: wsName })).toBeVisible();
  await expect(page.getByRole("list", { name: "Workspace repositories" })).toContainText(
    "acme-eng/storefront",
  );
  await expect(page.getByRole("list", { name: "Workspace repositories" })).toContainText(
    "acme-eng/payments-api",
  );
  if (!isMobile) {
    await expect(
      page.getByRole("navigation", { name: "Runs" }).getByRole("link", { name: wsName }),
    ).toBeVisible();
  }
  await expectNoSidewaysScroll(page);

  // Switch workspace to 0 repos via Workspace Settings so mock worker runs completely offline without cloning.
  await page.getByRole("button", { name: "Settings" }).click();
  const settingsPanel = page.getByRole("complementary", { name: "Workspace settings panel" });
  await expect(settingsPanel).toBeVisible();
  await settingsPanel.getByRole("button", { name: "Remove acme-eng/storefront" }).click();
  await settingsPanel.getByRole("button", { name: "Remove acme-eng/payments-api" }).click();
  await settingsPanel.getByRole("button", { name: "Save changes" }).click();
  await expect(settingsPanel.getByRole("status")).toHaveText("Saved");
  await settingsPanel.getByRole("button", { name: "Close settings" }).click();
  await expect(page.getByText("No repos · Docs / research workspace")).toBeVisible();

  // Send a prompt to Foreman and verify async worker spawn + coalesced wake summary in mock mode.
  await composerBox(page).fill("Implement retry unit tests for webhooks");
  await composerBox(page).press("Control+Enter");

  await expect(foremanMessages(page)).toContainText("Started worker run", { timeout: 15_000 });
  const inspectBtn = foremanMessages(page).getByRole("button", { name: "Inspect" }).first();
  await expect(inspectBtn).toBeVisible();

  // Open the inline side-by-side worker inspector without leaving /foreman.
  const foremanUrl = page.url();
  await inspectBtn.click();
  const inspector = page.getByRole("complementary", { name: "Worker inspector panel" });
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole("tab", { name: "Transcript" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(inspector.getByRole("region", { name: "Worker transcript" })).toBeVisible();
  await inspector.getByRole("tab", { name: /^Changes/ }).click();
  await expect(inspector.getByRole("tab", { name: /^Changes/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(inspector.getByRole("link", { name: "Open full chat" })).toBeVisible();
  expect(page.url()).toBe(foremanUrl);
  await expectNoSidewaysScroll(page);

  // Close the inspector and verify background wake summary arrives in Foreman chat.
  await inspector.getByRole("button", { name: "Close worker inspector" }).click();
  await expect(foremanMessages(page)).toContainText("Update from workspace background work:", {
    timeout: 15_000,
  });

  // Toggle light and dark themes cleanly with zero sideways scroll.
  const themeBtn = page.getByRole("button", { name: /Switch to (light|dark) mode/ }).first();
  const wasDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
  await themeBtn.click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(!wasDark);
  await expectNoSidewaysScroll(page);
  await themeBtn.click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
    .toBe(wasDark);
});

test("supports docked multi-gate approvals and moving an existing run to a workspace", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const wsName = `approvals-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/workspaces", {
    data: {
      name: wsName,
      goal: "Verify multi-gate approvals and attaching standalone runs",
      repos: [],
    },
  });
  expect(wsRes.status()).toBe(201);
  const { workspace } = (await wsRes.json()) as { workspace: { id: string } };

  // Start two schema-migration Blueprint tasks (each pauses on schema_signoff) and attach both.
  const taskPrompts = [
    `Add database schema migration alpha ${testInfo.project.name}-${testInfo.retry}`,
    `Add database schema migration beta ${testInfo.project.name}-${testInfo.retry}`,
  ];
  for (const prompt of taskPrompts) {
    const taskRes = await request.post("/api/tasks", { data: { prompt } });
    const { task, openGate } = (await taskRes.json()) as {
      task: { id: string };
      openGate?: { id: string };
    };
    expect(openGate).toBeTruthy();
    const attachRes = await request.post(`/api/v1/workspaces/${workspace.id}/attach`, {
      data: { taskId: task.id },
    });
    expect(attachRes.status()).toBe(200);
  }

  await page.goto(`/foreman?id=${workspace.id}`);
  await expect(page.getByText("No repos · Docs / research workspace")).toBeVisible();

  const approvals = page.getByRole("list", { name: "Approvals" });
  await expect(approvals.getByRole("listitem")).toHaveCount(2, { timeout: 10_000 });
  // Foreman stays selectable in the composer target list while approvals wait.
  const targetSelect = page
    .getByRole("form", { name: "Message" })
    .first()
    .getByLabel("To", { exact: true });
  await expect(targetSelect).toContainText(`Foreman (${wsName})`);

  if (!isMobile) {
    const wsLink = page.getByRole("navigation", { name: "Runs" }).getByRole("link", {
      name: new RegExp(wsName),
    });
    await expect(wsLink).toContainText("2");
  }

  // Approve both gates from the docked bar.
  await approvals.getByRole("button", { name: /^Approve/ }).first().click();
  await expect(approvals.getByRole("listitem")).toHaveCount(1, { timeout: 15_000 });
  await approvals.getByRole("button", { name: /^Approve/ }).first().click();
  await expect(page.getByRole("list", { name: "Approvals" })).toHaveCount(0, { timeout: 15_000 });

  // Create a standalone run, then move it to the workspace from /chat?id=...
  const standalonePrompt = `Standalone run to move ${testInfo.project.name}-${testInfo.retry}`;
  const runRes = await request.post("/api/v1/runs", { data: { prompt: standalonePrompt } });
  const { run } = (await runRes.json()) as { run: { id: string } };

  await page.goto(`/chat?id=${run.id}`);
  await page.getByRole("button", { name: "Move run to workspace" }).click();
  const moveDialog = page.getByRole("dialog", { name: "Move run to workspace" });
  await expect(moveDialog).toBeVisible();
  await moveDialog.getByText(wsName, { exact: true }).click();
  await moveDialog.getByRole("button", { name: "Move to workspace" }).click();
  await expect(moveDialog).toBeHidden();

  const backLink = page.getByRole("link", { name: `Back to Foreman (${wsName})` });
  await expect(backLink).toBeVisible({ timeout: 10_000 });
  await backLink.click();
  await page.waitForURL(`**/foreman?id=${workspace.id}`);

  if (isMobile) {
    await page.getByRole("button", { name: /Workers/ }).click();
  }
  const workersPanel = page.getByRole("complementary", { name: "Workspace workers panel" });
  await expect(workersPanel).toContainText(standalonePrompt.slice(0, 40), { timeout: 10_000 });
  await expectNoSidewaysScroll(page);
});

test("loads sample workspace in static preview mode with zero console errors", async ({ page }) => {
  await useSampleData(page);
  await page.goto("/foreman?id=ws-sample-storefront");
  await expect(page.getByText("Sample Data Preview")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "storefront" })).toBeVisible();
  await expect(foremanMessages(page)).toContainText("Checkout currency migration");
  await expect(page.getByRole("list", { name: "Approvals" }).getByRole("listitem")).toHaveCount(1);
  await expectNoSidewaysScroll(page);
});
