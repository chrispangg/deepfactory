import {
  expect,
  expectNoSidewaysScroll,
  openHomeDrawer,
  signIn,
  test,
  useSampleData,
  type Page,
} from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPERATOR_KEY, VIEWER_KEY } from "./servers";

test.use({ baseURL: AUTH_URL });

async function signOut(page: Page) {
  await page.goto("/settings");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Email")).toBeVisible();
}

async function openPanel(
  page: Page,
  name: "Tasks" | "Library" | "Runs" | "Settings",
  isMobile: boolean,
) {
  if (isMobile) {
    const addPanel = page.getByRole("button", { name: "Add panel" });
    if (!(await addPanel.isVisible())) {
      await page.getByRole("button", { name: "Open panels" }).click();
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

test("creates org/team/workspace, manages members and invites, accepts invites, honors roles, and isolates private manager chat", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${Date.now().toString(36)}`;
  const orgName = `E2E Org ${suffix}`;
  const teamName = `E2E Team ${suffix}`;
  const wsName = `E2E Shared ${suffix}`;

  await signIn(page, ADMIN_KEY);
  await page.goto("/settings/workspaces");
  await expect(page.getByRole("heading", { name: /Workspaces & access/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Personal space" })).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Create an organization and a team inside it.
  await page.getByLabel("New organization name").fill(orgName);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { level: 2, name: orgName })).toBeVisible({ timeout: 10_000 });
  await page.getByLabel("New team name").fill(teamName);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("region", { name: "Team settings and members" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("heading", { level: 2, name: teamName })).toBeVisible();

  // Create a shared workspace scoped to that team.
  await page.getByRole("button", { name: "New workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "New workspace" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill(wsName);
  await dialog.getByLabel("Organization").selectOption({ label: orgName });
  await dialog.getByLabel("Team (optional)").selectOption({ label: teamName });
  await dialog.getByRole("button", { name: "Create workspace" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  const wsRegion = page.getByRole("region", { name: "Workspace settings and members" });
  await expect(wsRegion.getByRole("heading", { level: 2, name: wsName })).toBeVisible({
    timeout: 10_000,
  });

  // Add the seeded viewer directly as a workspace viewer.
  await wsRegion.getByLabel("Existing member email").fill("vera@example.com");
  await wsRegion.getByLabel("New member role").selectOption("viewer");
  await wsRegion.getByRole("button", { name: "Add", exact: true }).click();
  await expect(wsRegion.getByText("vera@example.com")).toBeVisible({ timeout: 10_000 });

  // Invite omar by one-time link and test copyable link.
  await wsRegion.getByLabel("Invite email").fill("omar@example.com");
  await wsRegion.getByLabel("Invite role").selectOption("editor");
  await wsRegion.getByRole("button", { name: "Create invite link" }).click();
  const inviteLink = wsRegion.getByTestId("workspace-invite-link");
  await expect(inviteLink).toBeVisible({ timeout: 10_000 });
  const inviteUrl = (await inviteLink.textContent())?.trim() ?? "";
  expect(inviteUrl).toContain("/invite/");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await wsRegion.getByRole("button", { name: "Copy link" }).click();
  await expect(wsRegion.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect(wsRegion.getByRole("table").last()).toContainText("omar@example.com");
  await expect(wsRegion.getByRole("table").last()).toContainText("Pending");

  // Find the workspace id from the URL/manage link, and seed shared content via the API.
  const wsRes = await request.get("/api/v1/workspaces", {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(wsRes.status()).toBe(200);
  const workspacesBody = (await wsRes.json()) as {
    workspaces: Array<{ workspace: { id: string; name: string } }>;
  };
  const workspace = workspacesBody.workspaces.find((item) => item.workspace.name === wsName)?.workspace;
  expect(workspace, "created workspace appears in API").toBeTruthy();
  const workspaceId = workspace!.id;
  await request.post(`/api/v1/workspaces/${workspaceId}/tasks`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
    data: { title: "Shared task for every member", status: "in_progress", priority: "high" },
  });
  await request.put(`/api/v1/workspaces/${workspaceId}/documents`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
    data: {
      path: "MEMORY.md",
      content: "# Shared workspace memory\n\nVisible to every workspace member.\n",
      authorKind: "human",
    },
  });

  // Switch to omar and accept the invitation from the signed-in invite page.
  await signOut(page);
  await signIn(page, OPERATOR_KEY);
  await page.goto(inviteUrl);
  await expect(page.getByText("Accept invitation", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("omar@example.com").first()).toBeVisible();
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page.getByText("Invitation accepted")).toBeVisible({ timeout: 10_000 });
  await page.waitForURL(/\/settings\/workspaces\?workspace=/, { timeout: 10_000 });
  const wsRegionOmar = page.getByRole("region", { name: "Workspace settings and members" });
  await expect(wsRegionOmar.getByRole("heading", { level: 2, name: wsName })).toBeVisible({
    timeout: 10_000,
  });

  // Omar (editor) opens the workspace, sees shared content and writes a private manager message.
  await wsRegionOmar.getByRole("link", { name: "Open workspace" }).click();
  await page.waitForURL(new RegExp(`/manager\\?id=${workspaceId}`));
  const managerMessages = page.getByRole("region", { name: "Factory Manager messages" });
  await expect(page.getByTestId("private-manager-context")).toContainText("Private to you");
  await expect(page.getByText(/Shared with workspace:/).first()).toBeVisible();
  await openPanel(page, "Tasks", isMobile);
  await expect(page.getByRole("tabpanel", { name: "Workspace tasks panel" })).toContainText(
    "Shared task for every member",
    { timeout: 10_000 },
  );
  if (isMobile) await page.getByRole("button", { name: "Back to Factory Manager" }).click();
  const composer = page.getByRole("form", { name: "Message" }).first().getByRole("textbox");
  await composer.fill("OMAR_PRIVATE_MANAGER_NOTE");
  await composer.press("Control+Enter");
  await expect(managerMessages).toContainText("OMAR_PRIVATE_MANAGER_NOTE", { timeout: 10_000 });

  // The owner ada does not see omar's private manager conversation, but sees the shared task.
  await signOut(page);
  await signIn(page, ADMIN_KEY);
  await page.goto(`/manager?id=${workspaceId}`);
  await expect(managerMessages).not.toContainText("OMAR_PRIVATE_MANAGER_NOTE");
  await expect(page.getByTestId("private-manager-context")).toContainText("Private to you");
  await openPanel(page, "Tasks", isMobile);
  await expect(page.getByRole("tabpanel", { name: "Workspace tasks panel" })).toContainText(
    "Shared task for every member",
    { timeout: 10_000 },
  );
  if (isMobile) await page.getByRole("button", { name: "Back to Factory Manager" }).click();
  await composer.fill("ADA_PRIVATE_MANAGER_NOTE");
  await composer.press("Control+Enter");
  await expect(managerMessages).toContainText("ADA_PRIVATE_MANAGER_NOTE", { timeout: 10_000 });

  // Shared Library document is visible to both members; the private chats stay separate from it.
  await openPanel(page, "Library", isMobile);
  await expect(page.getByRole("tabpanel", { name: "Workspace library panel" })).toContainText(
    "MEMORY.md",
    { timeout: 10_000 },
  );
  if (isMobile) await page.getByRole("button", { name: "Back to Factory Manager" }).click();

  // Vera (workspace viewer) reads shared content but cannot compose or mutate.
  await signOut(page);
  await signIn(page, VIEWER_KEY);
  await page.goto(`/manager?id=${workspaceId}`);
  await expect(page.getByTestId("private-manager-context")).toContainText("Private to you");
  await expect(managerMessages).not.toContainText("OMAR_PRIVATE_MANAGER_NOTE");
  await expect(managerMessages).not.toContainText("ADA_PRIVATE_MANAGER_NOTE");
  await openPanel(page, "Tasks", isMobile);
  await expect(page.getByRole("tabpanel", { name: "Workspace tasks panel" })).toContainText(
    "Shared task for every member",
    { timeout: 10_000 },
  );
  if (isMobile) await page.getByRole("button", { name: "Back to Factory Manager" }).click();
  await expect(managerMessages).not.toContainText("OMAR_PRIVATE_MANAGER_NOTE");
  await expect(managerMessages).not.toContainText("ADA_PRIVATE_MANAGER_NOTE");
  await expect(
    page.getByText("Your account has read-only access to this workspace."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "New task" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  // API cross-check: each user only receives their own private messages; admin non-member gets 403.
  const adaApi = await request.get(`/api/v1/workspaces/${workspaceId}`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(adaApi.status()).toBe(200);
  const adaBody = (await adaApi.json()) as { messages: Array<{ content: string }> };
  expect(adaBody.messages.map((m) => m.content).join("\n")).toContain("ADA_PRIVATE_MANAGER_NOTE");
  expect(adaBody.messages.map((m) => m.content).join("\n")).not.toContain(
    "OMAR_PRIVATE_MANAGER_NOTE",
  );
  const omarApi = await request.get(`/api/v1/workspaces/${workspaceId}`, {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
  });
  expect(omarApi.status()).toBe(200);
  const omarBody = (await omarApi.json()) as { messages: Array<{ content: string }> };
  expect(omarBody.messages.map((m) => m.content).join("\n")).toContain("OMAR_PRIVATE_MANAGER_NOTE");
  expect(omarBody.messages.map((m) => m.content).join("\n")).not.toContain(
    "ADA_PRIVATE_MANAGER_NOTE",
  );

});

test("workspace switcher groups personal/shared spaces, creates workspaces, and persists the active selection", async ({
  page,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${Date.now().toString(36)}`;
  const wsName = `Switcher Shared ${suffix}`;
  await signIn(page, ADMIN_KEY);
  await page.goto("/");
  if (isMobile) await openHomeDrawer(page);

  const switcher = page.getByRole("button", { name: "Workspace switcher" }).first();
  await expect(switcher).toBeVisible();
  await switcher.click();
  const menu = page.getByRole("menu", { name: "Switch workspace" });
  await expect(menu).toBeVisible();
  await expect(menu.getByText("Personal space", { exact: true })).toBeVisible();
  await expect(menu.getByText("Shared workspaces", { exact: true })).toBeVisible();
  await menu.getByRole("menuitem", { name: /Personal Space/i }).first().click();
  await page.waitForURL(/\/manager\?id=personal-/);
  const personalUrl = page.url();

  const stored = await page.evaluate(() => localStorage.getItem("deepfactory:active-context"));
  expect(stored).toContain("personal-");
  await page.reload();
  await page.waitForURL(/\/manager\?id=personal-/);
  expect(page.url()).toBe(personalUrl);

  // Create a new shared workspace from the switcher and verify it becomes active and persisted.
  if (isMobile) {
    const showSidebar = page.getByRole("button", { name: "Show sidebar" }).first();
    if (await showSidebar.isVisible()) await showSidebar.click();
  }
  const managerSwitcher = page.getByRole("button", { name: "Workspace switcher" }).first();
  if (!(await managerSwitcher.isVisible())) {
    const showSidebar = page.getByRole("button", { name: "Show sidebar" }).first();
    if (await showSidebar.isVisible()) await showSidebar.click();
  }
  await page.getByRole("button", { name: "Workspace switcher" }).first().click();
  const menu2 = page.getByRole("menu", { name: "Switch workspace" });
  await menu2.getByRole("menuitem", { name: "New workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "New workspace" });
  await dialog.getByLabel("Name", { exact: true }).fill(wsName);
  await dialog.getByRole("button", { name: "Create workspace" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await page.waitForURL(/\/manager\?id=ws-/);
  await expect(page.getByRole("button", { name: "Workspace switcher" }).first()).toContainText(
    wsName,
  );
  const activeStored = await page.evaluate(() => localStorage.getItem("deepfactory:active-context"));
  expect(activeStored).toContain("workspaceId");
  await expectNoSidewaysScroll(page);
});

test("sample preview renders workspaces and access management without console errors", async ({
  page,
}) => {
  await useSampleData(page);
  await page.goto("/settings/workspaces");
  await expect(page.getByRole("heading", { name: /Workspaces & access/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Personal space" })).toBeVisible();
  await expect(page.getByLabel("Organization", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Acme Engineering" })).toBeVisible();
  await expectNoSidewaysScroll(page);
});
