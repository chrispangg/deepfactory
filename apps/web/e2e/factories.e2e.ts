import { randomUUID } from "node:crypto";
import { expect, expectNoSidewaysScroll, type Page, test } from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPERATOR_KEY, SAM_KEY, SHARED_FACTORY_ID, VIEWER_KEY } from "./servers";

test.use({ baseURL: AUTH_URL });

const managerMessages = (page: Page) => page.getByRole("region", { name: "Factory Manager messages" });
const composerBox = (page: Page) =>
  page.getByRole("form", { name: "Message" }).first().getByRole("textbox");

async function openPanel(page: Page, name: "Tasks" | "Library" | "Runs" | "Settings", isMobile: boolean) {
  if (isMobile) {
    const label = name === "Settings" ? "Factory Settings" : name;
    const link = page
      .getByRole("navigation", { name: "Factory", exact: true })
      .getByRole("link", { name: label, exact: true });
    await expect(link).toBeVisible();
    await link.click();
    return;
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

async function signInAs(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Email")).toBeHidden({ timeout: 10_000 });
}

async function openSidebar(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("button", { name: "Show runs sidebar" }).click();
  }
  const sidebar = page.getByRole("navigation", { name: "Runs" });
  await expect(sidebar).toBeVisible();
  return sidebar;
}

test("Factories sidebar switches Factories without a duplicate dropdown, persists selection, and links to access", async ({
  page,
  isMobile,
}) => {
  await signInAs(page, "omar@example.com");
  const sidebar = await openSidebar(page, isMobile);
  await expect(page.getByTestId("factory-switcher-sidebar")).toHaveCount(0);
  await expect(page.getByTestId("factory-switcher-topbar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Factory switcher" })).toHaveCount(0);
  await expect(page.getByRole("menu", { name: "Switch Factory" })).toHaveCount(0);
  await expect(sidebar.getByText(/^Factories/).first()).toBeVisible();
  await expect(sidebar.getByRole("link", { name: /E2E Shared Factory/ })).toBeVisible();
  await sidebar.getByRole("link", { name: /E2E Shared Factory/ }).click();
  await expect(page).toHaveURL(new RegExp(`/manager\\?id=${SHARED_FACTORY_ID}`));
  await expect(page.getByText("Private to you")).toBeVisible();
  await expectNoSidewaysScroll(page);

  await page.reload();
  await expect(page.getByText("Private to you")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("deepfactory:active-context")))
    .toContain(SHARED_FACTORY_ID);

  // The Factories section remains the switcher and New factory entry point on desktop + phone.
  await page.goto("/");
  const homeSidebar = await openSidebar(page, isMobile);
  const sharedLink = homeSidebar.getByRole("link", { name: /E2E Shared Factory/ });
  await expect(sharedLink).toBeVisible();
  await expect(sharedLink).toHaveAttribute("aria-current", "page");
  await expect(homeSidebar.getByRole("button", { name: "New factory" })).toBeVisible();
  await homeSidebar.getByRole("button", { name: "New factory" }).click();
  await expect(page.getByRole("dialog", { name: "New factory" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "New factory" })).toBeHidden();

  // Settings remains reachable from the sidebar bottom; Settings is all-Factory scoped.
  if (isMobile) await openSidebar(page, true);
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  const settingsNav = page.getByRole("navigation", { name: "Settings" });
  await expect(settingsNav).toBeVisible();
  await expect(settingsNav.getByRole("link", { name: "Factories & access" })).toBeVisible();
  await expect(page.getByTestId("control-plane-top-bar")).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});

