import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_KEY, OPERATOR_KEY, VIEWER_KEY } from "./servers";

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

/** Creates a shared workspace owned by `ownerKey` and adds the given members. */
export async function createSharedWorkspace(
  request: APIRequestContext,
  ownerKey: string,
  name: string,
  members: Array<{ email: string; role: "owner" | "editor" | "viewer" }>,
): Promise<string> {
  const headers = { authorization: `Bearer ${ownerKey}` };
  const created = await request.post("/api/v1/workspaces", { headers, data: { name } });
  const createdBody = await created.text();
  expect(created.status(), createdBody).toBe(201);
  const workspaceId = String(
    (JSON.parse(createdBody) as { workspace: { id: string } }).workspace.id,
  );
  for (const member of members) {
    const added = await request.post(`/api/v1/workspaces/${workspaceId}/members`, {
      headers,
      data: member,
    });
    const addedBody = await added.text();
    expect(added.status(), addedBody).toBe(201);
  }
  return workspaceId;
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
