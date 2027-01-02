import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, expectNoSidewaysScroll, type Page, test } from "./fixtures";
import { AUTH_URL } from "./servers";

test.use({ baseURL: AUTH_URL });

const SCREENSHOT_DIR = resolve(
  import.meta.dirname,
  "../../../docs/prototypes/remove-personal-factory",
);

async function screenshot(
  page: Page,
  testInfo: { project: { name: string } },
  name: string,
) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: resolve(SCREENSHOT_DIR, `${name}-${testInfo.project.name}.png`),
  });
}

async function signInAs(page: Page, email: string) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Email")).toBeHidden({ timeout: 10_000 });
}

test("zero-Factory user creates a private Factory by default, shares opt-in, and can attach an org/team", async ({
  page,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${randomUUID().slice(0, 4)}`;
  const privateName = `Private ${suffix}`;
  const orgName = `Org ${suffix}`;
  const teamName = `Team ${suffix}`;
  const sharedName = `Shared ${suffix}`;

  const email = testInfo.project.name === "phone" ? "nina@example.com" : "nora@example.com";
  const displayName = email.split("@")[0]!;
  await signInAs(page, email);

  // Home shows a clear Create Factory empty state for a user with zero Factories.
  await expect(page.getByRole("heading", { name: "No factories yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create factory" })).toBeVisible();
  await expect(page.getByText("Personal Factory", { exact: true })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
  await screenshot(page, testInfo, "after-01-home-zero-factories");

  // Manager also handles the zero-Factory state without crashing or assuming a Personal Factory.
  await page.goto("/manager");
  await expect(page.getByRole("heading", { name: "No factories yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "New factory" }).first()).toBeVisible();
  await expect(page.getByText("Personal Factory", { exact: true })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
  await screenshot(page, testInfo, "after-02-manager-zero-factories");

  // New Factory is private by default; no organization/team is required or pre-selected.
  await page.getByRole("button", { name: "New factory" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("new-factory-privacy-cue")).toContainText("Private — only you");
  await expect(dialog.getByLabel(/Organization/)).toHaveCount(0);
  await page.waitForTimeout(350);
  await screenshot(page, testInfo, "after-03-new-factory-dialog-private");
  await dialog.getByLabel("Name", { exact: true }).fill(privateName);
  await dialog.getByRole("button", { name: "Create factory" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await page.waitForURL(/\/manager\?id=ws-/);
  const privateFactoryId = new URL(page.url()).searchParams.get("id")!;

  // The new Factory is private, owned by the creator, and has no Personal Factory lock.
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  const breadcrumb = page.getByRole("navigation", { name: "Factory breadcrumb" });
  await expect(breadcrumb).toContainText(privateName);
  await expect(breadcrumb).toContainText("Private");
  await expect(page.getByText("Personal Factory", { exact: true })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
  await screenshot(page, testInfo, "after-04-private-factory-owner-only");

  // Factories & access lists the actual private Factory with owner-only members and invite controls.
  await page.goto(`/settings/factories?factory=${encodeURIComponent(privateFactoryId)}`);
  const factoryPanel = page.getByRole("region", { name: "Factory settings and members" });
  await expect(factoryPanel).toBeVisible({ timeout: 10_000 });
  await expect(factoryPanel).toContainText("Private Factory");
  await expect(factoryPanel).toContainText("Private — only you can access this Factory");
  const ownerRow = factoryPanel.getByRole("row", { name: new RegExp(`${displayName}@example.com`) });
  await expect(ownerRow).toBeVisible();
  await expect(ownerRow).toContainText("Owner");
  await expect(page.getByText("Personal Factory", { exact: true })).toHaveCount(0);
  await factoryPanel.scrollIntoViewIfNeeded();
  await screenshot(page, testInfo, "after-05-settings-private-factory");

  // Sharing is opt-in: add a member and create an invitation without an organization/team.
  await factoryPanel.getByLabel("Existing member email").fill("sam@example.com");
  await factoryPanel.getByLabel("New member role").selectOption("viewer");
  await factoryPanel.getByRole("button", { name: "Add", exact: true }).click();
  await expect(factoryPanel.getByRole("row", { name: /sam@example.com/ })).toBeVisible();
  await factoryPanel.getByLabel("Invite email").fill(`friend-${suffix}@example.com`);
  await factoryPanel.getByRole("button", { name: "Create invite link" }).click();
  await expect(factoryPanel.getByTestId("factory-invite-link")).toContainText("/invite/");
  await screenshot(page, testInfo, "after-06-private-factory-shared");

  // Organization/team selection stays optional; choosing them shares the new Factory with that org/team.
  await page.goto("/settings/factories");
  await expect(page.getByRole("heading", { name: "Factories & access" })).toBeVisible();
  await page.getByLabel("New organization name").first().fill(orgName);
  await page.getByRole("button", { name: "Create organization" }).first().click();
  await expect(page.getByRole("combobox", { name: "Organization" })).toHaveValue(/.+/);
  await page.getByLabel("New team name").fill(teamName);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("button", { name: new RegExp(teamName) }).first()).toBeVisible();

  await page.getByRole("button", { name: "New factory" }).click();
  const dialog2 = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog2).toBeVisible();
  await expect(dialog2.getByTestId("new-factory-privacy-cue")).toContainText("Private — only you");
  await dialog2.getByLabel("Name", { exact: true }).fill(sharedName);
  await dialog2.getByLabel("Organization (optional)").selectOption({ label: orgName });
  await dialog2.getByLabel("Team (optional)").selectOption({ label: teamName });
  await expect(dialog2.getByTestId("new-factory-privacy-cue")).toContainText(
    "Shared with your organization/team",
  );
  await page.waitForTimeout(350);
  await screenshot(page, testInfo, "after-07-new-factory-dialog-org-team-optional");
  await dialog2.getByRole("button", { name: "Create factory" }).click();
  await expect(dialog2).toBeHidden({ timeout: 10_000 });

  // API cross-check: private default stays standalone; org/team Factory is shared with those scopes.
  const list = (await page.evaluate(async () => {
    const res = await fetch("/api/v1/factories");
    return (await res.json()) as { factories: Array<{ factory: Record<string, unknown> }> };
  })) as { factories: Array<{ factory: Record<string, unknown> }> };
  const privateFactory = list.factories.find((item) => item.factory.name === privateName)?.factory;
  expect(privateFactory?.kind).toBe("private");
  expect(privateFactory?.organizationId).toBeUndefined();
  expect(privateFactory?.teamId).toBeUndefined();
  const sharedFactory = list.factories.find((item) => item.factory.name === sharedName)?.factory;
  expect(sharedFactory?.kind).toBe("shared");
  expect(sharedFactory?.organizationId).toBeTruthy();
  expect(sharedFactory?.teamId).toBeTruthy();
  await expectNoSidewaysScroll(page);
});