test("Factories & access manages organizations, teams, Factories, roles and invite links", async ({
  page,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  const orgName = `Org ${suffix}`;
  const teamName = `Team ${suffix}`;
  const factoryName = `Factory ${suffix}`;
  const inviteEmail = `invite-${suffix}@example.com`;

  await signInAs(page, "omar@example.com");
  await page.goto("/settings/factories");
  await expect(page.getByRole("heading", { name: "Factories & access" })).toBeVisible();
  await expect(page.getByText("Personal Factory", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New factory" })).toBeVisible();

  await page.getByLabel("New organization name").first().fill(orgName);
  await page.getByRole("button", { name: "Create organization" }).first().click();
  await expect(page.getByRole("combobox", { name: "Organization" })).toHaveValue(/.+/);
  await expect(page.getByRole("combobox", { name: "Organization" }).locator("option", { hasText: orgName })).toHaveCount(1);

  await page.getByLabel("New team name").fill(teamName);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("button", { name: new RegExp(teamName) }).first()).toBeVisible();

  await page.getByRole("button", { name: "New factory" }).click();
  const dialog = page.getByRole("dialog", { name: "New factory" });
  await dialog.getByLabel("Name", { exact: true }).fill(factoryName);
  await dialog.getByRole("button", { name: "Create factory" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  const factoryPanel = page.getByRole("region", { name: "Factory settings and members" });
  await expect(factoryPanel.getByRole("heading", { name: factoryName })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(teamName) }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(factoryName) }).first()).toBeVisible({ timeout: 10_000 });

  // Invite link, pending row, regenerate and revoke.
  await factoryPanel.getByLabel("Invite email").fill(inviteEmail);
  await factoryPanel.getByRole("button", { name: "Create invite link" }).click();
  await expect(factoryPanel.getByTestId("factory-invite-link")).toContainText("/invite/");
  const firstLink = await factoryPanel.getByTestId("factory-invite-link").textContent();
  expect(firstLink).toContain("df_inv_");
  await expect(factoryPanel.getByRole("cell", { name: inviteEmail })).toBeVisible();
  await factoryPanel.getByRole("button", { name: "New link" }).click();
  await expect(factoryPanel.getByRole("button", { name: "Revoke" }).first()).toBeVisible();
  await expect(factoryPanel.getByTestId("factory-invite-link")).not.toHaveText(firstLink ?? "");
  await factoryPanel.getByRole("button", { name: "Revoke" }).first().click();
  await expect(factoryPanel.getByRole("button", { name: "Revoke" })).toHaveCount(0);

  // Add existing user by email with manager role, then change role and remove.
  await factoryPanel.getByLabel("Existing member email").fill("sam@example.com");
  await factoryPanel.getByLabel("New member role").selectOption("manager");
  await factoryPanel.getByRole("button", { name: "Add", exact: true }).click();
  const samRow = factoryPanel.getByRole("row", { name: /sam@example.com/ });
  await expect(samRow).toBeVisible();
  await expect(factoryPanel.getByLabel("Role for sam@example.com")).toHaveValue("manager");
  await factoryPanel.getByLabel("Role for sam@example.com").selectOption("approver");
  await expect(factoryPanel.getByLabel("Role for sam@example.com")).toHaveValue("approver");
  await samRow.getByRole("button", { name: "Remove" }).click();
  await expect(factoryPanel.getByRole("row", { name: /sam@example.com/ })).toHaveCount(0);

  // Delete the Factory (no Personal Factory lock).
  page.once("dialog", (d) => void d.accept());
  await factoryPanel.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("heading", { name: factoryName })).toBeHidden({ timeout: 5_000 });
  await expectNoSidewaysScroll(page);
});

