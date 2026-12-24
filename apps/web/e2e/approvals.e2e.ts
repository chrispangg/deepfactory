import { expect, expectNoSidewaysScroll, test } from "./fixtures";
import { APPROVALS_URL } from "./servers";

test.use({ baseURL: APPROVALS_URL });

test("asks for every approval on a stage, then for its group's", async ({ page, request }, testInfo) => {
  const title = `Add saved carts ${testInfo.project.name}-${testInfo.retry}`;
  const response = await request.post("/api/tasks", { data: { prompt: title } });
  const { task } = (await response.json()) as { task: { id: string } };
  const row = page.getByRole("listitem").filter({ hasText: title });
  const messages = page.getByRole("region", { name: "Messages" });
  const status = messages.getByRole("status");
  const composer = page.getByRole("form", { name: "Message" });
  const approve = page.getByRole("button", { name: "Approve", exact: true });

  await page.goto(`/?${new URLSearchParams({ q: title })}`);
  await expect(row).toContainText("Is the plan");
  await page.getByRole("button", { name: `Approve: ${title}` }).click();
  await expect(row).toContainText("Does the plan meet our");

  await page.goto(`/chat?id=${task.id}`);
  await expect(composer).toContainText("Does the plan meet our licence terms?");
  await expect(messages.getByText("Approved", { exact: true })).toHaveCount(1);
  await approve.click();

  await expect(composer).toContainText("Is the whole build ready to ship?");
  await page.getByRole("button", { name: "All stages" }).click();
  const stages = page.getByRole("complementary", { name: "Stages panel" });
  await expect(stages.getByRole("button", { name: /Build.*needs approval/ })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.keyboard.press("Escape");

  await composer.getByRole("textbox").fill("Use fewer queries");
  await composer.getByRole("textbox").press("Control+Enter");
  await expect(messages.getByText("Build › Code, 2nd time")).toBeVisible();
  // The agent answers with its prompt, so this shows that the note reached it.
  await expect(messages.getByText(/returned 'revise': Use fewer queries/)).toBeVisible();
  await expect(messages.getByText("Build › Check, 2nd time")).toBeVisible();
  await expect(status).toHaveText("Waiting for your approval");
  await approve.click();

  await expect(status).toHaveText("Finished");
  await expect(messages.getByText("Ship", { exact: true })).toBeVisible();
  await expect(messages.getByText("Approved", { exact: true })).toHaveCount(3);
});

test("the Blueprint page answers a group's approval", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name === "phone", "The graph and its details are side by side");
  const prompt = `Add gift cards ${testInfo.retry}`;
  let { task, openGate } = await (await request.post("/api/tasks", { data: { prompt } })).json();
  while (openGate.gateName !== "signoff") {
    const data = { answer: "approved" };
    ({ openGate } = await (await request.post(`/api/gates/${openGate.id}/respond`, { data })).json());
  }
  await page.goto(`/settings/admin/blueprint?task=${task.id}&stage=build`);
  await expect(page.getByText("Human Gate Open: signoff")).toBeVisible();
  await page.getByRole("button", { name: "Approve & Resume" }).click();
  await expect(page.getByText(`Task ${task.id} completed`)).toBeVisible();
});
