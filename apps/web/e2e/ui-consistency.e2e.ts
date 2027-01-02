import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, launchControl, expectNoSidewaysScroll, test, useSampleData } from "./fixtures";
import { OPEN_URL } from "./servers";

test.use({ baseURL: OPEN_URL });

const SCREENSHOT_DIR = resolve(import.meta.dirname, "../../../docs/prototypes/ui-consistency");

async function screenshot(
  page: import("./fixtures").Page,
  testInfo: { project: { name: string } },
  name: string,
) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: resolve(SCREENSHOT_DIR, `${name}-${testInfo.project.name}.png`) });
}

test("sidebar has no duplicate Factory dropdown and still switches and creates Factories", async ({
  page,
  isMobile,
}, testInfo) => {
  await useSampleData(page);
  await page.goto("/");
  await expect(launchControl(page)).toBeVisible();

  if (isMobile) {
    await page.getByRole("button", { name: "Show runs sidebar" }).click();
  }
  const sidebar = page.getByRole("navigation", { name: "Runs" });
  await expect(sidebar).toBeVisible();

  // No duplicate top Factory menu above the Factories section.
  await expect(page.getByTestId("factory-switcher-sidebar")).toHaveCount(0);
  await expect(page.getByTestId("factory-switcher-topbar")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Factory switcher" })).toHaveCount(0);
  await expect(page.getByRole("menu", { name: "Switch Factory" })).toHaveCount(0);
  await expect(sidebar.getByText(/^Factories/).first()).toBeVisible();
  const storefrontLink = sidebar.getByRole("link", { name: /^storefront/ });
  await expect(storefrontLink).toBeVisible();
  await expect(sidebar.getByRole("button", { name: "New factory" })).toBeVisible();
  await screenshot(page, testInfo, "after-sidebar");

  // New factory opens the creation dialog from the Factories section.
  await sidebar.getByRole("button", { name: "New factory" }).click();
  const dialog = page.getByRole("dialog", { name: "New factory" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Escape also closes the phone drawer; reopen it before using the Factories section.
  if (isMobile) {
    await page.getByRole("button", { name: "Show runs sidebar" }).click();
    await expect(sidebar).toBeVisible();
  }

  // Choosing a Factory in the Factories section still navigates to it.
  await storefrontLink.click();
  await expect(page).toHaveURL(/\/manager\?id=ws-sample-storefront/);
  if (isMobile) await page.getByRole("button", { name: "Factory details" }).click();
  await expect(page.getByRole("navigation", { name: "Factory breadcrumb" })).toContainText(
    "storefront",
  );
  await expectNoSidewaysScroll(page);
});

test("settings keeps sidebar navigation with no top bar, Factory Manager button or Factory selector", async ({
  page,
  isMobile,
}, testInfo) => {
  await useSampleData(page);

  for (const path of [
    "/settings",
    "/settings/factories",
    "/settings/admin/factory",
    "/settings/admin/users",
  ]) {
    await page.goto(path);
    const nav = page.getByRole("navigation", { name: "Settings" });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("link", { name: "All runs" })).toBeVisible();
    await expect(page.getByTestId("control-plane-top-bar")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Factory switcher" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Factory Manager" })).toHaveCount(0);
    await expectNoSidewaysScroll(page);
  }

  // Settings navigation works without the top bar.
  await page.goto("/settings");
  let nav = page.getByRole("navigation", { name: "Settings" });
  await nav.getByRole("link", { name: "Notifications" }).click();
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  nav = page.getByRole("navigation", { name: "Settings" });
  await nav.getByRole("link", { name: "Audit" }).click();
  await expect(page.getByRole("heading", { name: "Audit" })).toBeVisible();
  nav = page.getByRole("navigation", { name: "Settings" });
  await nav.getByRole("link", { name: "Factories & access" }).click();
  await expect(page.getByRole("heading", { name: "Factories & access" })).toBeVisible();
  await screenshot(page, testInfo, "after-settings");

  // Per-Factory Notifications and Audit still honor ?factory=<id>.
  await page.goto("/settings/notifications?factory=ws-sample-storefront");
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await expect(page.getByTestId("factory-context")).toContainText("storefront");
  await expect(page.getByRole("button", { name: "Factory switcher" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);

  await page.goto("/settings/audit?factory=ws-sample-storefront");
  await expect(page.getByRole("heading", { name: "Audit" })).toBeVisible();
  await expect(page.getByTestId("factory-context")).toContainText("storefront");
  await expect(page.getByRole("list", { name: "Audit events" })).toBeVisible();
  await expect(page.getByTestId("control-plane-top-bar")).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});
