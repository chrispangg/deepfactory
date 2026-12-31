import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  expect,
  expectNoSidewaysScroll,
  signIn,
  test,
  type Page,
} from "./fixtures";
import type { Locator } from "@playwright/test";
import { ADMIN_KEY, AUTH_URL } from "./servers";

test.use({ baseURL: AUTH_URL });

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../docs/prototypes/phase2-factories");

async function screenshot(
  target: Page | Locator,
  testInfo: { project: { name: string } },
  name: string,
) {
  if (testInfo.project.name !== "desktop") return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await target.screenshot({ path: resolve(SCREENSHOT_DIR, name) });
}

test("configures org default factory, toggles team overrides, edits team override, and shows workspace effective factory", async ({
  page,
  request,
  isMobile,
}, testInfo) => {
  const suffix = `${testInfo.project.name}-${testInfo.retry}-${Date.now().toString(36)}`;
  const orgName = `Factory Settings Org ${suffix}`;
  const teamName = `Factory Team ${suffix}`;
  const wsName = `Factory Workspace ${suffix}`;
  const orgFactoryName = `e2e-org-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const teamFactoryName = `e2e-team-${suffix}`.replace(/[^A-Za-z0-9_-]/g, "-");

  await signIn(page, ADMIN_KEY);
  await page.goto("/settings/workspaces");
  await expect(page.getByRole("heading", { name: /Workspaces & access/ })).toBeVisible();

  // Create an isolated organization, team and team-scoped shared workspace through the UI.
  await page.getByLabel("New organization name").fill(orgName);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { level: 2, name: orgName })).toBeVisible({ timeout: 10_000 });

  await page.getByLabel("New team name").fill(teamName);
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("region", { name: "Team settings and members" })).toBeVisible({ timeout: 10_000 });

  await page.getByRole("button", { name: "New workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "New workspace" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill(wsName);
  await dialog.getByLabel("Organization").selectOption({ label: orgName });
  await dialog.getByLabel("Team (optional)").selectOption({ label: teamName });
  await dialog.getByRole("button", { name: "Create workspace" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  const wsRegion = page.getByRole("region", { name: "Workspace settings and members" });
  await expect(wsRegion.getByRole("heading", { level: 2, name: wsName })).toBeVisible({ timeout: 10_000 });

  const orgRegion = page.getByRole("region", { name: "Organization settings and members" });
  const teamRegion = page.getByRole("region", { name: "Team settings and members" });
  const orgToggle = page.getByTestId("org-allow-team-override");
  await expect(orgToggle).not.toBeChecked();

  // Org default factory: empty state, load instance files, validate, preview, save & snapshot.
  const orgEditor = page.getByTestId("org-default-factory");
  await expect(orgEditor.getByText("Not configured")).toBeVisible();
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText("source: instance");

  await orgEditor.getByRole("button", { name: "Load instance default files" }).click();
  const orgYaml = orgEditor.getByLabel("Contents of factory.yaml");
  await expect(orgYaml).toBeVisible();
  const originalYaml = await orgYaml.inputValue();
  await orgYaml.fill(originalYaml.replace(/^name:.*$/m, `name: ${orgFactoryName}`));
  await orgEditor.getByRole("button", { name: "Validate" }).click();
  await expect(orgEditor.getByRole("status")).toContainText("Validation passed", { timeout: 10_000 });
  await expect(orgEditor.getByTestId("org-default-factory-preview")).toContainText(
    `Preview: ${orgFactoryName}`,
  );
  await orgEditor.getByRole("button", { name: "Save & snapshot" }).click();
  await expect(orgEditor.getByRole("status")).toContainText("Saved and pinned snapshot", {
    timeout: 10_000,
  });
  await expect(orgEditor.getByText(`Configured · ${orgFactoryName}`)).toBeVisible();
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText(
    "source: organization",
  );
  await expect(orgEditor.getByTestId("org-default-factory-effective")).toContainText(orgFactoryName);

  // Toggle is off by default: team override editor is disabled with a clear explanation.
  const teamEditor = page.getByTestId("team-default-factory");
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toContainText(
    "disabled by the organization",
  );
  await expect(teamEditor.getByRole("button", { name: "Load instance default files" })).toBeDisabled();
  await expect(wsRegion.getByTestId("workspace-effective-factory")).toContainText(
    "source: organization",
  );
  await expectNoSidewaysScroll(page);
  await orgEditor.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await screenshot(page, testInfo, "01-org-default-factory-settings.png");
  await screenshot(
    page.getByTestId("org-team-override-toggle-block"),
    testInfo,
    "02-org-allow-team-override-off.png",
  );
  await screenshot(teamEditor, testInfo, "04-team-override-disabled-when-toggle-off.png");

  // Enable team overrides as org admin.
  await orgToggle.check();
  await expect(orgToggle).toBeChecked();
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toHaveCount(0);
  await expect(teamEditor.getByRole("button", { name: "Load instance default files" })).toBeEnabled();

  // Save a team override and verify effective resolution flips to the team override.
  await teamEditor.getByRole("button", { name: "Load instance default files" }).click();
  const teamYaml = teamEditor.getByLabel("Contents of factory.yaml");
  await expect(teamYaml).toBeVisible();
  const teamBaseYaml = await teamYaml.inputValue();
  await teamYaml.fill(teamBaseYaml.replace(/^name:.*$/m, `name: ${teamFactoryName}`));
  await teamEditor.getByRole("button", { name: "Validate" }).click();
  await expect(teamEditor.getByRole("status")).toContainText("Validation passed", {
    timeout: 10_000,
  });
  await teamEditor.getByRole("button", { name: "Save & snapshot" }).click();
  await expect(teamEditor.getByRole("status")).toContainText("Saved and pinned snapshot", {
    timeout: 10_000,
  });
  await expect(teamEditor.getByText(`Configured · ${teamFactoryName}`)).toBeVisible();
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    "source: team",
  );
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    teamFactoryName,
  );
  await expect(wsRegion.getByTestId("workspace-effective-factory")).toContainText("source: team");
  await expect(wsRegion.getByTestId("workspace-effective-factory")).toContainText(teamFactoryName);
  await expectNoSidewaysScroll(page);
  await screenshot(
    page.getByTestId("org-team-override-toggle-block"),
    testInfo,
    "03-org-allow-team-override-on.png",
  );
  await teamEditor.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await screenshot(page, testInfo, "05-team-override-enabled.png");

  // Workspace/project view shows effective factory and why.
  if (!isMobile) {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await wsRegion.scrollIntoViewIfNeeded();
  await screenshot(
    wsRegion.getByTestId("workspace-effective-factory"),
    testInfo,
    "06-workspace-effective-factory.png",
  );
  await expect(teamRegion).toContainText(teamFactoryName);

  // Turn override off again: saved team override stays stored but is ignored/disabled.
  await orgToggle.uncheck();
  await expect(orgToggle).not.toBeChecked();
  await expect(teamEditor.getByTestId("team-default-factory-disabled-reason")).toContainText(
    "disabled by the organization",
  );
  await expect(teamEditor.getByText(`Configured · ${teamFactoryName}`)).toBeVisible();
  await expect(teamEditor.getByTestId("team-default-factory-effective")).toContainText(
    "source: organization",
  );
  await expect(wsRegion.getByTestId("workspace-effective-factory")).toContainText(
    "source: organization",
  );
  await expect(wsRegion.getByTestId("workspace-effective-factory")).toContainText(
    "allowTeamFactoryOverride is off",
  );
  await expectNoSidewaysScroll(page);

  // API cross-check for the persisted toggle/override/effective resolution.
  const orgsRes = await request.get("/api/v1/organizations", {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(orgsRes.status()).toBe(200);
  const orgs = (await orgsRes.json()) as { organizations: Array<{ id: string; name: string }> };
  const org = orgs.organizations.find((item) => item.name === orgName);
  expect(org, "org exists").toBeTruthy();
  const workspacesRes = await request.get("/api/v1/workspaces", {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(workspacesRes.status()).toBe(200);
  const workspaceItems = (await workspacesRes.json()) as {
    workspaces: Array<{ workspace: { id: string; name: string; teamId?: string } }>;
  };
  const workspace = workspaceItems.workspaces.find((item) => item.workspace.name === wsName)?.workspace;
  expect(workspace, "workspace exists").toBeTruthy();
  const orgFactoryRes = await request.get(`/api/v1/organizations/${org!.id}/factory`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(orgFactoryRes.status()).toBe(200);
  const orgFactoryBody = (await orgFactoryRes.json()) as {
    allowTeamFactoryOverride: boolean;
    defaultFactory: { factoryName: string } | null;
  };
  expect(orgFactoryBody.allowTeamFactoryOverride).toBe(false);
  expect(orgFactoryBody.defaultFactory?.factoryName).toBe(orgFactoryName);
  const teamFactoryRes = await request.get(`/api/v1/teams/${workspace!.teamId}/factory`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(teamFactoryRes.status()).toBe(200);
  const teamFactoryBody = (await teamFactoryRes.json()) as {
    allowTeamFactoryOverride: boolean;
    factoryOverride: { factoryName: string } | null;
    overrideIgnored: boolean;
    effectiveFactory: { source: string; teamOverrideIgnored?: boolean };
  };
  expect(teamFactoryBody.allowTeamFactoryOverride).toBe(false);
  expect(teamFactoryBody.factoryOverride?.factoryName).toBe(teamFactoryName);
  expect(teamFactoryBody.overrideIgnored).toBe(true);
  expect(teamFactoryBody.effectiveFactory.source).toBe("organization");
  expect(teamFactoryBody.effectiveFactory.teamOverrideIgnored).toBe(true);
  const wsEffectiveRes = await request.get(`/api/v1/workspaces/${workspace!.id}/effective-factory`, {
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(wsEffectiveRes.status()).toBe(200);
  const wsEffectiveBody = (await wsEffectiveRes.json()) as {
    effectiveFactory: { source: string; teamOverrideIgnored?: boolean };
  };
  expect(wsEffectiveBody.effectiveFactory.source).toBe("organization");
  expect(wsEffectiveBody.effectiveFactory.teamOverrideIgnored).toBe(true);
});
