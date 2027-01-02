import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, expectNoSidewaysScroll, signIn, test, type Page } from "./fixtures";
import type { Locator } from "@playwright/test";
import { ADMIN_KEY, AUTH_URL } from "./servers";

test.use({ baseURL: AUTH_URL });

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../docs/prototypes/p2-3-org-factories");

async function screenshot(
  target: Page | Locator,
  testInfo: { project: { name: string } },
  name: string,
) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const file = `${name}-${testInfo.project.name}.png`;
  const path = resolve(SCREENSHOT_DIR, file);
  const maybeLocator = target as Locator;
  if (testInfo.project.name === "phone" && typeof maybeLocator.page === "function") {
    await maybeLocator.scrollIntoViewIfNeeded();
    await maybeLocator.page().screenshot({ path });
    return;
  }
  await target.screenshot({ path });
}

test("configures org default Factory definition, toggles team override, edits team override, and shows effective Factory in Factory and Manager", async ({
  page,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${Date.now().toString(36)}`;
  const orgName = `Org Factory Settings ${suffix}`;
  const teamName = `Platform Team ${suffix}`;
  const factoryName = `Shared Factory ${suffix}`;
  const orgFactoryName = `e2e-org-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const teamFactoryName = `e2e-team-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-");

  await signIn(page, ADMIN_KEY);
  await page.goto("/settings/factories");
  await expect(page.getByRole("heading", { name: "Factories & access" })).toBeVisible();

  await page.getByLabel("New organization name").first().fill(orgName);
  await page.getByRole("button", { name: "Create organization" }).first().click();
  await expect(page.getByRole("combobox", { name: "Organization" })).toHaveValue(/.+/);
  await expect(
    page.getByRole("combobox", { name: "Organization" }).locator("option", { hasText: orgName }),
  ).toHaveCount(1);

  await page.getByLabel("New team name").fill(teamName);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("button", { name: new RegExp(teamName) }).first()).toBeVisible();

  await page.getByRole("button", { name: "New factory" }).click();
  const dialog = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill(factoryName);
  await dialog.getByLabel("Organization").selectOption({ label: orgName });
  await dialog.getByLabel("Team (optional)").selectOption({ label: teamName });
  await dialog.getByRole("button", { name: "Create factory" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });

  const orgEditor = page.getByTestId("org-default-factory");
  const teamEditor = page.getByTestId("team-default-factory");
  const orgToggle = page.getByTestId("org-allow-team-override");
  const factoryEffective = page.getByTestId("factory-effective-factory");

  // Before: org default not configured, override off, team override disabled.
  await expect(orgEditor).toBeVisible({ timeout: 10_000 });
  await expect(orgEditor.getByText("Not configured")).toBeVisible();
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText("source: instance");
  await expect(orgToggle).not.toBeChecked();
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toContainText(
    "disabled by the organization",
  );
  await expect(teamEditor.getByRole("button", { name: "Load instance default files" })).toBeDisabled();
  await expect(factoryEffective).toContainText("source: instance");
  await expectNoSidewaysScroll(page);

  await orgEditor.scrollIntoViewIfNeeded();
  await screenshot(orgEditor, testInfo, "01-before-org-default-not-configured");
  await screenshot(
    page.getByTestId("org-team-override-toggle-block"),
    testInfo,
    "02-before-org-toggle-off",
  );
  await teamEditor.scrollIntoViewIfNeeded();
  await screenshot(teamEditor, testInfo, "03-before-team-override-disabled");

  // Save org default Factory definition with validation + snapshot.
  await orgEditor.scrollIntoViewIfNeeded();
  await orgEditor.getByRole("button", { name: "Load instance default files" }).click();
  const orgYaml = orgEditor.getByLabel("Contents of factory.yaml");
  await expect(orgYaml).toBeVisible();
  const originalOrgYaml = await orgYaml.inputValue();
  await orgYaml.fill(originalOrgYaml.replace(/^name:.*$/m, `name: ${orgFactoryName}`));
  await orgEditor.getByRole("button", { name: "Validate" }).click();
  await expect(orgEditor.getByRole("status")).toContainText("Valid Open Factory Spec", {
    timeout: 10_000,
  });
  await expect(orgEditor.getByTestId("org-default-factory-preview")).toContainText(
    `Preview: ${orgFactoryName}`,
  );
  await orgEditor.getByRole("button", { name: "Save & snapshot" }).click();
  await expect(orgEditor.getByRole("status")).toContainText("Saved · snapshot", {
    timeout: 10_000,
  });
  await expect(orgEditor.getByText(`Configured · ${orgFactoryName}`)).toBeVisible();
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText(
    "source: organization",
  );
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText(orgFactoryName);
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText(
    "source: organization",
  );
  await orgEditor.scrollIntoViewIfNeeded();
  await screenshot(orgEditor, testInfo, "04-after-org-default-configured");

  // Enable team overrides: team editor becomes enabled.
  await orgToggle.check();
  await expect(orgToggle).toBeChecked();
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toHaveCount(0);
  await expect(teamEditor.getByRole("button", { name: "Load instance default files" })).toBeEnabled();
  await page.getByTestId("org-team-override-toggle-block").scrollIntoViewIfNeeded();
  await screenshot(
    page.getByTestId("org-team-override-toggle-block"),
    testInfo,
    "05-after-org-toggle-on",
  );

  // Save team override and verify effective resolution flips to the team override.
  await teamEditor.scrollIntoViewIfNeeded();
  await teamEditor.getByRole("button", { name: "Load instance default files" }).click();
  const teamYaml = teamEditor.getByLabel("Contents of factory.yaml");
  await expect(teamYaml).toBeVisible();
  const originalTeamYaml = await teamYaml.inputValue();
  await teamYaml.fill(originalTeamYaml.replace(/^name:.*$/m, `name: ${teamFactoryName}`));
  await teamEditor.getByRole("button", { name: "Validate" }).click();
  await expect(teamEditor.getByRole("status")).toContainText("Valid Open Factory Spec", {
    timeout: 10_000,
  });
  await teamEditor.getByRole("button", { name: "Save & snapshot" }).click();
  await expect(teamEditor.getByRole("status")).toContainText("Saved · snapshot", {
    timeout: 10_000,
  });
  await expect(teamEditor.getByText(`Configured · ${teamFactoryName}`)).toBeVisible();
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    "source: team",
  );
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    teamFactoryName,
  );
  await expect(factoryEffective).toContainText("source: team");
  await expect(factoryEffective).toContainText(teamFactoryName);
  await teamEditor.scrollIntoViewIfNeeded();
  await screenshot(teamEditor, testInfo, "06-after-team-override-enabled");
  await factoryEffective.scrollIntoViewIfNeeded();
  await screenshot(factoryEffective, testInfo, "07-factory-effective-team-override");

  // Toggle off: saved team override stays stored but is ignored.
  await orgToggle.uncheck();
  await expect(orgToggle).not.toBeChecked();
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toContainText(
    "disabled by the organization",
  );
  await expect(teamEditor.getByText(`Configured · ${teamFactoryName}`)).toBeVisible();
  await expect(factoryEffective).toContainText("source: organization");
  await expect(factoryEffective).toContainText("override ignored");
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    "source: organization",
  );
  await teamEditor.scrollIntoViewIfNeeded();
  await screenshot(teamEditor, testInfo, "08-after-toggle-off-ignored");

  // /manager shows the effective Factory definition/source concisely.
  const listRes = await page.request.get("/api/v1/factories", {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  const listBody = (await listRes.json()) as {
    factories: Array<{ factory: { id: string; name: string } }>;
  };
  const id =
    listBody.factories.find((item) => item.factory.name === factoryName)?.factory.id ?? "";
  expect(id).toBeTruthy();
  await page.goto(`/manager?id=${encodeURIComponent(id)}`);
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  const managerEffective = page.getByTestId("manager-effective-factory");
  await expect(managerEffective).toBeVisible({ timeout: 10_000 });
  await expect(managerEffective).toContainText("organization");
  await expect(managerEffective).toContainText(orgFactoryName);
  await expectNoSidewaysScroll(page);
  await screenshot(page, testInfo, "09-manager-effective-factory");
  if (isMobile) await page.keyboard.press("Escape");

  if (isMobile) {
    await page
      .getByRole("navigation", { name: "Factory", exact: true })
      .getByRole("link", { name: "Factory Settings", exact: true })
      .click();
  } else {
    const settingsTab = page.getByRole("tab", { name: /^Settings/ });
    if ((await settingsTab.count()) > 0 && (await settingsTab.first().isVisible())) {
      await settingsTab.first().click();
    } else {
      await page.getByRole("button", { name: "Add panel" }).click();
      await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    }
  }
  const note = page.getByTestId("factory-effective-factory-note");
  await expect(note).toBeVisible({ timeout: 10_000 });
  await expect(note).toContainText("source: organization");
  await note.scrollIntoViewIfNeeded();
  await screenshot(note, testInfo, "10-manager-settings-effective");

  // API cross-check persisted settings and effective resolution.
  const orgsRes = await page.request.get("/api/v1/organizations", {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(orgsRes.status()).toBe(200);
  const orgs = (await orgsRes.json()) as { organizations: Array<{ id: string; name: string }> };
  const org = orgs.organizations.find((item) => item.name === orgName);
  expect(org).toBeTruthy();
  const orgFactoryRes = await page.request.get(`/api/v1/organizations/${org!.id}/factory`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(orgFactoryRes.status()).toBe(200);
  const orgFactoryBody = (await orgFactoryRes.json()) as {
    allowTeamDefinitionOverride: boolean;
    defaultFactoryDefinition: { factoryName: string } | null;
  };
  expect(orgFactoryBody.allowTeamDefinitionOverride).toBe(false);
  expect(orgFactoryBody.defaultFactoryDefinition?.factoryName).toBe(orgFactoryName);

  const factoryRes = await page.request.get(`/api/v1/factories/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(factoryRes.status()).toBe(200);
  const teamId = ((await factoryRes.json()) as { factory: { teamId?: string } }).factory.teamId;
  expect(teamId).toBeTruthy();
  const teamFactoryRes = await page.request.get(`/api/v1/teams/${teamId}/factory`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(teamFactoryRes.status()).toBe(200);
  const teamFactoryBody = (await teamFactoryRes.json()) as {
    allowTeamDefinitionOverride: boolean;
    factoryDefinitionOverride: { factoryName: string } | null;
    overrideIgnored: boolean;
    effectiveFactory: { source: string; teamOverrideIgnored?: boolean };
  };
  expect(teamFactoryBody.allowTeamDefinitionOverride).toBe(false);
  expect(teamFactoryBody.factoryDefinitionOverride?.factoryName).toBe(teamFactoryName);
  expect(teamFactoryBody.overrideIgnored).toBe(true);
  expect(teamFactoryBody.effectiveFactory.source).toBe("organization");
  expect(teamFactoryBody.effectiveFactory.teamOverrideIgnored).toBe(true);
});
