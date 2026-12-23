import { test as base, expect, type Page } from "@playwright/test";

export { expect, type Page };

/** Fails a test on any browser console error it hasn't cleared. */
export const test = base.extend<{ consoleErrors: string[] }>({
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
});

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

/** Static hosting has no API, which is what puts the app in sample-data mode. */
export async function useSampleData(page: Page) {
  await page.route("**/api/**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, mode: "static-export" }),
    }),
  );
}

export async function signIn(page: Page, key: string) {
  await page.goto("/");
  await page.getByPlaceholder("sf_key_...").fill(key);
  await page.locator('button[type="submit"]').click();
}