test("private Manager chat and context stay isolated between two members of one shared Factory", async ({
  page,
  isMobile,
}, testInfo) => {
  const label = `private-${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  await signInAs(page, "omar@example.com");
  await page.goto(`/manager?id=${SHARED_FACTORY_ID}`);
  await expect(page.getByTestId("private-manager-context")).toContainText("Private to you");
  await composerBox(page).fill(`Omar ${label}`);
  await composerBox(page).press("Control+Enter");
  await expect(managerMessages(page)).toContainText(`Omar ${label}`);

  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel.getByText("Private to you")).toBeVisible();
  await settingsPanel.getByLabel("Private instructions").fill(`Omar instructions ${label}`);
  await settingsPanel.getByRole("button", { name: "Save context" }).click();
  await expect(settingsPanel.getByRole("status")).toHaveText("Saved");
  await expectNoSidewaysScroll(page);
});

test("another member sees their own private chat and context, not the previous member's", async ({
  page,
  isMobile,
}, testInfo) => {
  const label = `sam-${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  await signInAs(page, "sam@example.com");
  await page.goto(`/manager?id=${SHARED_FACTORY_ID}`);
  await expect(page.getByTestId("private-manager-context")).toContainText("Private to you");
  await expect(managerMessages(page)).not.toContainText("Omar private-");
  await composerBox(page).fill(`Sam ${label}`);
  await composerBox(page).press("Control+Enter");
  await expect(managerMessages(page)).toContainText(`Sam ${label}`);
  await expect(managerMessages(page)).not.toContainText("Omar private-");
  await openPanel(page, "Settings", isMobile);
  const settingsPanel = page.getByRole("tabpanel", { name: "Factory settings panel" });
  await expect(settingsPanel.getByLabel("Private instructions")).toHaveValue("");
});

test("global admin without Factory membership gets no Factory content", async ({
  page,
  consoleErrors,
}) => {
  await signInAs(page, "ada@example.com");
  await page.goto(`/manager?id=${SHARED_FACTORY_ID}`);
  await expect(page.getByRole("region", { name: "Factory Manager messages" })).toHaveCount(0);
  await expect(page.getByText(/didn.t load|not a member|Forbidden/i).first()).toBeVisible();
  consoleErrors.length = 0;
  await page.goto("/settings/factories");
  await expect(page.getByRole("heading", { name: "Factories & access" })).toBeVisible();
  // Admins see Factory metadata across the instance but never content.
  await expect(page.getByRole("region", { name: "Factory Manager messages" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});

test("invitation acceptance covers signed-in accept, used and mismatch states", async ({
  page,
  request,
  consoleErrors,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  // Omar creates a shared Factory and invites Vera as approver.
  const created = await request.post("/api/v1/factories", {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
    data: { name: `Invite Factory ${suffix}` },
  });
  expect(created.status()).toBe(201);
  const factoryId = (await created.json()).factory.id as string;
  const inviteRes = await request.post(`/api/v1/factories/${factoryId}/invitations`, {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
    data: { email: "sam@example.com", role: "approver", expiresInHours: 24 },
  });
  expect(inviteRes.status()).toBe(201);
  const invite = await inviteRes.json();
  const inviteUrl = invite.inviteUrl as string;

  // Signed in as admin (wrong email) sees mismatch and cannot accept.
  await signInAs(page, "ada@example.com");
  await page.goto(inviteUrl);
  await expect(page.getByText(/Invitation is for sam@example.com/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept invitation" })).toBeDisabled();
  await expectNoSidewaysScroll(page);

  // Sign in as the invited user and accept.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Sign out" }).click();
  await signInAs(page, "sam@example.com");
  await page.goto(inviteUrl);
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page.getByText("Invitation accepted")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`/settings/factories\\?factory=${factoryId}`), {
    timeout: 10_000,
  });

  // Reusing the link fails as already used.
  await page.goto(inviteUrl);
  await expect(page.getByText("Invitation already used.")).toBeVisible();
  consoleErrors.length = 0;
});

test("revoked invitation cannot be accepted", async ({ page, request, consoleErrors }, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  const created = await request.post("/api/v1/factories", {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
    data: { name: `Revoked Invite ${suffix}` },
  });
  expect(created.status()).toBe(201);
  const factoryId = (await created.json()).factory.id as string;
  const inviteRes = await request.post(`/api/v1/factories/${factoryId}/invitations`, {
    headers: { authorization: `Bearer ${OPERATOR_KEY}` },
    data: { email: "viewer-test@example.com", role: "viewer", expiresInHours: 24 },
  });
  const invite = await inviteRes.json();
  const revoke = await request.post(
    `/api/v1/factories/${factoryId}/invitations/${invite.invitation.id}/revoke`,
    { headers: { authorization: `Bearer ${OPERATOR_KEY}` } },
  );
  expect(revoke.status()).toBe(200);
  await signInAs(page, "ada@example.com");
  await page.goto(invite.inviteUrl as string);
  await expect(page.getByText(/revoked/i)).toBeVisible();
  consoleErrors.length = 0;
});
