import { expect, expectNoSidewaysScroll, signIn, test, useSampleData } from "./fixtures";
import { ADMIN_KEY, AUTH_URL, OPEN_URL, OPERATOR_KEY } from "./servers";

test.use({ baseURL: AUTH_URL });

const path = "/settings/admin/budgets";
const endpoint = "/api/v1/settings/budgets";

test("budget settings validate, save, survive reload and reset", async ({
  page,
  isMobile,
  consoleErrors,
}, info) => {
  // Each project writes to its own temporary database, even with fully parallel tests.
  const base = isMobile ? OPEN_URL : AUTH_URL;
  await page.route("**/api/v1/onboarding", (route) =>
    route.fulfill({
      json: { required: false, showBanner: false, canManage: true, status: "done" },
    }),
  );
  if (!isMobile) await signIn(page, ADMIN_KEY);
  await page.goto(base + "/settings");
  await page.getByRole("link", { name: "Budgets & Limits" }).click();
  const tokens = page.getByLabel("Max tokens per run", { exact: true });
  const cost = page.getByLabel("Max daily cost per repo factory (USD)", { exact: true });
  const save = page.getByRole("button", { name: "Save changes" });
  await expect(tokens).toHaveValue("");
  await expect(page.getByText("10,000,000 tokens", { exact: true })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await tokens.fill("1.5");
  await expect(page.getByText(/positive whole number/)).toBeVisible();
  await expect(save).toBeDisabled();
  await tokens.fill("2000000");
  await cost.fill("38.75");
  await save.click();
  await expect(page.getByText("Changes saved.")).toBeVisible();
  await page.reload();
  await expect(tokens).toHaveValue("2000000");
  await expect(cost).toHaveValue("38.75");
  await expectNoSidewaysScroll(page);
  if (isMobile) {
    await page.getByRole("button", { name: "Switch to light mode" }).click();
    await expect(page.getByRole("button", { name: "Switch to dark mode" })).toBeVisible();
  }
  if (process.env.DF_BUDGET_SCREENSHOTS) {
    await page.screenshot({ path: process.env.DF_BUDGET_SCREENSHOTS + "/" + info.project.name + ".png" });
  }
  await page.getByRole("button", { name: "Reset Max tokens per run", exact: true }).click();
  await save.click();
  await expect(page.getByText("Changes saved.")).toBeVisible();
  await expect(tokens).toHaveValue("");
  await expect(cost).toHaveValue("38.75");

  // A second editor commits while this page still has a draft.
  const { version } = await (await page.request.get(base + endpoint)).json();
  const other = await page.request.put(base + endpoint, {
    data: { expectedVersion: version, repos: { maxDayCostUsd: 32 } },
  });
  expect(other.ok()).toBe(true);
  await cost.fill("29");
  const conflict = page.waitForResponse(
    (res) => res.url() === base + endpoint && res.request().method() === "PUT",
  );
  await save.click();
  expect((await conflict).status()).toBe(409);
  await expect(page.getByText(/Settings changed elsewhere/)).toBeVisible();
  await expect(cost).toHaveValue("29");
  // Chromium also logs the expected HTTP conflict. Keep every other console error fatal.
  const index = consoleErrors.findIndex((message) => message.endsWith("409 (Conflict)"));
  if (index >= 0) consoleErrors.splice(index, 1);
  await page.getByRole("button", { name: "Discard edits and reload" }).click();
  await expect(cost).toHaveValue("32");
  await page.getByRole("button", { name: "Reset all" }).click();
  await page.getByRole("button", { name: "Confirm reset" }).click();
  await expect(page.getByText("Saved limits reset.")).toBeVisible();
  await expect(cost).toHaveValue("");
  await expect(page.getByText("$50", { exact: true })).toBeVisible();
});

test("sample budgets show locked deployment values without allowing writes", async ({ page }) => {
  await useSampleData(page);
  await page.goto(path);
  await expect(page.getByText("Deployment · locked")).toBeVisible();
  await expect(page.getByLabel("Max tokens per Blueprint Run", { exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Save changes" })).toHaveCount(0);
  await expectNoSidewaysScroll(page);
});

test.describe("restricted budgets", () => {
  test("operator has no navigation or editor", async ({ page }) => {
    await signIn(page, OPERATOR_KEY);
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Admin access required" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Budgets & Limits" })).toHaveCount(0);
    await expect(page.getByRole("textbox")).toHaveCount(0);
  });
});
