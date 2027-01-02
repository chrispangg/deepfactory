import { expect, expectNoSidewaysScroll, openRunAction, type Page, test, useSampleData } from "./fixtures";

const managerMessages = (page: Page) => page.getByRole("region", { name: "Factory Manager messages" });
const composerBox = (page: Page) =>
  page.getByRole("form", { name: "Message" }).first().getByRole("textbox");

async function chooseAdvanced(page: Page) {
  await page.getByRole("button", { name: /^Workspace view/ }).click();
  await page.getByRole("menuitemradio", { name: "Advanced", exact: true }).click();
}

async function openPanel(
  page: Page,
  name: "Tasks" | "Library" | "Runs" | "Settings",
  isMobile: boolean,
) {
  if (isMobile) {
    const addPanel = page.getByRole("button", { name: "Add panel" });
    const openPanels = page.getByRole("button", { name: "Open panels" });
    const label = name === "Settings" ? "Factory Settings" : name;
    const link = page
      .getByRole("navigation", { name: "Factory", exact: true })
      .getByRole("link", { name: label, exact: true });
    // Wait for the workspace to choose its mobile shell: Simple nav or Advanced panels.
    await expect(link.or(addPanel).or(openPanels).first()).toBeVisible({ timeout: 15_000 });
    if (await link.isVisible()) {
      await link.click();
      return;
    }
    if (!(await addPanel.isVisible())) {
      await openPanels.click();
      await expect(addPanel).toBeVisible();
    }
  }
  const tab = page.getByRole("tab", { name: new RegExp(`^${name}`) });
  if ((await tab.count()) > 0 && (await tab.first().isVisible())) {
    await tab.first().click();
    return;
  }
  await page.getByRole("button", { name: "Add panel" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await expect(page.getByRole("tab", { name: new RegExp(`^${name}`) })).toBeVisible();
}

// Minimal 1x1 red PNG for Library binary media preview tests.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

test("creates a 0..N repo factory via 3-field modal, spawns a worker, and opens the inline worker inspector", async ({
  page,
  isMobile,
}, testInfo) => {
  const wsName = `storefront-${testInfo.project.name}-${testInfo.retry}`;
  await page.goto("/manager");

  const newWorkspaceBtn = page.getByRole("button", { name: "New factory" }).first();
  await expect(newWorkspaceBtn).toBeVisible();
  await newWorkspaceBtn.click();

  const dialog = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill(wsName);
  await dialog.getByLabel("Repository(s)").selectOption("acme-eng/storefront");
  await dialog.getByLabel("Custom repository").fill("acme-eng/payments-api");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(
    dialog.getByRole("list", { name: "Attached repositories" }).getByRole("listitem"),
  ).toHaveCount(2);
  await dialog
    .getByLabel("Goal / Standing instructions")
    .fill("Ship checkout and webhook reliability fixes\nKeep PRs small and verified.");
  await dialog.getByRole("button", { name: "Create factory" }).click();

  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await page.waitForURL(/\/manager\?id=ws-/);
  await expect(page.getByRole("heading", { level: 1, name: wsName })).toHaveCount(0);
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  await expect(page.getByRole("list", { name: "Factory repositories" })).toContainText(
    "acme-eng/storefront",
    { timeout: 10_000 },
  );
  await expect(page.getByRole("list", { name: "Factory repositories" })).toContainText(
    "acme-eng/payments-api",
  );
  if (!isMobile) {
    await expect(
      page.getByRole("navigation", { name: "Runs" }).getByRole("link", { name: wsName }),
    ).toBeVisible();
  }
  await expectNoSidewaysScroll(page);

  if (isMobile) await page.keyboard.press("Escape");
  // Switch factory to 0 repos via Factory Settings so mock worker runs completely offline without cloning.
  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel).toBeVisible();
  await settingsPanel.getByLabel("Factory name").fill(wsName);
  await settingsPanel.getByRole("button", { name: "Remove acme-eng/storefront" }).click();
  await settingsPanel.getByRole("button", { name: "Remove acme-eng/payments-api" }).click();
  await settingsPanel.getByRole("button", { name: "Save changes" }).click();
  await expect(settingsPanel.getByRole("status")).toHaveText("Saved");
  if (isMobile) {
    await page
      .getByRole("navigation", { name: "Factory", exact: true })
      .getByRole("link", { name: "Manager", exact: true })
      .click();
  } else {
    await page.getByRole("button", { name: "Close Settings tab" }).click();
  }
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  await expect(page.getByText("No repos · Docs / research factory")).toBeVisible();
  if (isMobile) await page.keyboard.press("Escape");

  // Send a prompt to the Factory Manager and verify async worker spawn + coalesced wake summary in mock mode.
  await composerBox(page).fill("Implement retry unit tests for webhooks");
  await composerBox(page).press("Control+Enter");

  // Tool calls stay folded behind a compact "Worked through N actions" summary, like the
  // cloud-agent chat's worked fold, instead of rendering activity cards after the reply.
  const activityFold = managerMessages(page)
    .locator("details")
    .filter({ hasText: /Worked through \d+ action/ })
    .first();
  await expect(activityFold).toBeVisible({ timeout: 15_000 });
  await expect(activityFold).not.toHaveAttribute("open");
  await expect(
    managerMessages(page).getByRole("button", { name: "Inspect" }).first(),
  ).toBeHidden();
  await activityFold.locator("summary").first().click();
  await expect(managerMessages(page)).toContainText("Started worker run");
  const inspectBtn = managerMessages(page).getByRole("button", { name: "Inspect" }).first();
  await expect(inspectBtn).toBeVisible();

  // Open the inline side-by-side worker inspector without leaving /manager.
  const managerUrl = page.url();
  await inspectBtn.click();
  const inspector = page.getByRole("tabpanel", { name: "Worker inspector panel" });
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
  expect(page.url()).toBe(managerUrl);
  await expectNoSidewaysScroll(page);

  // Close the inspector and verify background wake summary arrives in Factory Manager chat.
  await inspector.getByRole("button", { name: "Close worker inspector" }).click();
  await expect(managerMessages(page)).toContainText("Update from factory background work:", {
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

test("supports docked multi-gate approvals and moving an existing run to a factory", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const wsName = `approvals-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/factories", {
    data: {
      name: wsName,
      goal: "Verify multi-gate approvals and attaching standalone runs",
      repos: [],
    },
  });
  expect(wsRes.status()).toBe(201);
  const { factory } = (await wsRes.json()) as { factory: { id: string } };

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
    const attachRes = await request.post(`/api/v1/factories/${factory.id}/attach`, {
      data: { blueprintRunId: task.id },
    });
    expect(attachRes.status()).toBe(200);
  }

  await page.goto(`/manager?id=${factory.id}`);
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  await expect(page.getByText("No repos · Docs / research factory")).toBeVisible();
  if (isMobile) await page.keyboard.press("Escape");

  if (isMobile) await page.getByRole("button", { name: "Review 2 approvals" }).click();
  const approvals = page.getByRole("list", { name: "Approvals" });
  await expect(approvals.getByRole("listitem")).toHaveCount(2, { timeout: 10_000 });
  const targetSelect = page
    .getByRole("form", { name: "Message" })
    .first()
    .getByLabel("To", { exact: true });
  await expect(targetSelect).toContainText(`Factory Manager (${wsName})`);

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

  // Create a standalone run, then move it to the factory from /chat?id=...
  const standalonePrompt = `Standalone run to move ${testInfo.project.name}-${testInfo.retry}`;
  const runRes = await request.post("/api/v1/runs", { data: { prompt: standalonePrompt } });
  const { run } = (await runRes.json()) as { run: { id: string } };

  await page.goto(`/chat?id=${run.id}`);
  await openRunAction(page, "Move run to factory");
  const moveDialog = page.getByRole("dialog", { name: "Move run to factory" });
  await expect(moveDialog).toBeVisible();
  await moveDialog.getByText(wsName, { exact: true }).click();
  await moveDialog.getByRole("button", { name: "Move to factory" }).click();
  await expect(moveDialog).toBeHidden();

  const backLink = page.getByRole("link", { name: `Back to Factory Manager (${wsName})` });
  await expect(backLink).toBeVisible({ timeout: 10_000 });
  await backLink.click();
  await page.waitForURL(`**/manager?id=${factory.id}`);

  if (isMobile) await chooseAdvanced(page);
  await openPanel(page, "Runs", isMobile);
  const runsPanel = page.getByRole("tabpanel", { name: "Factory runs panel" });
  await expect(runsPanel).toContainText(standalonePrompt.slice(0, 40), { timeout: 10_000 });
  await expectNoSidewaysScroll(page);
});

async function seedFactoryWithGate(
  request: import("@playwright/test").APIRequestContext,
  name: string,
) {
  const factoryRes = await request.post("/api/v1/factories", {
    data: { name, goal: "Verify scoped role UI", repos: [] },
  });
  expect(factoryRes.status()).toBe(201);
  const { factory } = (await factoryRes.json()) as { factory: { id: string } };
  const taskRes = await request.post("/api/tasks", {
    data: { prompt: `Add database schema migration for ${name}` },
  });
  const { task, openGate } = (await taskRes.json()) as {
    task: { id: string };
    openGate?: { id: string };
  };
  expect(openGate).toBeTruthy();
  const attachRes = await request.post(`/api/v1/factories/${factory.id}/attach`, {
    data: { blueprintRunId: task.id },
  });
  expect(attachRes.status()).toBe(200);
  return factory;
}

test("a factory-scoped approver sees read-only factory copy and can approve gates", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const factory = await seedFactoryWithGate(
    request,
    `approver-${testInfo.project.name}-${testInfo.retry}`,
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        user: "ava",
        role: "approver",
        authEnabled: true,
        factories: [factory.id],
      },
    }),
  );
  await page.goto(`/manager?id=${factory.id}`);
  await expect(
    page.getByText(
      "Your account has read-only access to this factory and can answer approval gates.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("form", { name: "Message" })).toHaveCount(0);
  const approvals = page.getByRole("list", { name: "Approvals" });
  await expect(approvals.getByRole("listitem")).toHaveCount(1);
  await expect(approvals.getByRole("button", { name: /^Approve/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
  if (!isMobile) {
    await expect(
      page.getByRole("navigation", { name: "Runs" }).getByRole("button", { name: "New factory" }),
    ).toHaveCount(0);
  }
  await expectNoSidewaysScroll(page);
});

test("a factory-scoped manager can message and manage tasks but cannot approve or change settings", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const factory = await seedFactoryWithGate(
    request,
    `manager-${testInfo.project.name}-${testInfo.retry}`,
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        user: "mia",
        role: "manager",
        authEnabled: true,
        factories: [factory.id],
      },
    }),
  );
  await page.goto(`/manager?id=${factory.id}`);
  await expect(page.getByRole("form", { name: "Message" })).toBeVisible();
  if (isMobile) await page.getByRole("button", { name: "Review approval" }).click();
  await expect(
    page.getByText("Your account can message the Factory Manager but cannot approve human gates."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
  if (isMobile) await openPanel(page, "Tasks", isMobile);
  await expect(page.getByRole("button", { name: "New task" })).toBeVisible();
  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel).toBeVisible();
  await expect(settingsPanel.getByRole("button", { name: "Save changes" })).toHaveCount(0);
  await expect(settingsPanel.getByRole("button", { name: "Promote to factory/ PR" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});

test("supports Variant A Task Board CRUD, List/Kanban toggle, live updates, and Promote to factory/ PR", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const wsName = `board-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/factories", {
    data: {
      name: wsName,
      goal: "Ship checkout idempotency and multi-currency ledger",
      instructions: "Always include migration rollback tests.",
      repos: [{ codeForge: "github", owner: "acme-eng", name: "storefront", baseBranch: "main" }],
    },
  });
  expect(wsRes.status()).toBe(201);
  const { factory } = (await wsRes.json()) as { factory: { id: string } };

  // Seed initial tasks across states.
  const taskDescription = "Retry ledger migration description — only readable after opening the task.";
  const taskNotes = "Running migration dry-run";
  await request.post(`/api/v1/factories/${factory.id}/tasks`, {
    data: {
      title: "Migrate ledger columns",
      description: taskDescription,
      status: "in_progress",
      priority: "high",
      tags: ["db", "payments"],
      notes: taskNotes,
    },
  });
  await request.post(`/api/v1/factories/${factory.id}/tasks`, {
    data: {
      title: "Sign off currency schema",
      status: "needs_you",
      priority: "urgent",
      tags: ["gate"],
      notes: "Waiting for schema review",
    },
  });
  await request.post(`/api/v1/factories/${factory.id}/tasks`, {
    data: {
      title: "Old cancelled spike",
      status: "cancelled",
      priority: "low",
    },
  });

  await page.goto(`/manager?id=${factory.id}`);
  if (isMobile) await chooseAdvanced(page);
  await openPanel(page, "Tasks", isMobile);
  const tasksPanel = page.getByRole("tabpanel", { name: "Factory tasks panel" });
  await expect(tasksPanel).toBeVisible();
  await expect(tasksPanel).toContainText("DF-1");
  await expect(tasksPanel).toContainText("Migrate ledger columns");
  await expect(tasksPanel).toContainText("DF-2");
  await expect(tasksPanel).not.toContainText("Old cancelled spike");
  // List cards keep taskKey/title/tags/chips but never render description or notes before a click.
  await expect(tasksPanel).not.toContainText(taskDescription);
  await expect(tasksPanel).not.toContainText(taskNotes);

  // Toggle Cancelled filter to reveal DF-3.
  await tasksPanel.getByLabel(/Cancelled/).check();
  await expect(tasksPanel).toContainText("Old cancelled spike");
  await tasksPanel.getByLabel(/Cancelled/).uncheck();

  // Create a new task from the UI.
  await tasksPanel.getByRole("button", { name: "New task" }).click();
  await tasksPanel.getByLabel("Title").fill("Add webhook replay tests");
  await tasksPanel.getByLabel("Tags (comma-separated)").fill("webhooks, tests");
  await tasksPanel.getByLabel("Live notes").fill("Queued behind ledger migration");
  await tasksPanel.getByRole("button", { name: "Create task" }).click();
  await expect(tasksPanel).toContainText("Add webhook replay tests");
  await expect(tasksPanel).toContainText("DF-4");

  // Change status via inline status select.
  await tasksPanel.getByLabel("Status for DF-4").selectOption("done");
  await expect(tasksPanel.getByLabel("Status for DF-4")).toHaveValue("done");

  // Live SSE update from backend API appears without reloading.
  await request.post(`/api/v1/factories/${factory.id}/tasks`, {
    data: {
      title: "Live SSE task from Factory Manager",
      status: "queued",
      priority: "medium",
    },
  });
  await expect(tasksPanel).toContainText("Live SSE task from Factory Manager", { timeout: 10_000 });

  // Switch to 4-column Kanban mode and verify all 4 columns + zero horizontal overflow.
  await tasksPanel.getByRole("button", { name: "Kanban" }).click();
  for (const heading of ["Queued", "In Progress", "Needs You & Review", "Done"]) {
    await expect(tasksPanel.getByRole("region", { name: heading })).toBeVisible();
  }
  await expect(tasksPanel.getByRole("region", { name: "In Progress" })).toContainText(
    "Migrate ledger columns",
  );
  await expect(tasksPanel.getByRole("region", { name: "In Progress" })).not.toContainText(
    taskDescription,
  );
  await expect(tasksPanel.getByRole("region", { name: "In Progress" })).not.toContainText(
    taskNotes,
  );
  await expect(tasksPanel.getByRole("region", { name: "Done" })).toContainText(
    "Add webhook replay tests",
  );
  await expectNoSidewaysScroll(page);

  // Switch back to List view; opening the task reveals description and notes in its detail dialog.
  await tasksPanel.getByRole("button", { name: "List" }).click();
  await tasksPanel.getByRole("button", { name: "Migrate ledger columns", exact: true }).click();
  const taskDetailDialog = page.locator('[data-slot="task-detail-dialog"]');
  await expect(taskDetailDialog).toBeVisible();
  await expect(taskDetailDialog).toContainText(taskDescription);
  await expect(taskDetailDialog).toContainText(taskNotes);
  await page.keyboard.press("Escape");
  await expect(taskDetailDialog).toBeHidden();
  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel).toBeVisible();

  const definitionSelect = settingsPanel.getByLabel("Factory definition", { exact: true });
  await expect(definitionSelect).toBeVisible();
  await expect(definitionSelect.locator("option")).toHaveText([
    "Auto (repo definition if present)",
    "Server definition",
    "Repository definition only",
  ]);
  await definitionSelect.selectOption("server");
  await settingsPanel.getByLabel("Factory definition name").fill("acme-platform");
  const saveRequest = page.waitForRequest(
    (req) =>
      req.method() === "PATCH" && req.url().endsWith(`/api/v1/factories/${factory.id}`),
  );
  await settingsPanel.getByRole("button", { name: "Save changes" }).click();
  expect((await saveRequest).postDataJSON()).toMatchObject({
    definitionMode: "server",
    definitionName: "acme-platform",
  });
  await expect(settingsPanel.getByRole("status")).toHaveText("Saved");

  await settingsPanel.getByRole("button", { name: "Promote to factory/ PR" }).click();
  await expect(settingsPanel).toContainText("Spec valid", { timeout: 10_000 });
  const generatedList = settingsPanel.getByRole("list", { name: "Generated factory files" });
  await expect(generatedList).toContainText("factory.yaml");
  await expect(generatedList).toContainText("workers/foreman/worker.md");
  await expect(generatedList).toContainText("workers/builder/worker.md");
  await expect(generatedList).toContainText("workers/reviewer/worker.md");

  // Offline/unauthenticated server disables live PR button and explains why cleanly.
  await expect(settingsPanel.getByRole("note")).toBeVisible();
  await expect(settingsPanel.getByRole("button", { name: "Open factory/ PR" })).toBeDisabled();
  const offlinePromoteRes = await request.post(
    `/api/v1/factories/${factory.id}/promote-factory-pr`,
    { data: { dryRun: false } },
  );
  expect(offlinePromoteRes.status()).toBe(400);
  const offlineBody = (await offlinePromoteRes.json()) as {
    ok: boolean;
    code: string;
    files?: Array<{ path: string }>;
  };
  expect(offlineBody.ok).toBe(false);
  expect(offlineBody.files?.length).toBeGreaterThanOrEqual(4);
  await expectNoSidewaysScroll(page);
});

test("supports Library browser, Markdown & PNG previews, revision diff, rollback, and worker callout", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const wsName = `library-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/factories", {
    data: {
      name: wsName,
      goal: "Test Library documents, revisions, and media previews",
      repos: [],
    },
  });
  expect(wsRes.status()).toBe(201);
  const { factory } = (await wsRes.json()) as { factory: { id: string } };

  // Seed MEMORY.md (human), internal worker note (worker), and binary PNG in media/.
  await request.put(`/api/v1/factories/${factory.id}/documents`, {
    data: {
      path: "MEMORY.md",
      content: "# Factory Memory\n\nPrimary store is SQLite locally and Postgres in production.\n",
      authorKind: "human",
      summary: "Seed memory",
    },
  });
  await request.put(`/api/v1/factories/${factory.id}/documents`, {
    data: {
      path: "internal/worker-audit.md",
      content: "# Worker Audit\n\nObserved flaky timeout on retry backoff test.\n",
      authorKind: "worker",
      authorRunId: "run-worker-1",
      summary: "Worker audit report",
    },
  });
  await request.put(`/api/v1/factories/${factory.id}/documents`, {
    data: {
      path: "media/demo-capture.png",
      content: TINY_PNG_BASE64,
      encoding: "base64",
      contentType: "image/png",
      authorKind: "worker",
      summary: "Captured verification screenshot",
    },
  });

  await page.goto(`/manager?id=${factory.id}`);
  await openPanel(page, "Library", isMobile);

  const libraryPanel = page.getByRole("tabpanel", { name: "Factory library panel" });
  await expect(libraryPanel).toBeVisible();
  await expect(libraryPanel).toContainText("MEMORY.md");
  await expect(libraryPanel).toContainText("worker-audit.md");
  await expect(libraryPanel).toContainText("demo-capture.png");

  // Create a new Markdown document in docs/ from the UI.
  await libraryPanel.getByRole("button", { name: "New document" }).click();
  await libraryPanel.getByLabel("File path inside docs/").fill("release-notes.md");
  await libraryPanel.getByLabel("Revision summary (optional)").fill("Initial release draft");
  await libraryPanel
    .getByLabel("Content (Markdown / text)")
    .fill("# Release Notes\n\n- Added Task Board\n- Added Library\n");
  await libraryPanel.getByRole("button", { name: "Save document" }).click();
  await expect(libraryPanel).toContainText("docs/release-notes.md");
  await expect(libraryPanel).toContainText("Added Task Board");

  // Inline edit to create v2.
  await libraryPanel.getByRole("button", { name: "Edit" }).click();
  await libraryPanel.getByLabel("Revision summary (optional)").fill("Add promote PR bullet");
  await libraryPanel
    .getByLabel("Content")
    .fill("# Release Notes\n\n- Added Task Board\n- Added Library\n- Added Promote to factory/ PR\n");
  await libraryPanel.getByRole("button", { name: "Save revision" }).click();
  await expect(libraryPanel).toContainText("Added Promote to factory/ PR");
  await expect(libraryPanel).toContainText("v2");

  // Open Revision History, verify diff, and non-destructively Rollback to v1 (creating v3).
  await libraryPanel.getByRole("button", { name: /History \(2\)/ }).click();
  const revList = libraryPanel.getByRole("list", { name: "Document revisions" });
  await expect(revList.getByRole("listitem")).toHaveCount(2);
  const diffSection = libraryPanel.getByRole("region", { name: "Revision diff" });
  await expect(diffSection).toContainText("Added Promote to factory/ PR");
  await libraryPanel.getByRole("button", { name: "Rollback to v1" }).click();
  await expect(libraryPanel).toContainText("Restored v1 as v3", { timeout: 10_000 });
  await expect(revList.getByRole("listitem")).toHaveCount(3);

  // Switch back to Preview and confirm v1 content is restored.
  await libraryPanel.getByRole("button", { name: "Preview" }).click();
  await expect(libraryPanel).toContainText("Added Task Board");
  await expect(libraryPanel).not.toContainText("Added Promote to factory/ PR");

  // Navigate back to Library browser and check untrusted worker callout on internal/ doc.
  await libraryPanel.getByRole("button", { name: "Factory Library", exact: true }).click();
  await libraryPanel.getByRole("button", { name: /worker-audit\.md/ }).click();
  await expect(libraryPanel.getByRole("note")).toContainText("Worker-authored internal note");

  // Check binary PNG preview in media/.
  await libraryPanel.getByRole("button", { name: "Factory Library", exact: true }).click();
  await libraryPanel.getByRole("button", { name: /demo-capture\.png/ }).click();
  const img = libraryPanel.getByRole("img", { name: "media/demo-capture.png" });
  await expect(img).toBeVisible();
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);

  // Live SSE update when the Factory Manager writes a new plan document via API.
  await libraryPanel.getByRole("button", { name: "Factory Library", exact: true }).click();
  await request.put(`/api/v1/factories/${factory.id}/documents`, {
    data: {
      path: "plans/phase2-rollout.md",
      content: "# Phase 2 Rollout\n\nShip UI cleanly.\n",
      authorKind: "manager",
    },
  });
  await expect(libraryPanel).toContainText("phase2-rollout.md", { timeout: 10_000 });
  await expectNoSidewaysScroll(page);
});

test("loads sample factory in static preview mode with Tasks, Library, and zero console errors", async ({
  page,
  isMobile,
}) => {
  await useSampleData(page);
  await page.goto("/manager?id=ws-sample-storefront");
  await expect(page.getByText("Sample Data Preview")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "storefront" })).toHaveCount(0);
  if (!isMobile) {
    await expect(
      page.getByRole("navigation", { name: "Runs" }).getByRole("link", { name: /^storefront/ }),
    ).toBeVisible();
  }
  await expect(managerMessages(page)).toContainText("Checkout currency migration");
  if (isMobile) await page.getByRole("button", { name: "Review approval" }).click();
  await expect(page.getByRole("list", { name: "Approvals" }).getByRole("listitem")).toHaveCount(1);

  await openPanel(page, "Tasks", isMobile);
  const sampleTasksPanel = page.getByRole("tabpanel", { name: "Factory tasks panel" });
  await expect(sampleTasksPanel).toContainText("DF-1");
  const sampleDescription =
    "Ensure retried checkouts never charge twice and duplicate webhooks return 200.";
  const sampleNotes = "Waiting on schema_signoff gate for 0014_idempotency_ledger.sql.";
  await expect(sampleTasksPanel).not.toContainText(sampleDescription);
  await expect(sampleTasksPanel).not.toContainText(sampleNotes);
  await sampleTasksPanel.getByRole("button", { name: /Add idempotency keys/ }).click();
  const taskDetail = page.locator('[data-slot="task-detail-dialog"]');
  await expect(taskDetail).toBeVisible();
  await expect(taskDetail).toContainText(sampleDescription);
  await expect(taskDetail).toContainText(sampleNotes);
  await expect(taskDetail.getByRole("heading", { name: "Agent Runs (1)" })).toBeVisible();
  await expect(taskDetail.getByRole("heading", { name: "Blueprint Runs (1)" })).toBeVisible();
  await expect(taskDetail.getByText("Failed", { exact: true })).toBeVisible();
  await expect(taskDetail.getByText("Waiting on gate", { exact: true })).toBeVisible();
  const pullRequests = taskDetail.getByRole("region", { name: "Task pull requests" });
  await expect(pullRequests.getByRole("listitem")).toHaveCount(2);
  await expect(pullRequests.getByRole("link", { name: /PR #412/ })).toHaveAttribute(
    "href",
    "https://github.com/acme-eng/payments-api/pull/412",
  );
  await expect(pullRequests.getByRole("link", { name: /PR #417/ })).toHaveAttribute(
    "href",
    "https://github.com/acme-eng/payments-api/pull/417",
  );
  const linkedRuns = taskDetail.getByRole("region", { name: "Linked runs" });
  const agentRuns = linkedRuns.getByRole("list", { name: "Agent Runs" });
  await expect(agentRuns.getByRole("link", { name: "Full chat" })).toHaveAttribute(
    "href",
    "/chat?id=run_01j9cloud_004",
  );
  await agentRuns.getByRole("button", { name: "Inspect" }).click();
  await expect(page.getByRole("tabpanel", { name: "Worker inspector panel" })).toBeVisible();
  await openPanel(page, "Library", isMobile);
  await expect(page.getByRole("tabpanel", { name: "Factory library panel" })).toContainText(
    "MEMORY.md",
  );
  await expectNoSidewaysScroll(page);
});

test("multiplexer opens panels from + menu, reorders tabs by drag and drop, persists, and resizes panes", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const wsName = `multiplexer-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/factories", {
    data: { name: wsName, goal: "Verify multiplexer panels and resizable panes", repos: [] },
  });
  expect(wsRes.status()).toBe(201);
  const { factory } = (await wsRes.json()) as { factory: { id: string } };

  await page.goto(`/manager?id=${factory.id}`);
  await expect(page.getByRole("heading", { level: 1, name: wsName })).toHaveCount(0);
  for (const label of ["Pause", "Resume", "Tasks", "Library", "Runs", "Settings"]) {
    await expect(page.getByRole("button", { name: label, exact: true })).toHaveCount(0);
  }

  if (isMobile) {
    await chooseAdvanced(page);
    await page.getByRole("button", { name: "Open panels" }).click();
  }
  const multiplexer = page.getByRole("complementary", { name: "Factory multiplexer panel" });
  await expect(multiplexer).toBeVisible();
  await expect(multiplexer.getByRole("tab", { name: /^Tasks/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await multiplexer.getByRole("button", { name: "Add panel" }).click();
  await expect(page.getByRole("menu", { name: "Add panel" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Library", exact: true }).click();
  await expect(multiplexer.getByRole("tab", { name: /^Library/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    page.getByRole("tabpanel", { name: "Factory library panel" }),
  ).toBeVisible();

  await openPanel(page, "Runs", isMobile);
  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel.getByLabel("Factory name")).toHaveValue(wsName);

  if (!isMobile) {
    const tileOrder = () =>
      multiplexer
        .locator("[data-tile-id]")
        .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-tile-id")));
    expect(await tileOrder()).toEqual(["tasks", "library", "runs", "settings"]);

    // Hold the Tasks tab and drag it past the last tab: Chrome-like, the order updates live
    // while the pointer is still down and a floating tab ghost follows the cursor.
    const tasksTab = multiplexer.locator('[data-tab-tile-id="tasks"]');
    const tasksBox = await tasksTab.boundingBox();
    const lastTab = multiplexer.locator("[data-tab-tile-id]").last();
    const lastBox = await lastTab.boundingBox();
    expect(tasksBox).toBeTruthy();
    expect(lastBox).toBeTruthy();
    await page.mouse.move(
      tasksBox!.x + tasksBox!.width / 2,
      tasksBox!.y + tasksBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      tasksBox!.x + tasksBox!.width / 2 + 14,
      tasksBox!.y + tasksBox!.height / 2,
      { steps: 3 },
    );
    await page.mouse.move(
      lastBox!.x + lastBox!.width + 24,
      lastBox!.y + lastBox!.height / 2,
      { steps: 10 },
    );
    await expect(page.locator("[data-tab-drag-ghost]")).toBeVisible();
    await expect.poll(tileOrder).toEqual(["library", "runs", "settings", "tasks"]);
    await page.mouse.up();
    expect(await tileOrder()).toEqual(["library", "runs", "settings", "tasks"]);

    await multiplexer.getByRole("button", { name: "Close Library tab" }).click();
    expect(await tileOrder()).toEqual(["runs", "settings", "tasks"]);
    await expect(multiplexer.getByRole("tab", { name: /^Library/ })).toHaveCount(0);

    await page.reload();
    await expect(multiplexer).toBeVisible();
    expect(await tileOrder()).toEqual(["runs", "settings", "tasks"]);
    await expect(
      page.getByRole("tabpanel", { name: "Factory settings panel" }),
    ).toBeVisible();

    // Resize multiplexer (drag handle left) and sidebar (drag handle right); both persist.
    const beforePanels = await multiplexer.boundingBox();
    const panelsHandle = await page
      .getByRole("separator", { name: "Resize panels" })
      .boundingBox();
    expect(beforePanels).toBeTruthy();
    expect(panelsHandle).toBeTruthy();
    await page.mouse.move(
      panelsHandle!.x + panelsHandle!.width / 2,
      panelsHandle!.y + panelsHandle!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      panelsHandle!.x + panelsHandle!.width / 2 - 400,
      panelsHandle!.y + panelsHandle!.height / 2,
      { steps: 10 },
    );
    await page.mouse.up();
    const afterPanels = await multiplexer.boundingBox();
    // The multiplexer can grow well past its old 760px cap, leaving chat at its minimum width.
    expect(afterPanels!.width).toBeGreaterThan(760);

    const sidebar = page.getByRole("complementary", { name: "Runs" });
    const beforeSidebar = await sidebar.boundingBox();
    const sidebarHandle = await page
      .getByRole("separator", { name: "Resize sidebar" })
      .boundingBox();
    expect(beforeSidebar).toBeTruthy();
    expect(sidebarHandle).toBeTruthy();
    await page.mouse.move(
      sidebarHandle!.x + sidebarHandle!.width / 2,
      sidebarHandle!.y + sidebarHandle!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      sidebarHandle!.x + sidebarHandle!.width / 2 + 60,
      sidebarHandle!.y + sidebarHandle!.height / 2,
      { steps: 6 },
    );
    await page.mouse.up();
    const afterSidebar = await sidebar.boundingBox();
    expect(afterSidebar!.width).toBeGreaterThan(beforeSidebar!.width + 40);

    await page.reload();
    await expect(multiplexer).toBeVisible();
    const reloadedPanels = await multiplexer.boundingBox();
    const reloadedSidebar = await sidebar.boundingBox();
    expect(reloadedPanels!.width).toBeGreaterThan(beforePanels!.width + 60);
    expect(reloadedSidebar!.width).toBeGreaterThan(beforeSidebar!.width + 40);
  } else {
    await multiplexer.getByRole("button", { name: "Close Library tab" }).click();
    await expect(multiplexer.getByRole("tab", { name: /^Library/ })).toHaveCount(0);
    await multiplexer.getByRole("button", { name: "Back to Factory Manager" }).click();
    await expect(page.getByRole("button", { name: "Open panels" })).toBeVisible();
  }
  await expectNoSidewaysScroll(page);
});


test("multiplexer behaves like tmux: one tile has no tiling, splits create tabbed tiles, and nested splits resize", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, "split-pane pointer workflow targets the desktop multiplexer");
  const wsName = `split-ws-${testInfo.project.name}-${testInfo.retry}`;
  const wsRes = await request.post("/api/v1/factories", {
    data: { name: wsName, goal: "Verify tmux-style split panes", repos: [] },
  });
  expect(wsRes.status()).toBe(201);
  const { factory } = (await wsRes.json()) as { factory: { id: string } };

  await page.goto(`/manager?id=${factory.id}`);
  const multiplexer = page.getByRole("complementary", { name: "Factory multiplexer panel" });
  await expect(multiplexer).toBeVisible();

  // Initially there is one tile with one tab: dragging its only tab offers no tiling drop zones.
  const initialPane = multiplexer.locator("[data-pane-id]").first();
  await expect(multiplexer.locator("[data-pane-id]")).toHaveCount(1);
  await expect(multiplexer.locator("[data-pane-tabbar]")).toHaveCount(1);
  const initialTasksTab = initialPane.locator('[data-tab-tile-id="tasks"]');
  const tabBox = await initialTasksTab.boundingBox();
  const bodyBox = await initialPane.locator("[data-pane-body]").boundingBox();
  expect(tabBox).toBeTruthy();
  expect(bodyBox).toBeTruthy();
  await page.mouse.move(tabBox!.x + tabBox!.width / 2, tabBox!.y + tabBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    tabBox!.x + tabBox!.width / 2 + 10,
    tabBox!.y + tabBox!.height / 2,
    { steps: 2 },
  );
  await page.mouse.move(
    bodyBox!.x + bodyBox!.width * 0.86,
    bodyBox!.y + bodyBox!.height * 0.5,
    { steps: 8 },
  );
  await expect(page.locator("[data-tab-drag-ghost]")).toBeVisible();
  await expect(page.locator("[data-drop-zone]")).toHaveCount(0);
  await page.mouse.up();
  await expect(multiplexer.locator("[data-pane-id]")).toHaveCount(1);

  // Add a second tab to the pane; now the pane has two tiles and dragging one to the right edge
  // splits it into two panes, each with its own tab bar.
  await initialPane.getByRole("button", { name: "Add panel" }).click();
  await page.getByRole("menuitem", { name: "Library", exact: true }).click();
  await expect(multiplexer.getByRole("tab", { name: /^Library/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(initialPane.locator("[data-tab-tile-id]")).toHaveCount(2);

  const libraryTab = initialPane.locator('[data-tab-tile-id="library"]');
  const libTabBox = await libraryTab.boundingBox();
  const paneBodyBox = await initialPane.locator("[data-pane-body]").boundingBox();
  expect(libTabBox).toBeTruthy();
  expect(paneBodyBox).toBeTruthy();
  await page.mouse.move(libTabBox!.x + libTabBox!.width / 2, libTabBox!.y + libTabBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    libTabBox!.x + libTabBox!.width / 2 + 10,
    libTabBox!.y + libTabBox!.height / 2,
    { steps: 2 },
  );
  await page.mouse.move(
    paneBodyBox!.x + paneBodyBox!.width * 0.86,
    paneBodyBox!.y + paneBodyBox!.height * 0.5,
    { steps: 10 },
  );
  const activeRight = page.locator('[data-drop-zone="right"][data-active="true"]');
  await expect(activeRight).toBeVisible();
  await expect(activeRight).toContainText("Drop right");
  // Splitting the pane itself offers the four edge zones only (no center move zone).
  await expect(page.locator("[data-drop-zone]:visible")).toHaveCount(4);
  await page.mouse.up();

  await expect(page.locator("[data-pane-id]")).toHaveCount(2);
  await expect(page.locator("[data-pane-tabbar]")).toHaveCount(2);
  const panes = page.locator("[data-pane-id]");
  await expect(panes.nth(0).locator('[data-tab-tile-id="tasks"]')).toHaveCount(1);
  await expect(panes.nth(1).locator('[data-tab-tile-id="library"]')).toHaveCount(1);
  await expect(page.getByRole("tabpanel", { name: "Factory tasks panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory library panel" })).toBeVisible();

  // Split the right tile further top/bottom: add Runs to the Library pane, then drag it to the
  // bottom edge. Three panes now exist, each with its own tab bar.
  const rightPane = panes.nth(1);
  await rightPane.getByRole("button", { name: "Add panel" }).click();
  await page.getByRole("menuitem", { name: "Runs", exact: true }).click();
  await expect(rightPane.getByRole("tab", { name: /^Runs/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const runsTab = rightPane.locator('[data-tab-tile-id="runs"]');
  const runsTabBox = await runsTab.boundingBox();
  const rightBodyBox = await rightPane.locator("[data-pane-body]").boundingBox();
  expect(runsTabBox).toBeTruthy();
  expect(rightBodyBox).toBeTruthy();
  await page.mouse.move(
    runsTabBox!.x + runsTabBox!.width / 2,
    runsTabBox!.y + runsTabBox!.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    runsTabBox!.x + runsTabBox!.width / 2 + 10,
    runsTabBox!.y + runsTabBox!.height / 2,
    { steps: 2 },
  );
  await page.mouse.move(
    rightBodyBox!.x + rightBodyBox!.width * 0.5,
    rightBodyBox!.y + rightBodyBox!.height * 0.84,
    { steps: 10 },
  );
  const activeBottom = page.locator('[data-drop-zone="bottom"][data-active="true"]');
  await expect(activeBottom).toBeVisible();
  await expect(activeBottom).toContainText("Drop bottom");
  await page.mouse.up();

  await expect(page.locator("[data-pane-id]")).toHaveCount(3);
  await expect(page.locator("[data-pane-tabbar]")).toHaveCount(3);
  await expect(page.getByRole("tabpanel", { name: "Factory tasks panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory library panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory runs panel" })).toBeVisible();

  // Resize both the root horizontal split and the nested vertical split.
  const horizontalDivider = page.getByRole("separator", { name: "Resize panes horizontally" });
  const verticalDivider = page.getByRole("separator", { name: "Resize panes vertically" });
  await expect(horizontalDivider).toBeVisible();
  await expect(verticalDivider).toBeVisible();
  const firstPane = page.locator("[data-pane-id]").first();
  const beforeFirst = await firstPane.boundingBox();
  const hBox = await horizontalDivider.boundingBox();
  expect(beforeFirst).toBeTruthy();
  expect(hBox).toBeTruthy();
  await page.mouse.move(hBox!.x + hBox!.width / 2, hBox!.y + hBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(hBox!.x + hBox!.width / 2 + 60, hBox!.y + hBox!.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  const afterFirst = await firstPane.boundingBox();
  expect(afterFirst!.width).toBeGreaterThan(beforeFirst!.width + 30);

  const topRightPane = page.locator("[data-pane-id]").nth(1);
  const beforeTopRight = await topRightPane.boundingBox();
  const vBox = await verticalDivider.boundingBox();
  expect(beforeTopRight).toBeTruthy();
  expect(vBox).toBeTruthy();
  await page.mouse.move(vBox!.x + vBox!.width / 2, vBox!.y + vBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(vBox!.x + vBox!.width / 2, vBox!.y + vBox!.height / 2 - 50, {
    steps: 6,
  });
  await page.mouse.up();
  const afterTopRight = await topRightPane.boundingBox();
  expect(afterTopRight!.height).toBeLessThan(beforeTopRight!.height - 20);

  // Reload keeps the tiled panes, per-pane tab bars, and split ratios.
  await page.reload();
  await expect(page.locator("[data-pane-id]")).toHaveCount(3);
  await expect(page.locator("[data-pane-tabbar]")).toHaveCount(3);
  await expect(page.getByRole("tabpanel", { name: "Factory tasks panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory library panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory runs panel" })).toBeVisible();

  // Closing the only tab of a pane removes that pane and collapses its split.
  const bottomPane = page.locator("[data-pane-id]").last();
  await bottomPane.getByRole("button", { name: "Close Runs tab" }).click();
  await expect(page.locator("[data-pane-id]")).toHaveCount(2);
  await expect(page.locator("[data-pane-tabbar]")).toHaveCount(2);

  // Drag a tile's only tab onto another tile's left edge: it shows all five zones (edges + center)
  // and re-tiles that tile, keeping two tabbed panes.
  const leftPane = page.locator("[data-pane-id]").first();
  const tasksOnlyTab = leftPane.locator('[data-tab-tile-id="tasks"]');
  const tasksOnlyBox = await tasksOnlyTab.boundingBox();
  const libraryPane = page.locator("[data-pane-id]").last();
  const libraryBody = await libraryPane.locator("[data-pane-body]").boundingBox();
  expect(tasksOnlyBox).toBeTruthy();
  expect(libraryBody).toBeTruthy();
  await page.mouse.move(
    tasksOnlyBox!.x + tasksOnlyBox!.width / 2,
    tasksOnlyBox!.y + tasksOnlyBox!.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    tasksOnlyBox!.x + tasksOnlyBox!.width / 2 + 10,
    tasksOnlyBox!.y + tasksOnlyBox!.height / 2,
    { steps: 2 },
  );
  await page.mouse.move(
    libraryBody!.x + libraryBody!.width * 0.14,
    libraryBody!.y + libraryBody!.height * 0.5,
    { steps: 10 },
  );
  await expect(page.locator('[data-drop-zone="left"][data-active="true"]')).toBeVisible();
  await expect(page.locator("[data-drop-zone]:visible")).toHaveCount(5);
  await page.mouse.up();
  await expect(page.locator("[data-pane-id]")).toHaveCount(2);
  await expect(page.getByRole("tabpanel", { name: "Factory tasks panel" })).toBeVisible();
  await expect(page.getByRole("tabpanel", { name: "Factory library panel" })).toBeVisible();
  await expectNoSidewaysScroll(page);
});
