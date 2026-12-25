import { expect, expectNoSidewaysScroll, test } from "./fixtures";
import { SCRIPTED_URL } from "./servers";

const REASON = "The model didn't answer: the server has no API key for a model provider.";

test.use({ baseURL: SCRIPTED_URL });

test("a scorer without its model's answer shows why there's no score", async ({ page, request }) => {
  const prompt = `Rename the cart button ${test.info().project.name}`;
  const response = await request.post("/api/tasks", { data: { prompt } });
  const { task } = (await response.json()) as { task: { id: string } };
  const detail = async () => (await request.get(`/api/tasks/${task.id}`)).json();
  await expect.poll(async () => (await detail()).task.status, { timeout: 20_000 }).toBe("waiting_on_gate");
  const [gate] = (await detail()).gates as Array<{ id: string }>;
  await request.post(`/api/gates/${gate!.id}/respond`, { data: { answer: "approved" } });
  await expect.poll(async () => (await detail()).missingScores.length, { timeout: 20_000 }).toBe(1);

  await page.goto("/settings/admin/scores");
  const card = page.locator("[data-slot=card]").filter({ hasText: prompt });
  await expect(card).toContainText("NO SCORE");
  await expect(card).toContainText(REASON);
  await expect(card).not.toContainText("PASS");
  await expectNoSidewaysScroll(page);

  await page.goto(`/chat?id=${task.id}`);
  await page.getByRole("button", { name: "Details" }).click();
  const panel = page.getByRole("region", { name: "Details" });
  const steps = panel.getByRole("combobox", { name: "Step" });
  await steps.selectOption(await steps.locator("option", { hasText: "implement" }).getAttribute("value"));
  await expect(panel.getByText("No score", { exact: true })).toBeVisible();
  await expect(panel.getByText(REASON)).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("a benchmark leaves trials without a score out of its pass rate", async ({ page }) => {
  const createdAt = "2026-12-25T00:00:00.000Z";
  const trial = { benchmarkRunId: "bench", suiteSlug: "cart", configName: "sonnet", status: "succeeded", durationMs: 900, createdAt };
  await page.route("**/api/v1/benchmarks", (route) =>
    route.fulfill({
      json: {
        suites: [],
        runs: [
          {
            benchmarkRun: { id: "bench", suiteSlug: "cart", suiteName: "Cart", factoryName: "acme", status: "completed", createdAt },
            trials: [
              { ...trial, id: "one", taskSlug: "add", score: 1, passed: true, rationale: "It works." },
              { ...trial, id: "two", taskSlug: "remove", score: null, passed: null, rationale: REASON },
            ],
            summaryByConfig: [
              { configName: "sonnet", total: 2, passed: 1, failed: 0, unscored: 1, passRate: 1, avgScore: 1, avgDurationMs: 900, totalInputTokens: 0, totalOutputTokens: 0 },
            ],
          },
        ],
      },
    }),
  );
  await page.goto("/settings/admin/benchmarks");
  await expect(page.getByText("100% pass (1/1)")).toBeVisible();
  await expect(page.getByText("1 without a score")).toBeVisible();
  const silent = page.getByRole("button", { name: /NO SCORE/ });
  await expect(silent).toContainText(REASON);
  await expect(silent).not.toContainText("FAIL");
});
