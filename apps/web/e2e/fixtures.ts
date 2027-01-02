import { test as base, expect, type Page } from "@playwright/test";
import { ADMIN_KEY, NORA_KEY, OPERATOR_KEY, SAM_KEY, VIEWER_KEY } from "./servers";

export { expect, type Page };

/** Fails a test on any browser console error it hasn't cleared. */
export const test = base.extend<{ consoleErrors: string[]; settleRoutes: void }>({
  consoleErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("pageerror", (error) => errors.push(error.message));
      await use(errors);
      expect(errors, "browser console errors").toEqual([]);
    },
    { auto: true },
  ],
  // A route handler can still be fetching a response when the test ends — a request the page made
  // is answered after the page is gone. route.fetch() then rejects with "Test ended" and Playwright
  // reports the run as failed, even though every test passed. Let those in-flight routes go.
  settleRoutes: [
    async ({ page }, use) => {
      await use();
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    },
    { auto: true },
  ],
});

/** The home page's main content, excluding the sidebar and shell chrome. */
export const homeContent = (page: Page) => page.locator("[data-home-content]");

export const homeRow = (page: Page, text: string | RegExp) =>
  homeContent(page).getByRole("listitem").filter({ hasText: text });

export const homeRegion = (page: Page, name: string | RegExp) =>
  homeContent(page).getByRole("region", { name });

export async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // The shell clips sideways overflow, so also check that no menu link is cut off.
  const cutOff = await page.evaluate(() =>
    [...document.querySelectorAll("header a, nav a")]
      .filter((link) => link.checkVisibility() && link.getBoundingClientRect().right > innerWidth)
      .map((link) => link.textContent),
  );
  expect(cutOff).toEqual([]);
}

/** Both layouts offer a way to start work. Simple first opens the form. */
export const launchControl = (page: Page) =>
  homeContent(page).getByRole("button", { name: /^(Start run|New run)$/ }).first();

export async function reviewHomeApproval(page: Page, title: string | RegExp) {
  const row = homeRow(page, title);
  await expect(row).toBeVisible();
  const review = row.getByRole("button", { name: /^Review approval/ });
  if (await review.isVisible()) await review.click();
}

export async function expectRunAgent(page: Page, label: string) {
  const details = page.getByRole("button", { name: "Details", exact: true });
  await expect(details).toBeVisible();
  const simple = await page.locator('[data-workspace-view="simple"]').isVisible();
  if (simple) await details.click();
  await expect(page.getByRole("region", { name: simple ? "Details" : "Chat", exact: true })).toContainText(
    `Agent: ${label}`,
  );
  if (simple) await page.keyboard.press("Escape");
}

export async function openRunAction(page: Page, name: "Blueprint" | "Factory" | "Move run to factory") {
  const details = page.getByRole("button", { name: "Details", exact: true });
  await expect(details).toBeVisible();
  if (await page.locator('[data-workspace-view="simple"]').isVisible()) await details.click();
  await page.getByRole("button", { name, exact: true }).click();
}

/** Static hosting has no API, which is what puts the app in sample-data mode. */
export async function useSampleData(page: Page) {
  await page.route("**/api/**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, mode: "static-export" }),
    }),
  );
}

const KEY_EMAILS: Record<string, string> = {
  [ADMIN_KEY]: "ada@example.com",
  [OPERATOR_KEY]: "omar@example.com",
  [VIEWER_KEY]: "vera@example.com",
  [SAM_KEY]: "sam@example.com",
  [NORA_KEY]: "nora@example.com",
};

/** Signs in through the Better Auth email/password form with one of the seeded e2e accounts. */
export async function signIn(page: Page, key: string) {
  const email = KEY_EMAILS[key] ?? key;
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("password123");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Email")).toBeHidden({ timeout: 10_000 });
}

/** On phones, the home sidebar (with Docs, Search, Settings, theme and account) lives in a drawer. */
export async function openHomeDrawer(page: Page) {
  await page.getByRole("button", { name: "Show runs sidebar" }).click();
  await expect(page.getByRole("navigation", { name: "Runs" })).toBeVisible();
}
