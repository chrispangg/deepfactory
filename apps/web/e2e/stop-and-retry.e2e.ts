import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { expect, expectNoSidewaysScroll, test } from "./fixtures";
import { APPROVALS_URL } from "./servers";

test.use({ baseURL: APPROVALS_URL });

const messages = (page: Page) => page.getByRole("region", { name: "Messages" });
const status = (page: Page) => messages(page).getByRole("status");
const failure = (page: Page) => page.getByRole("region", { name: "Failure" });
const composer = (page: Page) => page.getByRole("form", { name: "Message" });
const stop = (page: Page) => composer(page).getByRole("button", { name: "Stop", exact: true });

/** Starts a Blueprint and approves its plan, which leaves the building to `scripted-agent.ts`. */
async function startBuild(
  request: APIRequestContext,
  { project, retry }: TestInfo,
  prompt: string,
  budget?: { maxTaskTokens: number },
): Promise<string> {
  const data = { prompt: `${prompt} (${project.name}-${retry})`, budget };
  const { task, openGate } = await (await request.post("/api/tasks", { data })).json();
  const approve = (gateId: string) =>
    request.post(`/api/gates/${gateId}/respond`, { data: { answer: "approved" } });
  const second = await (await approve(openGate.id)).json();
  // This request lasts until the task stops at something again, which a busy agent never does.
  approve(second.openGate.id).catch(() => {});
  return task.id;
}

test("a failed stage can be tried again, without the stages before it", async ({ page, request }, info) => {
  const id = await startBuild(request, info, "Add saved carts, but fail at Ship");
  await page.goto(`/chat?id=${id}`);
  await expect(composer(page)).toContainText("Is the whole build ready to ship?");
  await page.getByRole("button", { name: "Approve", exact: true }).click();

  await expect(failure(page)).toContainText("exited with code 1");
  await expect(composer(page).getByRole("textbox")).toHaveAttribute("placeholder", "Or start a new run");
  await expectNoSidewaysScroll(page);
  await failure(page).getByRole("button", { name: "Try again" }).click();

  await expect(status(page)).toHaveText("Finished");
  await expect(messages(page).getByText("Build › Code", { exact: true })).toHaveCount(1);
  await expect(messages(page).getByText("Approved", { exact: true })).toHaveCount(3);
  await expect(messages(page).getByText("Ship", { exact: true })).toHaveCount(2);
});

test("Stop ends the task at a stage or an approval, and Continue goes on from there", async ({
  page,
  request,
}, info) => {
  const id = await startBuild(request, info, "Add gift cards, and keep working at Write");
  await page.goto(`/chat?id=${id}`);
  await expect(messages(page).getByText(/Running bun test cart/)).toBeVisible();
  await stop(page).click();
  await expect(status(page)).toHaveText("Stopped");
  await expect(stop(page)).toBeHidden();
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  await expect(composer(page)).toContainText("Is the whole build ready to ship?");
  await stop(page).click();
  await expect(status(page)).toHaveText("Stopped");
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeHidden();
  await expectNoSidewaysScroll(page);
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  await expect(composer(page)).toContainText("Is the whole build ready to ship?");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(status(page)).toHaveText("Finished");
  await expect(messages(page).getByText("Build › Check", { exact: true })).toHaveCount(1);
});

test("a task that reached its limit says so, and one click allows as much again", async ({
  page,
  request,
}, info) => {
  const budget = { maxTaskTokens: 1_000 };
  const id = await startBuild(request, info, "Add refunds, and use 600 tokens", budget);
  await page.goto(`/chat?id=${id}`);
  await expect(failure(page)).toContainText("reached its limit of 1,000 tokens");
  await expectNoSidewaysScroll(page);
  await failure(page).getByRole("button", { name: "Try again with 1,000 more tokens" }).click();

  await expect(composer(page)).toContainText("Is the whole build ready to ship?");
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("complementary", { name: "Details panel" });
  await expect(details.getByText("1,800 of 2,200")).toBeVisible();
});
