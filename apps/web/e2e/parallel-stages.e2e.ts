import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { APIRequestContext, TestInfo } from "@playwright/test";
import { expect, expectNoSidewaysScroll, homeRow, reviewHomeApproval, type Page, test } from "./fixtures";
import { PARALLEL_URL } from "./servers";

test.use({ baseURL: PARALLEL_URL });
// Tests share PARALLEL_URL worker slots and cancel their started tasks in afterEach.
test.describe.configure({ mode: "serial" });

const started: string[] = [];

// Stages that keep working hold on to the server's slots, which the other tests need.
test.afterEach(async ({ request }) => {
  for (const id of started.splice(0)) await request.post(`/api/tasks/${id}/cancel`, { data: {} });
});

const MIGRATION = "Build › Backend › Database migration";
const CHECK = "Build › Frontend › Design check";

/** Every stage works in a copy of this repository, so their changes can conflict. */
function createRepo() {
  const dir = mkdtempSync(join(tmpdir(), "deepfactory-e2e-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: dir });
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(join(dir, "cart.txt"), "An empty cart.\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Initial commit");
  return {
    cloneUrl: `file://${dir}`,
    baseBranch: "main",
    codeForge: "github",
    owner: "acme",
    name: "shop",
    autoCreatePr: false,
  };
}

/** Starts a task, and waits until two of its stages ask for approval. */
async function startTask(
  request: APIRequestContext,
  info: TestInfo,
  what: string,
  { hasRepo = false } = {},
) {
  const prompt = `${what} (${info.project.name} ${info.repeatEachIndex}.${info.retry})`;
  const response = await request.post("/api/tasks?sync=false", {
    data: { prompt, ...(hasRepo && { repo: createRepo() }) },
  });
  const { task } = (await response.json()) as { task: { id: string } };
  started.push(task.id);
  const countGates = async () =>
    (await (await request.get(`/api/tasks/${task.id}`)).json()).gates.length;
  await expect.poll(countGates, { timeout: 15_000 }).toBe(2);
  return { id: task.id, prompt };
}

function chatOf(page: Page) {
  const messages = page.getByRole("region", { name: "Messages" });
  const composer = page.getByRole("form", { name: "Message" });
  return {
    messages,
    composer,
    approvals: composer.getByRole("list", { name: "Approvals" }),
    approve: (stage: string) => composer.getByRole("button", { name: `Approve: ${stage}` }),
    /** Once one approval is left, its button doesn't need to say whose it is. */
    approveLast: composer.getByRole("button", { name: "Approve", exact: true }),
    heading: (name: string) => messages.getByText(name, { exact: true }),
  };
}

test("Home lists every open approval, and answers the one that was chosen", async ({
  page,
  request,
}, info) => {
  const { id, prompt } = await startTask(request, info, "Add euro prices, but keep working at Mail");
  await page.goto(`/?${new URLSearchParams({ q: prompt })}`);
  const row = homeRow(page, prompt);
  await reviewHomeApproval(page, prompt);
  const approvals = row.getByRole("list", { name: "Approvals" }).getByRole("listitem");
  await expect(approvals).toHaveText([
    /Backend › Database migrationIs the currency table safe to add\?/,
    /Frontend › Design checkDo long prices look right on a phone\?/,
  ]);
  await expect(row).toContainText("1 other stage is still working.");
  await expectNoSidewaysScroll(page);

  await row.getByRole("button", { name: `Approve Frontend › Design check: ${prompt}` }).click();
  await expect(row).toContainText("Is the currency table safe to add?");
  await expect(row).not.toContainText("Do long prices look right");
  await expect(row.getByRole("button", { name: `Approve: ${prompt}` })).toBeVisible();

  const { gates } = await (await request.get(`/api/tasks/${id}`)).json();
  const answered = gates.filter((gate: { status: string }) => gate.status !== "open");
  expect(answered.map((gate: { stageName: string }) => gate.stageName)).toEqual(["design_check"]);
});

test("the chat answers approvals in any order, and sends a message to the stage it names", async ({
  page,
  request,
}, info) => {
  const { id } = await startTask(request, info, "Add dollar prices, but keep working at Mail");
  await page.goto(`/chat?id=${id}`);
  const { messages, composer, approvals, approve, approveLast, heading } = chatOf(page);

  await expect(approvals.getByRole("listitem")).toHaveCount(2);
  const strip = page.getByRole("region", { name: "Progress" });
  await expect(strip).toContainText("Database migration needs approval");
  await expect(strip).toContainText("Design check needs approval");
  await expect(strip).toContainText("Order emails");
  await expectNoSidewaysScroll(page);

  await approve(CHECK).click();
  await expect(approve(CHECK)).toHaveCount(0);
  await expect(composer).toContainText("Is the currency table safe to add?");
  await expect(messages.getByText("Approved", { exact: true })).toHaveCount(1);

  const target = composer.getByLabel("To", { exact: true });
  await target.selectOption({ label: "Build › Order emails" });
  await composer.getByRole("textbox").fill("Use the short template");
  await composer.getByRole("textbox").press("Control+Enter");
  await messages.getByRole("button", { name: "Send now" }).click();
  await expect(messages.getByText(/Finished: .*Use the short template/s)).toBeVisible();

  // Once the stage beside it has finished, only the approval is left to answer.
  await expect(target).toHaveCount(0);
  await composer.getByRole("textbox").fill("Call it exchange_rates");
  await composer.getByRole("textbox").press("Control+Enter");
  await expect(heading(`${MIGRATION}, 2nd time`)).toBeVisible();
  await expect(composer).toContainText("Is the currency table safe to add?");
  await approveLast.click();

  await expect(messages.getByRole("status")).toHaveText("Finished");
  await expect(heading("Build › Merge")).toHaveCount(1);
  await expect(messages).toContainText("Merged the work of 'backend', 'frontend' and 'order_emails'.");
});

test("a merge that needs an agent has a name of its own everywhere", async ({
  page,
  request,
}, info) => {
  const { id, prompt } = await startTask(
    request,
    info,
    "Add yen prices. Change the same file, but keep working at Merge",
    { hasRepo: true },
  );
  await page.goto(`/chat?id=${id}`);
  const { messages, approve, approveLast, heading } = chatOf(page);
  await approve(MIGRATION).click();
  await approveLast.click();

  await expect(heading("Build › Merge")).toBeVisible({ timeout: 15_000 });
  await expect(messages.getByText("Reading the cart code first.")).toHaveCount(1);
  const headings = await messages.getByText(/^Build › /).allTextContents();
  expect(headings.at(-1)).toBe("Build › Merge");

  await page.getByRole("button", { name: "All stages" }).click();
  const stages = page.getByRole("complementary", { name: "Stages panel" });
  await expect(stages).toContainText("At the same time");
  await expect(stages.getByRole("button", { name: /Merge/ })).toContainText("When all 3 finish");
  await expectNoSidewaysScroll(page);
  await page.keyboard.press("Escape");

  if (info.project.name === "desktop") {
    const inSidebar = page.getByRole("navigation", { name: "Runs" }).getByRole("link", { name: prompt });
    await expect(inSidebar).toContainText("Merge");
    await expect(inSidebar).not.toContainText("waiting to start");
    await page.getByRole("button", { name: "Blueprint", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Merge", exact: true })).toBeVisible();
    await expect(page.getByText("Combines the work of Backend, Frontend and Order emails")).toBeVisible();
  }
});

test("a failed merge can be tried again without repeating the stages before it", async ({
  page,
  request,
}, info) => {
  test.setTimeout(60_000);
  const { id } = await startTask(request, info, "Add peso prices. Change the same file, but fail at Merge", {
    hasRepo: true,
  });
  await page.goto(`/chat?id=${id}`);
  const { messages, approve, approveLast, heading } = chatOf(page);
  await approve(CHECK).click();
  await approveLast.click();
  // The merge worker starts only after all three branches finish.
  await expect(heading("Build › Merge")).toBeVisible({ timeout: 15_000 });
  await expect(messages.getByRole("status")).toHaveText("The run failed");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(messages.getByText(/^Build › Merge/)).toHaveCount(2, { timeout: 15_000 });
  await expect(messages.getByRole("status")).toHaveText("Finished", { timeout: 15_000 });
  await expect(heading("Build › Order emails")).toHaveCount(1);
});

test("changes are shown for one stage at a time until they are merged", async ({
  page,
  request,
}, info) => {
  const { id } = await startTask(request, info, "Add krona prices. Change the same file", { hasRepo: true });
  await page.goto(`/chat?id=${id}`);
  await page.getByRole("button", { name: `See changes: ${CHECK}` }).click();
  const changes = page.getByRole("region", { name: "Changes" });
  const showing = changes.getByLabel("Not merged yet. Showing");
  await expect(showing).toHaveValue("frontend");
  await expect(changes).toContainText("Check the change.");
  await showing.selectOption("Order emails");
  await expect(changes).toContainText("Mail the change.");
  await expect(changes).not.toContainText("Check the change.");
  await expectNoSidewaysScroll(page);
});

test("Simple only offers the last approval while reviewing its own branch", async ({
  page,
  request,
  isMobile,
}, info) => {
  const { id } = await startTask(request, info, "Add rupee prices. Change the same file", { hasRepo: true });
  await page.goto(`/chat?id=${id}`);
  const { messages, composer, approve } = chatOf(page);
  await approve(CHECK).click();
  await expect(messages.getByText("Approved", { exact: true })).toHaveCount(1);
  await composer.getByRole("button", { name: "See changes" }).click();
  const panel = page.getByRole("complementary", { name: "Changes panel" });
  const showing = panel.getByLabel("Not merged yet. Showing");
  await expect(showing).toHaveValue("backend");
  await showing.selectOption("Order emails");
  if (!isMobile) {
    // A docked review can return directly to the waiting stage from its approval card.
    await composer.getByRole("button", { name: "See changes" }).click();
    await expect(showing).toHaveValue("backend");
    await page.getByRole("button", { name: /^Workspace view/ }).click();
    await page.getByRole("menuitemradio", { name: "Simple" }).click();
    await showing.selectOption("Order emails");
  }
  await expect(panel.getByRole("button", { name: /^Approve/ })).toHaveCount(0);
  await showing.selectOption("backend");
  await expect(panel.getByRole("button", { name: "Approve Backend" })).toBeVisible();
  await expectNoSidewaysScroll(page);
});

test("an approval that arrived isn't reported as lost when the server goes away", async ({
  page,
  request,
  consoleErrors,
}, info) => {
  const { id } = await startTask(request, info, "Add franc prices, but keep working at Mail");
  await page.goto(`/chat?id=${id}`);
  const { messages, approve } = chatOf(page);
  await expect(approve(CHECK)).toBeVisible();

  let isAway = false;
  await page.route("**/api/**", async (route) => {
    if (isAway) return route.abort("connectionrefused");
    if (!route.request().url().includes("/respond")) return route.continue();
    isAway = true;
    await route.fetch();
    await route.abort("connectionreset");
    setTimeout(() => {
      isAway = false;
    }, 3_000);
  });
  await approve(CHECK).click();
  await expect(messages.getByText("Approved", { exact: true })).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByText(/didn't go through|may have arrived/)).toHaveCount(0);
  await expect(approve(CHECK)).toHaveCount(0);
  expect(consoleErrors.every((error) => error.includes("ERR_CONNECTION"))).toBe(true);
  consoleErrors.length = 0;
});
