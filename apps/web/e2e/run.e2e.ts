import { expect, expectNoSidewaysScroll, test, useSampleData } from "./fixtures";

test("a run's changes scroll to the last file, with the follow-up box in reach", async ({ page }) => {
  await useSampleData(page);
  await page.goto("/runs?run=run_01j9cloud_002");
  await page.getByRole("button", { name: /^Diff/ }).click();

  const changes = page.getByRole("region", { name: "Changes" });
  await expect(changes.getByText("docs/egress-flow.png")).toBeVisible();
  await expectNoSidewaysScroll(page);

  // Scroll with the wheel: scrolling from script would also move content a person can't reach.
  const { width, height } = page.viewportSize()!;
  await page.mouse.move(width / 2, height * 0.75);
  await expect(async () => {
    await page.mouse.wheel(0, 20_000);
    await expect(changes.getByRole("listitem").last()).toBeInViewport({ timeout: 250 });
    await expect(page.getByPlaceholder(/follow-up/i)).toBeInViewport({ timeout: 250 });
  }).toPass({ timeout: 5_000 });
});
